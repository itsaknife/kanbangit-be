// Run after npm run build. Dry-run by default; never deletes source files/DB rows.
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { Client } from 'pg';
import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import { SupabaseAttachmentStore } from '../dist/comments/adapters/attachment-object-store.js';
import { attachmentStorageFile } from '../dist/comments/utils/attachment-storage.js';
import { validateAttachment } from '../dist/comments/utils/comment.rules.js';

const { values } = parseArgs({
  options: { source: { type: 'string' }, apply: { type: 'boolean', default: false } },
});
if (!values.source || !isAbsolute(values.source))
  throw new Error('Provide --source with the absolute legacy attachment directory.');
if (!process.env.DATABASE_URL)
  throw new Error('DATABASE_URL is required. Load the intended environment explicitly.');
const source = resolve(values.source);
const client = new Client({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL !== 'false' ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 10000,
  statement_timeout: 15000,
});
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const totals = { ready: 0, migrated: 0, verified: 0, missing: 0, failed: 0 };
const store = values.apply ? new SupabaseAttachmentStore(new ConfigService()) : null;
try {
  await client.connect();
  // Offline maintenance window required: stop writers before copy/switch.
  const { rows } = await client.query(
    'SELECT id, "storageKey", "fileName", "mimeType", "fileSize" FROM "Attachment" ORDER BY id',
  );
  for (const row of rows) {
    try {
      let bytes;
      try {
        bytes = await readFile(attachmentStorageFile(source, row.storageKey));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        totals.missing++;
        console.log(`MISSING ${row.id}`);
        continue;
      }
      const metadata = validateAttachment({
        originalname: row.fileName,
        mimetype: row.mimeType,
        size: bytes.length,
        buffer: bytes,
      });
      if (bytes.length !== row.fileSize || metadata.mimeType !== row.mimeType)
        throw new Error('File metadata mismatch');
      if (!store) {
        totals.ready++;
        console.log(`READY ${row.id}`);
        continue;
      }
      let existing;
      try {
        existing = await store.get(row.storageKey);
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
      }
      if (existing) {
        if (hash(existing) !== hash(bytes))
          throw new Error('Existing object differs; refusing overwrite');
        totals.verified++;
        continue;
      }
      await store.put(row.storageKey, bytes, row.mimeType);
      if (hash(await store.get(row.storageKey)) !== hash(bytes))
        throw new Error('Verification failed');
      totals.migrated++;
    } catch {
      totals.failed++;
      console.error(
        `FAILED ${row.id} (source validation or storage error; no overwrite performed)`,
      );
    }
  }
  console.log(JSON.stringify({ mode: values.apply ? 'apply' : 'dry-run', ...totals }));
  if (totals.missing || totals.failed) process.exitCode = 1;
} finally {
  await client.end();
}
