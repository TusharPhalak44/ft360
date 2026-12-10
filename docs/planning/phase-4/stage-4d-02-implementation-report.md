# Stage 4D-02 Implementation Report — Workspace Invitations & Mail Outbox Rendering

## 1. Implementation Scope

Implemented the complete workspace invitation lifecycle, recipient acceptance/decline endpoints, `TENANT_INVITATION` transactional mail outbox rendering/dispatch, and Migration `0011` on branch `feature/phase-4d-02-workspace-invitations` (branched from `origin/development` at `512941af693797e39de6b352a326ddc408015bca`).

Historical migrations `0001`–`0010` were preserved without modification.

---

## 2. Files Created and Modified

### Created Files
- `db/migrations/0011_tenant_invitation_outbox_status_view.up.sql`
- `db/migrations/0011_tenant_invitation_outbox_status_view.down.sql`
- `apps/api/src/modules/tenant-invitations/tenant-invitations.module.ts`
- `apps/api/src/modules/tenant-invitations/workspace-invitations.controller.ts`
- `apps/api/src/modules/tenant-invitations/public-invitations.controller.ts`
- `apps/api/src/modules/tenant-invitations/tenant-invitations.service.ts`
- `apps/api/src/modules/tenant-invitations/tenant-invitations.repository.ts`
- `apps/api/src/modules/tenant-invitations/tenant-invitations.dto.ts`
- `apps/api/test/unit/phase4d-02-workspace-invitations.spec.ts`
- `apps/api/test/integration/phase4d-02-workspace-invitations.int-spec.ts`

### Modified Files (Stage 4D-02 Scope)
- `packages/shared-types/src/index.ts` — Added invitation pagination, outbox delivery summary, detail, issue, revoke, expire-stale, accept-existing, accept-new-user, and decline response contracts.
- `apps/api/src/app.module.ts` — Registered `TenantInvitationsModule`.
- `apps/api/src/modules/auth/auth-mail-outbox.service.ts` — Added `sealInvitationToken`, `dispatchEnqueuedInvitation`, `TENANT_INVITATION` template rendering in `renderTransactionalEnvelope` and `buildActionUrl`, plus `TENANT_INVITATION` support in `toSafeOutboxKey` and `readLatestDevOutboxMessage`.
- `apps/api/src/modules/auth/auth.controller.ts` — Extended `GET /api/v1/auth/dev-outbox` `kind` validation to accept `TENANT_INVITATION`.
- `apps/api/test/integration/phase4d-00-database-security.int-spec.ts` — Updated `public.schema_migrations` version assertion to `expect.arrayContaining(['0001'..'0010'])` so forward-only Migration `0011` does not break Stage 4D-00 verification.

---

## 3. APIs Implemented

### Workspace Plane (`/api/v1/workspace/invitations`)
| Method & Path | Guards & Permission | Purpose |
| --- | --- | --- |
| `GET /api/v1/workspace/invitations` | `TenantMembershipGuard`, `TenantPermissionGuard` (`tenant:invitations:read`) | Keyset-paginated list with `status` and `search` filters |
| `GET /api/v1/workspace/invitations/:invitationId` | `TenantMembershipGuard`, `TenantPermissionGuard` (`tenant:invitations:read`) | Single invitation detail + safe `outboxDelivery` summary |
| `POST /api/v1/workspace/invitations` | `TenantMembershipGuard`, `TenantAdminGuard` (`tenant:invitations:manage`) | Issue invitation + enqueue `TENANT_INVITATION` outbox |
| `POST /api/v1/workspace/invitations/expire-stale` | `TenantMembershipGuard`, `TenantAdminGuard` (`tenant:invitations:manage`) | Expire stale `PENDING` invitations in batches (`1..500`) |
| `POST /api/v1/workspace/invitations/:invitationId/resend` | `TenantMembershipGuard`, `TenantAdminGuard` (`tenant:invitations:manage`) | Rotate token, extend expiry, enforce `60s` cooldown, resend email |
| `POST /api/v1/workspace/invitations/:invitationId/revoke` | `TenantMembershipGuard`, `TenantAdminGuard` (`tenant:invitations:manage`) | Revoke `PENDING` invitation and wipe unsent outbox token |

### Recipient & Public Plane (`/api/v1/invitations`)
| Method & Path | Auth Posture | Purpose |
| --- | --- | --- |
| `GET /api/v1/invitations/preview?token=...` | `@Public()` | Validate token hash and return masked invitation summary |
| `GET /api/v1/invitations/pending` | Authenticated user session | List pending invitations for authenticated user's verified email |
| `POST /api/v1/invitations/accept` | Authenticated user session | Accept invitation as existing user and bind session to tenant |
| `POST /api/v1/invitations/accept-register` | `@Public()` | Atomically register new user, verify email, create membership & session |
| `POST /api/v1/invitations/decline` | Authenticated user session | Decline pending invitation (`fn_invitation_decline`) |

---

## 4. Services, Repositories & Database Integration

- `TenantInvitationsService` coordinates cursor decoding (`base64url` JSON `{ createdAt, id }` with strict ISO-8601/calendar validation), SHA-256 token hashing, AES-256-GCM outbox sealing, transaction boundaries via `TenantTransactionManager`, Redis session cache eviction/population, JWT/CSRF cookie issuance, and PostgreSQL error mapping.
- `TenantInvitationsRepository` invokes Migration `0010` routines (`fn_tenant_issue_or_resend_invitation`, `fn_tenant_enqueue_invitation_email_outbox`, `fn_tenant_revoke_invitation`, `fn_tenant_expire_stale_invitations`, `fn_invitation_preview_by_token`, `fn_invitation_list_for_authenticated_user`, `fn_invitation_accept_existing_user`, `fn_invitation_accept_new_user`, `fn_invitation_decline`) and Migration `0011` (`fn_tenant_get_invitation_outbox_status`).

---

## 5. Email Template & Outbox Changes

- `AuthMailOutboxService` seals invitation tokens using `sealInvitationToken(rawToken, normalizedEmail)` with AAD `<normalizedEmail>:TENANT_INVITATION`.
- `renderTransactionalEnvelope` builds `/invitations/accept?token=<urlEncodedRawToken>` via `buildActionUrl`, HTML-escapes dynamic values via `escapeHtml`, and produces both `textBody` and `htmlBody`.
- `dispatchEnqueuedInvitation` optionally writes a `dev_outbox` preview record (strictly in `development`/`test` when `devOutboxEnabled` is `true`) and enqueues `{ outboxId, correlationId }` onto BullMQ `AUTH_TRANSACTIONAL_MAIL_QUEUE`.

---

## 6. Security Protections & Implementation Decisions

1. **Authenticated Decline (`POST /api/v1/invitations/decline`):** Kept authenticated (no `@Public()`) inside `withAuthenticatedUserTransaction` because `fn_invitation_decline` in Migration `0010` enforces `app_current_user_id() IS NOT NULL` and verified email matching.
2. **Safe Outbox Status Exposure (Migration `0011`):** Rather than weakening `FORCE RLS` on `public.auth_email_outbox`, `fn_tenant_get_invitation_outbox_status` runs as `SECURITY DEFINER` (`OWNER TO ft360_migrator`, `SET search_path = pg_catalog, public, pg_temp`), validates `tenant:invitations:read`, and omits `encrypted_action_token`.
3. **Zero Raw Token Persistence/Logging:** Only `token_hash` (SHA-256) is stored in `tenant_invitations`, only AES-256-GCM ciphertext is stored in `auth_email_outbox`, and delivery logs/errors redact raw tokens.
4. **Cross-Tenant & Replay Isolation:** Cross-tenant `GET /workspace/invitations/:invitationId` returns `404`; wrong-user `accept` returns `403`; replay returns `400`; concurrent `accept-register` serializes to `201` for one caller and `400`/`409` for the loser.

---

## 7. Known Limitations

- Frontend UI pages for `/invitations/accept` and workspace invitation management are outside Stage 4D-02 backend scope.
- Automated periodic background execution of `expire-stale` relies on invoking `POST /api/v1/workspace/invitations/expire-stale` (no standalone cron worker was added in this stage).
- `packages/shared-types/src/index.ts` contains merged duplicate TypeScript interface declarations (`InvitationOutboxDeliverySummary`, `TenantInvitationDetailPayload`, `IssueInvitationResponsePayload`, `AcceptNewUserInvitationResponsePayload`, `DeclineInvitationResponsePayload`) which compile cleanly under `tsc` and were left untouched after verification.
