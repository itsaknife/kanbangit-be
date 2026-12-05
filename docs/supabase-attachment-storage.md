# Supabase Attachment Storage — M8

Render Free loses local files on restarts, redeploys and spin-down. `/tmp` only
avoids the missing-path startup error; it does not persist uploads.

## Configure

1. In your Supabase project, open **Storage**, create a bucket named `attachments`,
   and leave **Public bucket OFF**. Set its maximum file size to 2 MB. Do not add
   anonymous/authenticated browser access policies: KanbanGit uses its own JWT and
   authorizes downloads/uploads/deletes in the backend.
2. Copy the project URL and legacy **service_role** API key from project settings.
   This is a different value from the Postgres database password/connection URL.
   Keep the privileged key only in backend environment variables.
3. Set Render environment variables:

   ```ini
   ATTACHMENT_STORAGE_DRIVER=supabase
   SUPABASE_URL=https://YOUR-PROJECT.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=YOUR-SERVER-SIDE-SERVICE-ROLE-KEY
   SUPABASE_ATTACHMENT_BUCKET=attachments
   ```

   `ATTACHMENT_STORAGE_PATH` is ignored with this driver. No new database migration
   or frontend environment variables are required. If legacy files exist, follow
   the copy procedure below **before** switching the deployed driver.
4. Deploy backend; sign in and test upload, authenticated download and delete in
   an accessible project. Verify a non-member cannot download, and another Member
   cannot delete someone else's file. Objects must not have public URLs. Test
   persistence after a backend restart. Do not publish the bucket later.

The adapter checks bucket privacy for each operation and bounds each storage HTTP
request to eight seconds. Startup validates configuration locally; bucket/key
validity is checked on use. No automatic fallback to local disk in Supabase mode.
Missing objects return 404; provider/network/configuration failures return 503.

After updating `.env`, restart the local backend and check its startup log:
`Attachment storage driver=supabase`. Deploy the updated backend on Render too.
The Nest environment validator must retain all four storage settings; this was
fixed on 05/12/2026 after a regression test reproduced `.env`-only settings being
dropped and local silently selecting filesystem. A previous file copied manually
does not prove that the running process uses the new driver. Test a fresh upload
after restart, confirm the object exists in the bucket, then download it from
production. Files previously stored on local disk still need the copy procedure.

## Copy old attachments (optional when no old files remain)

This is a **file copy**, not a schema migration. Run it from a machine with the
legacy directory and access to the intended database and Supabase bucket. Render
Free has no shell; use a local backup/export if available. Metadata alone cannot
recover a file lost from Render's ephemeral filesystem.

1. Pause attachment writes/comment and project deletion during maintenance; keep
   a backup of the database and source files. Include soft-deleted Issue files.
2. Build the backend, then load the intended environment explicitly. Example from
   the backend directory (Node supports `--env-file`):

   ```powershell
   npm run build
   node --env-file=.env scripts/migrate-attachments-to-supabase.mjs --source 'D:\backup\attachments'
   node --env-file=.env scripts/migrate-attachments-to-supabase.mjs --source 'D:\backup\attachments' --apply
   ```

   Linux source example: `--source /backup/attachments`. The script accepts only
   an absolute directory, validates UUID object keys, reads Attachment metadata
   without modifying the DB, and does not follow filenames from users as paths.
3. Default **dry-run** validates source files against metadata and performs no
   Storage calls. `--apply` checks destination contents; same-hash objects are
   skipped, different contents are never overwritten. Uploaded files are downloaded
   and SHA-256 verified. No files, objects or metadata are deleted by this script.
   `MISSING`/`FAILED` entries and a non-zero exit code require investigation before
   switching. An interrupted copy can be rerun.
4. Change all backend instances to the Supabase driver with the same bucket, then
   verify old authenticated downloads and new uploads. Keep the source backup.
   Rollback after new Supabase uploads requires copying those objects back first;
   simply changing driver would leave their metadata pointing at missing local files.

## Limits and scope

- Existing upload content validation, 2 MB limit and permission rules are unchanged.
- Upload metadata failure triggers compensating object deletion. Comment/file delete
  commits metadata then attempts object cleanup; failures log a sanitized warning.
  Storage and PostgreSQL are not one transaction: crashes/timeouts and cascaded
  project deletion can leave orphan objects. Reconcile object keys against current
  metadata before any separate cleanup; this change does not add an orphan worker.
- Bucket backups/quotas and access policies remain operational responsibilities.
- Avatar uploads remain in their existing storage; this change covers Comment
  Attachments only and does not resolve avatar persistence on Render Free.
- Explicit `ATTACHMENT_STORAGE_DRIVER=local` remains available. Production local
  storage still requires `ATTACHMENT_STORAGE_PATH` on a real persistent volume.

References: [Render Free](https://render.com/docs/free),
[private buckets](https://supabase.com/docs/guides/storage/buckets/fundamentals),
[Storage REST API](https://supabase.com/docs/reference/self-hosting-storage/introduction).
