import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import { AppError } from '../../common/errors';
import { call, type Database, type PlatformContext } from '../database/db';
import type { MediaCleanupPlan, MediaStore, MediaUsage } from './media-store';

/** Automatic runs leave a restaurant alone when they would delete more than this share of its files... */
const BRAKE_SHARE = 0.5;
/** ...and more than this many: so many unused files at once is worth a person's look first. */
const BRAKE_MIN_FILES = 20;
/** One automatic run deletes at most this many files; the rest wait for the next day. */
const MAX_FILES_PER_RUN = 5000;
/** Pause between restaurants, so a run never competes with guests and staff for disk and database. */
const PAUSE_MS = 200;

export type MediaAutoMode = 'off' | 'report' | 'on';

/**
 * Deletes photos and 3D models that nothing uses any more (db/functions/R__85).
 * Safety, in order:
 *   1. the database says what is in use (menu items, archived ones too, payment QR
 *      codes, logos, stored backups); if it cannot be asked, nothing is deleted;
 *   2. files younger than 24 hours are never deleted (MEDIA_GRACE_MS);
 *   3. only names MediaStore itself writes are touched, each checked again just before;
 *   4. from the console: the admin checks first, confirms the count with their password,
 *      and nothing is deleted if the count changed meanwhile;
 *   5. automatic: off / report (log only) / on; a restaurant that would lose more than
 *      half its files is left for a person; the folder of a restaurant that is not in
 *      the database is never deleted, only reported.
 */
export class MediaCleanup {
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly media: MediaStore,
    private readonly logger: Logger,
  ) {}

  /** For the console: what a clean-up would delete now. Deletes nothing. */
  async check(ctx: PlatformContext, tenantId: string): Promise<MediaCleanupPlan> {
    const inUse = await this.db.platform(ctx, (q) => call<string[]>(q, 'plat.media_in_use', [tenantId]));
    return this.media.cleanupPlan(tenantId, new Set(inUse));
  }

  /**
   * For the console, after check(): deletes the unused files, only if there are exactly as
   * many as the admin saw. The database is asked again, so nothing used since is lost.
   */
  async clean(ctx: PlatformContext, tenantId: string, expectedFiles: number): Promise<MediaUsage> {
    const inUse = new Set(await this.db.platform(ctx, (q) => call<string[]>(q, 'plat.media_in_use', [tenantId])));
    const plan = await this.media.cleanupPlan(tenantId, inUse);
    if (plan.unused.length !== expectedFiles) {
      throw new AppError(409, 'files_changed',
        `The files changed since you checked: ${plan.unused.length} could go now, not ${expectedFiles}. Nothing was deleted; check again.`);
    }
    const removed = await this.media.removeUnused(tenantId, plan.unused, inUse);
    if (removed.files) await this.db.platform(ctx, (q) => call(q, 'plat.media_cleaned', [tenantId, removed.files, removed.bytes]));
    return removed;
  }

  /** The automatic run: at most once a day across all API servers (sys.media_sweep_claim). */
  async runDaily(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const [claim] = await this.db.system({ requestId: 'media-cleanup' }, (q) => q<{ mode: MediaAutoMode | null }>('SELECT sys.media_sweep_claim() AS mode'));
      const mode = claim?.mode;
      if (mode !== 'report' && mode !== 'on') return;
      await this.sweep(mode);
    } catch (err) {
      this.logger.error({ err: (err as Error).message }, 'Media clean-up failed');
    } finally {
      this.running = false;
    }
  }

  private async sweep(mode: 'report' | 'on') {
    const summary = { mode, restaurants: 0, deletedFiles: 0, deletedBytes: 0, wouldDelete: 0, held: 0, orphanFolders: 0 };
    for (const tenantId of await this.media.tenantFolders()) {
      if (summary.deletedFiles >= MAX_FILES_PER_RUN) {
        this.logger.info({ limit: MAX_FILES_PER_RUN }, 'Media clean-up: reached the per-run limit; the rest waits for the next run');
        break;
      }
      try {
        const [row] = await this.db.system({ requestId: 'media-cleanup' }, (q) =>
          q<{ r: { exists: boolean; names: string[] } }>('SELECT sys.media_in_use($1) AS r', [tenantId]),
        );
        if (!row) continue;
        summary.restaurants++;
        const inUse = new Set(row.r.names);
        const plan = await this.media.cleanupPlan(tenantId, inUse);
        if (!row.r.exists) {
          // Normally removed when the restaurant is deleted. Never deleted here: a wrong
          // database connection would make every restaurant look deleted.
          if (plan.total.files) {
            summary.orphanFolders++;
            this.logger.warn({ tenantId, files: plan.total.files, bytes: plan.total.bytes },
              'Media clean-up: folder of a restaurant that is not in the database; left alone, remove it by hand if it is really gone');
          }
          continue;
        }
        if (!plan.unused.length) continue;
        const toDelete = plan.unused.slice(0, MAX_FILES_PER_RUN - summary.deletedFiles);
        if (plan.unused.length > BRAKE_MIN_FILES && plan.unused.length > plan.total.files * BRAKE_SHARE) {
          summary.held++;
          this.logger.warn({ tenantId, unused: plan.unused.length, total: plan.total.files },
            'Media clean-up: would delete most of this restaurant\'s files; left for a check from the console');
          continue;
        }
        if (mode === 'report') {
          summary.wouldDelete += plan.unused.length;
          this.logger.info({ tenantId, unused: plan.unused.length, bytes: plan.unusedBytes }, 'Media clean-up (report only): would delete');
          continue;
        }
        const removed = await this.media.removeUnused(tenantId, toDelete, inUse);
        if (removed.files) {
          await this.db.system({ requestId: 'media-cleanup' }, (q) => q('SELECT sys.media_cleaned($1, $2, $3)', [tenantId, removed.files, removed.bytes]));
          summary.deletedFiles += removed.files;
          summary.deletedBytes += removed.bytes;
        }
      } catch (err) {
        // Nothing is deleted for a restaurant whose check failed.
        this.logger.error({ tenantId, err: (err as Error).message }, 'Media clean-up: restaurant skipped');
      }
      await sleep(PAUSE_MS);
    }
    this.logger.info(summary, 'Media clean-up finished');
  }
}
