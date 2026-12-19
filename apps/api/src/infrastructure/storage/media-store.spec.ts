import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { MEDIA_GRACE_MS, MediaStore } from './media-store';
import { MediaCleanup } from './media-cleanup';
import type { Database } from '../database/db';

/** A minimal valid-looking .glb of the given size (MediaStore checks the magic bytes only). */
const glb = (bytes: number) => {
  const b = Buffer.alloc(bytes);
  b.write('glTF', 0);
  b.writeUInt32LE(2, 4);
  return b;
};
const DAY = 24 * 60 * 60 * 1000;

describe('MediaStore and MediaCleanup', () => {
  let root: string;
  let store: MediaStore;
  const tenant = randomUUID();
  const dir = () => join(root, tenant);

  /** Puts a file in the tenant's folder, `ageMs` old. */
  const put = async (name: string, ageMs: number, bytes = 100, folder = dir()) => {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, name), Buffer.alloc(bytes));
    const t = new Date(Date.now() - ageMs);
    await utimes(join(folder, name), t, t);
    return name;
  };
  const names = async (folder = dir()) => (await readdir(folder)).sort();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dc-media-'));
    store = new MediaStore(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('refuses an upload that would pass the storage limit, and counts what it saves', async () => {
    const first = await store.save(tenant, glb(600_000), { limitBytes: 1_000_000 });
    expect(first.kind).toBe('model');
    await expect(store.save(tenant, glb(600_000), { limitBytes: 1_000_000 })).rejects.toMatchObject({ status: 413, code: 'media_quota' });
    expect(await store.usage(tenant)).toEqual({ files: 1, bytes: 600_000 });
    // No limit given (restores, older callers): saved as before.
    await store.save(tenant, glb(600_000));
    expect((await store.usage(tenant)).files).toBe(2);
  });

  it('plans to delete only old files that nothing uses, and only names it writes', async () => {
    const used = await put(`${randomUUID()}.webp`, 3 * DAY);
    const old = await put(`${randomUUID()}.glb`, 3 * DAY, 500);
    const fresh = await put(`${randomUUID()}.webp`, 60_000);
    await put('notes.txt', 3 * DAY);
    await put(`${randomUUID()}.png`, 3 * DAY);

    const plan = await store.cleanupPlan(tenant, new Set([used]));
    expect(plan.unused.map((f) => f.name)).toEqual([old]);
    expect(plan.unusedBytes).toBe(500);
    expect(plan.recent).toBe(1);
    expect(plan.total.files).toBe(3);
    expect(await names()).toContain(fresh); // planning deletes nothing
    expect((await names()).length).toBe(5);
  });

  it('checks every file again just before deleting it', async () => {
    const old = await put(`${randomUUID()}.webp`, 3 * DAY);
    const nowUsed = await put(`${randomUUID()}.webp`, 3 * DAY);
    const touched = await put(`${randomUUID()}.webp`, 3 * DAY);
    const plan = await store.cleanupPlan(tenant, new Set());
    expect(plan.unused).toHaveLength(3);

    // Between the plan and the delete: one became used, one was written again.
    const now = new Date();
    await utimes(join(dir(), touched), now, now);
    const removed = await store.removeUnused(tenant, [...plan.unused, { name: '../escape.webp', bytes: 1, modifiedAt: 0 }], new Set([nowUsed]));
    expect(removed.files).toBe(1);
    expect(await names()).toEqual([nowUsed, touched].sort());
    expect(await names()).not.toContain(old);
  });

  describe('automatic run', () => {
    /** A fake database: the mode the claim returns, what is in use, and what was logged. */
    const fakeDb = (mode: string | null, inUse: Record<string, { exists: boolean; names: string[] } | Error>) => {
      const cleaned: unknown[][] = [];
      const db = {
        system: async (_meta: unknown, work: (q: (sql: string, params?: unknown[]) => Promise<unknown[]>) => Promise<unknown>) =>
          work(async (sql, params = []) => {
            if (sql.includes('media_sweep_claim')) return [{ mode }];
            if (sql.includes('media_in_use')) {
              const r = inUse[params[0] as string];
              if (r instanceof Error) throw r;
              return [{ r: r ?? { exists: true, names: [] } }];
            }
            if (sql.includes('media_cleaned')) cleaned.push(params);
            return [];
          }),
      } as unknown as Database;
      return { db, cleaned };
    };
    const quiet = pino({ level: 'silent' });

    it('does nothing when off, and only reports in report mode', async () => {
      const old = await put(`${randomUUID()}.webp`, 3 * DAY);
      for (const mode of [null, 'report']) {
        const { db, cleaned } = fakeDb(mode, { [tenant]: { exists: true, names: [] } });
        await new MediaCleanup(db, store, quiet).runDaily();
        expect(await names()).toEqual([old]);
        expect(cleaned).toEqual([]);
      }
    });

    it('deletes unused old files when on, and writes how many to the audit log', async () => {
      // 5 used + 3 unused: under the brake (it holds when more than half would go).
      const used = await Promise.all([0, 1, 2, 3, 4].map(() => put(`${randomUUID()}.webp`, 3 * DAY)));
      await Promise.all([0, 1, 2].map(() => put(`${randomUUID()}.webp`, 3 * DAY, 100)));
      const { db, cleaned } = fakeDb('on', { [tenant]: { exists: true, names: used } });
      await new MediaCleanup(db, store, quiet).runDaily();
      expect(await names()).toEqual([...used].sort());
      expect(cleaned).toEqual([[tenant, 3, 300]]);
    });

    it('leaves a restaurant alone when it would lose most of its files', async () => {
      await Promise.all(Array.from({ length: 25 }, () => put(`${randomUUID()}.webp`, 3 * DAY)));
      const { db, cleaned } = fakeDb('on', { [tenant]: { exists: true, names: [] } });
      await new MediaCleanup(db, store, quiet).runDaily();
      expect((await names()).length).toBe(25);
      expect(cleaned).toEqual([]);
    });

    it('never deletes the folder of a restaurant missing from the database, nor anything when the database fails', async () => {
      const gone = randomUUID();
      const failing = randomUUID();
      await put(`${randomUUID()}.webp`, 30 * DAY, 100, join(root, gone));
      await put(`${randomUUID()}.webp`, 30 * DAY, 100, join(root, failing));
      const { db, cleaned } = fakeDb('on', { [gone]: { exists: false, names: [] }, [failing]: new Error('connection lost') });
      await new MediaCleanup(db, store, quiet).runDaily();
      expect(await names(join(root, gone))).toHaveLength(1);
      expect(await names(join(root, failing))).toHaveLength(1);
      expect(cleaned).toEqual([]);
    });
  });

  it('uses a grace period of a day', () => {
    expect(MEDIA_GRACE_MS).toBe(DAY);
  });
});
