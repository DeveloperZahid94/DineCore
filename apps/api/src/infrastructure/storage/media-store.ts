import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { AppError } from '../../common/errors';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_MODEL_BYTES = 15 * 1024 * 1024;

const isJpeg = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const isWebp = (b: Buffer) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP';
const isGlb = (b: Buffer) => b.subarray(0, 4).toString() === 'glTF' && b.readUInt32LE(4) === 2;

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

  async save(tenantId: string, data: Buffer): Promise<{ url: string; kind: 'image' | 'model' }> {
    let ext: string;
    let out: Buffer;
    let kind: 'image' | 'model';

    if (isJpeg(data) || isPng(data) || isWebp(data)) {
      if (data.length > MAX_IMAGE_BYTES) throw new AppError(413, 'file_too_large', 'Images must be under 8 MB');
      try {
        out = await sharp(data, { limitInputPixels: 40_000_000 })
          .rotate()
          .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 80 })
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
}
