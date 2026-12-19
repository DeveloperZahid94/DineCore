import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { AppError } from '../../common/errors';

// Uploads are rare and one at a time: no decoded-image cache (about 50 MB by default)
// and one libvips thread, so an upload never competes with password hashing for memory.
sharp.cache(false);
sharp.concurrency(1);

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_MODEL_BYTES = 15 * 1024 * 1024;

const isJpeg = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const isWebp = (b: Buffer) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP';
const isGlb = (b: Buffer) => b.subarray(0, 4).toString() === 'glTF' && b.readUInt32LE(4) === 2;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The only names save() ever writes. */
const FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(webp|glb)$/;

/**
 * Local-disk media storage (swap for S3/R2 in production behind the same interface).
 * Files are identified by MAGIC BYTES, never by the client's filename or MIME type.
 * Images are RE-ENCODED with sharp (strips EXIF/GPS and any embedded payload).
 */
export class MediaStore {
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  get directory() {
    return this.root;
  }

  async save(tenantId: string, data: Buffer, opts: { lossless?: boolean } = {}): Promise<{ url: string; kind: 'image' | 'model' }> {
    let ext: string;
    let out: Buffer;
    let kind: 'image' | 'model';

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

    const dir = join(this.root, tenantId);
    await mkdir(dir, { recursive: true });
    const name = `${randomUUID()}.${ext}`;
    await writeFile(join(dir, name), out, { flag: 'wx' });
    return { url: `/media/${tenantId}/${name}`, kind };
  }

  private folder(tenantId: string) {
    if (!UUID.test(tenantId)) throw new AppError(400, 'invalid_id', 'Invalid restaurant id');
    return join(this.root, tenantId);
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
    return files.length;
  }
}
