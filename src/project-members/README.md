# M7 local Project members and invitations

`ProjectMembersModule` owns local membership mutations, account search and email
invitations. Existing `ProjectsController` continues to serve member listing for
both providers. No GitHub API is called by this module. Every new endpoint rejects
`GITHUB` projects.

## Wiring

Import `ProjectMembersModule` in `AppModule`. It imports `AuthModule` and
`RealtimeModule`, and consumes the global `PrismaModule`, `ConfigModule` and
`MailModule`. Mail is the shared `../mail/mail.service.js` implementation, using
`configured` and `send(to, subject, text, deliveryKey)`; configure
`GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`,
`GMAIL_SENDER_EMAIL` and `FRONTEND_URL`; see `docs/m7/GMAIL-SETUP.md`. The current application module
already contains these imports.

Requires the invitation migration `202611180011_project_invitations` and the
separately owned notification migration with nullable issue/comment references
and title/message fields. This work does not deploy either migration. The only
schema additions owned here are `ProjectInvitation`, its status enum and inverse
relations on User/Repository.

## API

Routes require the existing authenticated session. Responses are direct objects
or arrays, following existing backend conventions. Invalid DTOs return 400,
unauthorized project operations 403, absent resources 404, duplicates 409 and
email configuration/delivery failures 503. Successful POSTs return 201 and
DELETEs return 200.

| Method | Path | Input | Response |
| --- | --- | --- | --- |
| GET | `/users/search` | Query `projectId=<uuid>&q=<2–100 trimmed chars>` | Up to 20 profiles |
| POST | `/projects/:projectId/members` | `{ "userId": "<uuid>" }` | Member |
| DELETE | `/projects/:projectId/members/me` | None | `{ id, isActive: false }` |
| DELETE | `/projects/:projectId/members/:memberId` | None | `{ id, isActive: false }` |
| GET | `/projects/:projectId/invitations` | None | Invitation array |
| POST | `/projects/:projectId/invitations` | `{ "email": "person@example.com" }` | Invitation |
| POST | `/projects/:projectId/invitations/:invitationId/accept` | `{ "token": "<64 lowercase hex characters>" }` | Member |
| DELETE | `/projects/:projectId/invitations/:invitationId` | None | Revoked invitation |

Search requires active ownership of the specific local project and returns only
`id, login, displayName, name, avatarUrl, customAvatarUrl`. Search excludes active
members; results never contain identity email, provider identifiers or tokens.

Invitation responses contain `id, projectId, email, status, invitedById,
expiresAt, acceptedById, acceptedAt, createdAt, updatedAt`. Neither raw tokens nor
hashes are returned, including list responses. Pending-email uniqueness is
case-insensitive; email acceptance is deliberately case-sensitive and uses only
current, verified `AuthIdentity.email`. No identity is linked or created by
acceptance.

## FE email-link contract

```text
${FRONTEND_URL}/invitations/${projectId}/${invitationId}#token=${token}
```

The acceptance page must read `token` from the URL fragment, preserve it through
OAuth login (for example in session storage), then submit the token in the POST
JSON body above after login. Keep it out of query strings, analytics, console
logs and error reports. The link itself never accepts a member through GET.

## Transactions and lifecycle

Project row locks serialize mutations with owner transfer and existing
collaboration transactions. Authorization is rechecked under the same lock.
Direct additions write the membership and Vietnamese `PROJECT_MEMBER` in-app
notice atomically. Owner membership cannot be removed or duplicated. Removal
and self-leave set `isActive=false`, retain history and attribution, and evict
revoked sockets via `refreshRepoAccess`. Rejoining reuses the same member ID.
Historical TeamMember rows are retained: Team readers must filter by active
project membership; notification recipients must do the same.

Invitations use a random 256-bit token, SHA-256 hash, seven-day lifetime and a
database partial unique index on project + lowercase email while PENDING.
Expired invitations are marked EXPIRED when their project invitations are
listed, created, accepted or revoked. Acceptance/revocation errors for expired
invitations occur after committing expiry. No background expiry scheduler is
required for authorization: expired tokens cannot be accepted.

Unconfigured email fails before creating a row. Delivery happens after commit,
outside the project lock, using a per-invitation delivery key. On a reported
delivery failure, a still-pending invitation becomes REVOKED and the API returns
503; the Owner can create a replacement. A process crash between commit and send
can leave a pending but undelivered invitation: the Owner can revoke and retry.
There is no durable invitation email retry outbox in this scoped implementation.

## Tests

```powershell
npx vitest run src/project-members/tests/project-members.dto.spec.ts
$env:RUN_PROJECT_MEMBERS_DB_TESTS='1'
npx vitest run src/project-members/tests/project-members.integration.spec.ts
```

DB tests create and clean up a random `m7_members_test_*` schema and apply
migrations exclusively there. They use the configured database's existing
pgvector extension, never deploy into application tables, and stub mail and
realtime. Coverage includes permissions, GitHub rejection, exact verified email,
token secrecy, expiry persistence, revocation, duplicate/racing mutations,
rollback, historical attribution, delivery failure and HTTP validation.
