# M7 Notifications and durable attachments

## Integration

`NotificationsModule` is global and registered in AppModule. It imports AuthModule,
registers the notification list/preferences controllers, NotificationsService,
NotificationWorker and CollaborationAccess, and exports NotificationsService.
MailModule and PrismaModule are global dependencies supplied by main.
NotificationsController is no longer registered by CollaborationModule.

`notifyIssueChange(before, after, actorUserId, tx?)` accepts full Prisma Issue
snapshots. It is hooked inside the existing transactions for issue creation,
update and cascade close. Webhooks resolve the acting User from sender.id and
AuthIdentity/GitHub ID, then call the same hook. Initial import does not send
notifications. Optional constructor injection keeps historical manually created
test services compatible; live Nest resolves the global provider.

The M7 issue visibility patch is reconciled in issues.service.ts: deleted records
are excluded from lists/graphs/find and webhook imports. Realtime publication
rechecks visibility under the project lock. The separate deletion service cancels
pending/processing email outbox records in its deletion transaction.

## Preferences API (frontend contract)

GET/PATCH `/projects/:projectId/notification-preferences`, JWT required, active
membership checked under the project row lock. A direct JSON object is returned
(no data envelope), with `projectId` and these eight boolean properties:

```json
{
  "assignment": true,
  "mention": true,
  "status": true,
  "deadline": true,
  "emailAssignment": true,
  "emailMention": true,
  "emailStatus": true,
  "emailDeadline": true
}
```

PATCH is partial. The first four flags control in-app delivery independently from
the matching email flags. All default to true. Existing list/read/read-all APIs
keep their response contracts. List and unread counts include only inApp records
and projects where the user remains active. Issue details exclude deleted issues;
project membership notifications can have null issue/comment IDs.

## Delivery and scheduling

Only active linked Owners and the current assignee receive Assignment, Status and
Deadline groups; an unassigned issue targets Owners only. Actor User ID is excluded,
and Owner/assignee overlap is deduplicated. Assignment includes removal of an
assignee. Mentions target explicitly mentioned active users. CommentMention remains
the persistent ledger across edits/removal/re-addition, independently of channel
preferences. There is no Comment notification group.

Worker starts only with NOTIFICATION_WORKER_ENABLED (test default false). It polls
each minute and catches up after 08:00 Asia/Ho_Chi_Minh on the current calendar day.
No reminders run before 08:00. Stages are previous day, due day, and overdue once,
deduplicated by issue + endDate + stage + recipient. Missed historic previous/due
stages are not replayed days later. It uses Issue.endDate, the calendar date used
by issue planning. Paused remains eligible. Done, Verified, Closed, Rejected and
Canceled cancel pending deadline emails. Date changes also cancel stale deadline
emails. Reopening does not resend already emitted stages for the same deadline.

Migration `202611180012_notifications` preserves M4 mentions, backfills stable
mention event keys, and does not send historical emails. New notification channel
decisions and NotificationEmailOutbox records are written atomically with issue or
comment changes. Disabled in-app delivery keeps a hidden event record for durable
deduplication. Email jobs are persisted even when no mail transport is configured.

MailService.configured requires GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET,
GMAIL_REFRESH_TOKEN and GMAIL_SENDER_EMAIL. See [Gmail setup](m7/GMAIL-SETUP.md).
Worker never calls
send without it. Before each send it checks current active membership, recipient
role/assignment, current email preference, issue visibility, and deadline state.
Only verified AuthIdentity email addresses are eligible; unavailable addresses
cancel delivery. Notification.id is the fourth send() delivery key. Claims are
atomic compare-and-update leases, expire after two minutes, and recover on process
restart. Failures retry exponentially from one minute, capped at an hour, with
eight total attempts. Errors are sanitized; exhausted jobs remain FAILED for
operations inspection. This is at-least-once delivery; Gmail API does not offer
an idempotency key. A stable Message-ID does not guarantee deduplication after an
ambiguous timeout/crash. An email already accepted/in-flight cannot
be recalled by a subsequent preference/status/member change or issue deletion.

## Attachment deployment

**Superseded for Render Free by M8 (05/12/2026):** use the private Supabase
Storage driver described in [deployment guide](supabase-attachment-storage.md).
The persistent-volume instructions below now apply only to an explicitly selected
`ATTACHMENT_STORAGE_DRIVER=local`. Production defaults to Supabase and requires its
backend credentials. Avatar storage is separate from this Attachment change.

Set ATTACHMENT_STORAGE_PATH to an **absolute path on a persistent mounted volume**,
for example `/var/lib/kanbangit/attachments` (Linux) or
`D:\KanbanGitData\attachments` (Windows). Production startup rejects missing or
relative configuration. Development/test default to cwd/uploads/attachments.

Mount the same volume at this path for every backend instance. Give the service
account read/write access; do not expose the directory as public/static assets.
Existing authenticated download/upload/delete routes and content/2 MB validation
remain enforced. Persisted keys must be UUIDs so metadata cannot escape the root.
The configured path is frozen per service instance. Upload failures remove newly
written files; comment/attachment removal deletes metadata then cleans up files.

Before switching an existing installation, stop uploads, copy every file from the
old uploads/attachments directory into the configured root preserving UUID names,
then restart all instances with the new path. Do not delete the old copy before
verifying authenticated downloads. Back up this volume alongside database metadata
and restore the pair together. A process crash between file write and DB commit
can leave an orphan; inspect unreferenced UUID files before operational cleanup.
Issue soft deletion retains attachments and history. The local driver uses no object storage.

## Verification

Focused tests cover defaults/preferences, membership and actor exclusion, event
deduplication, assignment/unassignment, terminal/deleted issues, Vietnam calendar
boundaries and paused/once-overdue behavior, lease contention/retries/sanitized
errors, mention edit deduplication, and real filesystem persistence across service
recreation with failure cleanup. PostgreSQL migration deployment and live external
mail delivery are not performed by this implementation task.
