import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { AppError } from '../../common/errors';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * Largest backup file accepted for a restore, and what it may unpack to. The unpacked
 * text becomes one JavaScript string, so it must stay under V8's limit (about 512 MiB):
 * a larger file is refused as invalid instead of failing with a server error.
 */
export const MAX_BACKUP_UPLOAD = 300 * 1024 * 1024;
const MAX_UNPACKED = 500 * 1024 * 1024;

export interface MediaFile {
  name: string;
  data: Buffer;
}

/**
 * A restaurant's backup file (.json.gz): the database rows exactly as PostgreSQL
 * wrote them (plat._backup_doc) and, from version 2, its photos and 3D models
 * ("media": file name → base64), always as the last key.
 */
export async function buildBackupFile(doc: string, media: MediaFile[]): Promise<Buffer> {
  const head = '{"format":"dinecore-tenant-backup","version":1,';
  if (!doc.startsWith(head) || !doc.endsWith('}')) throw new Error('Unexpected backup document');
  const files = media.map((f) => `${JSON.stringify(f.name)}:"${f.data.toString('base64')}"`).join(',');
  const text = '{"format":"dinecore-tenant-backup","version":2,' + doc.slice(head.length, -1) + ',"media":{' + files + '}}';
  return gzipAsync(Buffer.from(text, 'utf8'));
}

/** File name for a backup: dinecore-<restaurant>-<when>[-<note>].json.gz */
export function backupFileName(name: string, takenAt: string, note?: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'restaurant';
  return `dinecore-${slug}-${takenAt.slice(0, 16).replace(/[:T]/g, '-')}${note ? `-${note}` : ''}.json.gz`;
}

const notBackup = () => new AppError(400, 'invalid_backup', 'This is not a DineCore restaurant backup file.');

/**
 * Reads an uploaded backup. Returns the text for PostgreSQL without the media
 * (untouched, so amounts are not rounded by JavaScript) and the media files.
 */
export async function readBackupFile(body: Buffer): Promise<{ text: string; media: MediaFile[]; name: string; tenantId: string }> {
  if (!body.length) throw notBackup();
  let raw = body;
  if (body[0] === 0x1f && body[1] === 0x8b) {
    try {
      raw = await gunzipAsync(body, { maxOutputLength: MAX_UNPACKED });
    } catch {
      throw notBackup();
    }
  }
  const text = raw.toString('utf8');
  let doc: { format?: unknown; version?: unknown; tenantId?: unknown; name?: unknown; media?: unknown };
  try {
    doc = JSON.parse(text);
  } catch {
    throw notBackup();
  }
  if (doc.format !== 'dinecore-tenant-backup' || (doc.version !== 1 && doc.version !== 2) || typeof doc.tenantId !== 'string') throw notBackup();
  const media: MediaFile[] = [];
  let rows = text;
  if (doc.media && typeof doc.media === 'object') {
    for (const [name, b64] of Object.entries(doc.media as Record<string, unknown>)) {
      if (typeof b64 !== 'string') throw notBackup();
      media.push({ name, data: Buffer.from(b64, 'base64') });
    }
    // "media" is written last: cut it off so the database does not parse megabytes of photos.
    const at = text.lastIndexOf(',"media":{');
    const cut = at > 0 ? text.slice(0, at) + '}' : '';
    try {
      const check = JSON.parse(cut) as { media?: unknown; tenantId?: unknown };
      rows = check.media === undefined && check.tenantId === doc.tenantId ? cut : text;
    } catch {
      rows = text;
    }
  }
  return { text: rows, media, name: typeof doc.name === 'string' ? doc.name : 'restaurant', tenantId: doc.tenantId };
}
