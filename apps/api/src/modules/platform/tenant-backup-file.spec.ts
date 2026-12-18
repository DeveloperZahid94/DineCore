import { gzipSync } from 'node:zlib';
import { backupFileName, buildBackupFile, readBackupFile } from './tenant-backup-file';

const doc = '{"format":"dinecore-tenant-backup","version":1,"tenantId":"t-1","name":"Karachi Grill","planCode":"trial","takenAt":"2026-12-18T10:20:30Z","migration":"035","tables":{"tenants":[{"id":"t-1","settings":{"media":{"x":1}}}],"bills":[{"total":12345678901234.57}]}}';

describe('tenant backup file', () => {
  it('round-trips rows untouched and photos byte for byte', async () => {
    const photo = Buffer.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 0x57, 0x45, 0x42, 0x50, 9]);
    const file = await buildBackupFile(doc, [{ name: 'a.webp', data: photo }]);
    const back = await readBackupFile(file);
    expect(back.tenantId).toBe('t-1');
    expect(back.name).toBe('Karachi Grill');
    expect(back.media).toEqual([{ name: 'a.webp', data: photo }]);
    // The text for the database: version 2, no media, the amount exactly as written.
    expect(back.text).toContain('"version":2');
    expect(back.text).not.toContain('a.webp');
    expect(back.text).toContain('12345678901234.57');
    expect(back.text).toContain('"settings":{"media":{"x":1}}');
    expect(JSON.parse(back.text).tables.tenants).toHaveLength(1);
  });

  it('reads version 1 files (no photos), gzipped or plain', async () => {
    expect((await readBackupFile(gzipSync(doc))).media).toEqual([]);
    expect((await readBackupFile(Buffer.from(doc))).text).toBe(doc);
  });

  it('refuses anything else', async () => {
    for (const body of [Buffer.alloc(0), Buffer.from('not json'), Buffer.from('{"format":"other","version":1,"tenantId":"x"}'), Buffer.from([0x1f, 0x8b, 1, 2])]) {
      await expect(readBackupFile(body)).rejects.toMatchObject({ code: 'invalid_backup' });
    }
  });

  it('names files after the restaurant and time', () => {
    expect(backupFileName('Karachi Grill & Co.', '2026-12-18T10:20:30Z', 'deleted')).toBe('dinecore-karachi-grill-co-2026-12-18-10-20-deleted.json.gz');
  });
});
