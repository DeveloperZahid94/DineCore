import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { AppError } from '../../common/errors';

// Uploads are rare and one at a time: no decoded-image cache (about 50 MB by default)
// and one libvips thread, so an upload never competes with password hashing for memory.
sharp.cache(false);
sharp.concurrency(1);

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_MODEL_BYTES = 15 * 1024 * 1024;
const MB = 1024 * 1024;

/**
 * A clean-up never deletes a file younger than this: it may belong to a form that is
 * still open (uploads are saved before the form is), or to a restore in progress.
 */
export const MEDIA_GRACE_MS = 24 * 60 * 60 * 1000;
/** How long a restaurant's measured usage is trusted before its folder is read again. */
const USAGE_TTL_MS = 10 * 60 * 1000;

const isJpeg = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const isWebp = (b: Buffer) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP';
const isGlb = (b: Buffer) => b.subarray(0, 4).toString() === 'glTF' && b.readUInt32LE(4) === 2;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The only names save() ever writes. Nothing else in a folder is ever counted or deleted. */
const FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(webp|glb)$/;

export interface MediaFile { name: string; bytes: number; modifiedAt: number }
export interface MediaUsage { files: number; bytes: number }
/** What a clean-up of one restaurant would delete, worked out without deleting anything. */
export interface MediaCleanupPlan {
  total: MediaUsage;
  /** Not used by anything and older than the grace period: these may go. */
  unused: MediaFile[];
  unusedBytes: number;
  /** Not used by anything, but too new to delete yet. */
  recent: number;
}

const mbText = (bytes: number) => (bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0);

/**
 * Local-disk media storage (swap for S3/R2 in production behind the same interface).
 * Files are identified by MAGIC BYTES, never by the client's filename or MIME type.
 * Images are RE-ENCODED with sharp (strips EXIF/GPS and any embedded payload).
 */
export class MediaStore {
  private readonly root: string;
  /** Measured per restaurant; kept up to date by save() and the clean-up, re-read after USAGE_TTL_MS. */
  private readonly usageCache = new Map<string, MediaUsage & { at: number }>();

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  get directory() {
    return this.root;
  }

  /**
   * @param opts.limitBytes the restaurant's storage limit (its plan's): the upload is refused
   *        when the folder would grow past it. Left out: no limit (restores, tests).
   */
  async save(tenantId: string, data: Buffer, opts: { lossless?: boolean; limitBytes?: number } = {}): Promise<{ url: string; kind: 'image' | 'model' }> {
    let ext: string;
    let out: Buffer;
    let kind: 'image' | 'model';

    // Full already: refuse before spending time on the image.
    const used = opts.limitBytes === undefined ? null : await this.usage(tenantId);
    if (used && opts.limitBytes !== undefined && used.bytes >= opts.limitBytes) throw this.quotaError(used.bytes, opts.limitBytes);

    if (isJpeg(data) || isPng(data) || isWebp(data)) {
      if (data.length > MAX_IMAGE_BYTES) throw new AppError(413, 'file_too_large', 'Images must be under 8 MB');
      try {
        out = await sharp(data, { limitInputPixels: 40_000_000 })
          .rotate()
          .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
          .webp(opts.lossless ? { lossless: true } : { quality: 80 })
          .toBuffer();
      } catch {
        throw new AppError(400, 'invalid_image', 'This image could not be read');
      }
      ext = 'webp';
      kind = 'image';
    } else if (isGlb(data)) {
      if (data.length > MAX_MODEL_BYTES) throw new AppError(413, 'file_too_large', '3D models must be under 15 MB');
      out = data;
      ext = 'glb';
      kind = 'model';
    } else {
      throw new AppError(415, 'unsupported_file', 'Upload a JPEG, PNG or WebP image, or a .glb 3D model');
    }
    if (used && opts.limitBytes !== undefined && used.bytes + out.length > opts.limitBytes) throw this.quotaError(used.bytes, opts.limitBytes);

    const dir = join(this.root, tenantId);
    await mkdir(dir, { recursive: true });
    const name = `${randomUUID()}.${ext}`;
    await writeFile(join(dir, name), out, { flag: 'wx' });
    const cached = this.usageCache.get(tenantId);
    if (cached) this.usageCache.set(tenantId, { files: cached.files + 1, bytes: cached.bytes + out.length, at: cached.at });
    return { url: `/media/${tenantId}/${name}`, kind };
  }

  private quotaError(usedBytes: number, limitBytes: number) {
    return new AppError(413, 'media_quota',
      `Your photos and 3D models use ${mbText(usedBytes)} MB of the ${mbText(limitBytes)} MB your plan allows. ` +
        'Ask DineCore to clear photos you no longer use, or to move you to a bigger plan.');
  }

  private folder(tenantId: string) {
    if (!UUID.test(tenantId)) throw new AppError(400, 'invalid_id', 'Invalid restaurant id');
    return join(this.root, tenantId);
  }

  /** The restaurant's files (only names save() writes), with size and age. A missing folder is empty. */
  async files(tenantId: string): Promise<MediaFile[]> {
    const dir = this.folder(tenantId);
    let names: string[];
    try {
      names = (await readdir(dir)).filter((n) => FILE_NAME.test(n));
    } catch {
      return [];
    }
    const out: MediaFile[] = [];
    // A few at a time: a big folder never floods the libuv pool.
    for (let i = 0; i < names.length; i += 16) {
      const batch = await Promise.all(names.slice(i, i + 16).map(async (name) => {
        const s = await stat(join(dir, name)).catch(() => null);
        return s?.isFile() ? { name, bytes: s.size, modifiedAt: s.mtimeMs } : null;
      }));
      for (const f of batch) if (f) out.push(f);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** How much the restaurant keeps on disk (cached for a few minutes). */
  async usage(tenantId: string, fresh = false): Promise<MediaUsage> {
    const cached = this.usageCache.get(tenantId);
    if (cached && !fresh && Date.now() - cached.at < USAGE_TTL_MS) return { files: cached.files, bytes: cached.bytes };
    const files = await this.files(tenantId);
    const usage = { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0) };
    // Bounded: the cache is a convenience, never a second copy of every restaurant.
    if (this.usageCache.size >= 5000) this.usageCache.clear();
    this.usageCache.set(tenantId, { ...usage, at: Date.now() });
    return usage;
  }

  /** The restaurant folders on disk (by name; nothing is read inside them). */
  async tenantFolders(): Promise<string[]> {
    try {
      return (await readdir(this.root, { withFileTypes: true })).filter((d) => d.isDirectory() && UUID.test(d.name)).map((d) => d.name).sort();
    } catch {
      return [];
    }
  }

  /**
   * What a clean-up would delete: files nothing uses (`inUse`, from the database) that are
   * older than the grace period. Reads only; deletes nothing.
   */
  async cleanupPlan(tenantId: string, inUse: ReadonlySet<string>, now = Date.now()): Promise<MediaCleanupPlan> {
    const files = await this.files(tenantId);
    const unusedAll = files.filter((f) => !inUse.has(f.name));
    const unused = unusedAll.filter((f) => now - f.modifiedAt >= MEDIA_GRACE_MS);
    return {
      total: { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0) },
      unused,
      unusedBytes: unused.reduce((n, f) => n + f.bytes, 0),
      recent: unusedAll.length - unused.length,
    };
  }

  /**
   * Deletes the given files, checking each one again just before: still a name save()
   * writes, still not in use, still older than the grace period. Anything that fails a
   * check, or is already gone, is left alone.
   */
  async removeUnused(tenantId: string, files: readonly MediaFile[], inUse: ReadonlySet<string>, now = Date.now()): Promise<MediaUsage> {
    const dir = this.folder(tenantId);
    let removed = 0;
    let bytes = 0;
    for (const f of files) {
      if (!FILE_NAME.test(f.name) || inUse.has(f.name)) continue;
      const path = join(dir, f.name);
      const s = await stat(path).catch(() => null);
      if (!s?.isFile() || now - s.mtimeMs < MEDIA_GRACE_MS) continue;
      try {
        await rm(path);
        removed++;
        bytes += s.size;
      } catch {
        // Gone already, or not ours to delete: leave it.
      }
    }
    this.usageCache.delete(tenantId);
    return { files: removed, bytes };
  }

  /** Every photo and 3D model of one restaurant (for its backup file). */
  async listTenant(tenantId: string): Promise<{ name: string; data: Buffer }[]> {
    const dir = this.folder(tenantId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const files = names.filter((n) => FILE_NAME.test(n)).sort();
    return Promise.all(files.map(async (name) => ({ name, data: await readFile(join(dir, name)) })));
  }

  /** The restaurant was deleted: its folder goes too. */
  async removeTenant(tenantId: string): Promise<void> {
    await rm(this.folder(tenantId), { recursive: true, force: true });
    this.usageCache.delete(tenantId);
  }

  /**
   * Puts a restored restaurant's files back. Each one must look like what save() wrote
   * (name and content), so a backup file cannot drop anything else onto the server.
   */
  async restoreTenant(tenantId: string, files: { name: string; data: Buffer }[]): Promise<number> {
    for (const f of files) {
      const ext = FILE_NAME.exec(f.name)?.[1];
      const fits = ext === 'webp' ? isWebp(f.data) && f.data.length <= MAX_IMAGE_BYTES : ext === 'glb' && isGlb(f.data) && f.data.length <= MAX_MODEL_BYTES;
      if (!fits) throw new AppError(400, 'invalid_backup', `The backup holds a file that is not a DineCore photo or model (${f.name.slice(0, 60)})`);
    }
    if (!files.length) return 0;
    const dir = this.folder(tenantId);
    await mkdir(dir, { recursive: true });
    for (const f of files) await writeFile(join(dir, f.name), f.data);
    this.usageCache.delete(tenantId);
    return files.length;
  }
}
