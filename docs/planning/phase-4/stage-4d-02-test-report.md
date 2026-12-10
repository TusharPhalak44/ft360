# Stage 4D-02 Test Report — Workspace Invitations & Mail Outbox Rendering

## 1. Execution Context

- **Branch:** `feature/phase-4d-02-workspace-invitations`
- **Baseline SHA (`HEAD` & `origin/development`):** `512941af693797e39de6b352a326ddc408015bca`
- **Environment:** Windows, Node `v20.11.1`, isolated local PostgreSQL 18 (`127.0.0.1:5432`) and Redis 8 (`127.0.0.1:6379`) started via `npm run infra:up` (Docker Engine unavailable locally).
- **Important Scope Note:** All results below reflect local verification against the final Stage 4D-02 codebase. No production deployment or GitHub Actions CI run was performed in this step.

---

## 2. Verification Summary Matrix

| Check | Command | Task ID | Result | Counts / Notes |
| --- | --- | --- | --- | --- |
| Zero-ORM Check | `npm run check:no-orm` | `task-8968` | **PASS** | Exit `0`; `0` ORM packages, strict frontend/backend & `pg.Pool` boundaries verified |
| Lint | `npm run lint` | `task-8968` | **PASS** | Exit `0`; `@ft360/api` and `@ft360/web` ESLint clean |
| Typecheck | `npm run typecheck` | `task-8968` | **PASS** | Exit `0`; `@ft360/shared-types` build + typecheck, `@ft360/api`, `@ft360/web` clean |
| Unit Tests | `npm run test:unit --workspace=@ft360/api -- --runInBand --testTimeout=15000` | `task-8914` | **PASS** | **13 passed, 13 total** suites; **231 passed, 231 total** tests (`231.778 s`) |
| Migration `0011` Rollback & Reapply | `npm run db:migrate:rollback` -> `npm run db:migrate` | `task-8914` | **PASS** | Rolled back `0011_tenant_invitation_outbox_status_view`, then cleanly reapplied `0011` |
| Migration Status | `npm run db:migrate:status` | `task-8914` | **PASS** | Migrations `0001`–`0011` all `APPLIED` (`0011` applied at `2026-12-09T21:36:47.851Z`) |
| Migration Checksums | `SELECT * FROM public.schema_migrations ORDER BY version` vs SHA-256 of `.up.sql` | `task-8968` | **PASS** | All 11 migrations (`0001`–`0011`) `MATCH=true` (`0011` prefix `b6471e14a2eb`) |
| Full Integration Suite | `npm run infra:up` + `npm run test:integration --workspace=@ft360/api` | `task-8982` | **PASS** | **13 passed, 13 total** suites; **95 passed, 95 total** tests (`203.895 s`) |
| Git Diff Hygiene | `git diff --check` | `task-8982` | **PASS** | Exit `0`; zero whitespace/conflict-marker issues |

---

## 3. Unit & Integration Suite Breakdown

### Unit Tests (`task-8914` — `13/13` suites, `231/231` tests)
- `test/unit/phase4d-02-workspace-invitations.spec.ts` (`5.47 s`): DTO validation (`CreateWorkspaceInvitationDto`, `AcceptNewUserInvitationDto`, `ListWorkspaceInvitationsQueryDto`), service orchestration, outbox sealing/rendering/retry/redaction, and PG error mapping.
- All 12 existing unit suites (`http-pipeline-and-swagger`, `phase4d-01-membership-directory`, `env-and-security-guards`, `phase4d-p1-02-shared-infrastructure`, `phase3-auth-and-guards`, `phase4d-00-database-security`, `phase4c-organization-branding-api`, `phase4b-onboarding-and-settings`, `phase4b-tenant-registration`, `phase4c-branding-storage`, `phase4a-tenant-audit-and-guards`, `phase2-repositories-and-verifier`) passed.
- *Execution note:* `--runInBand --testTimeout=15000` was used on Windows to avoid parallel worker contention timeouts under default 5000ms timeout.

### Integration Tests (`task-8982` — `13/13` suites, `95/95` tests)
- `test/integration/phase4d-02-workspace-invitations.int-spec.ts` (`10.309 s`):
  - Enforces `tenant:invitations:manage` (`403` for member without manage permission).
  - Blocks self-invite (`422 CANNOT_INVITE_SELF`) and external membership targeting admin role (`422 INVALID_ROLE_FOR_MEMBERSHIP_TYPE`).
  - Issues invitation (`201`), excludes `token_hash`, blocks duplicate `PENDING` (`409`), lists & retrieves detail with `outboxDelivery`, and rejects cross-tenant detail (`404`).
  - Verifies `dev-outbox?kind=TENANT_INVITATION` preview, `mailOutbox.deliverOutboxItem`, and masked public `GET /api/v1/invitations/preview`.
  - Enforces resend `60s` cooldown (`429`), token rotation (old token `400`), revoke outbox wipe (`400`), pending inbox, wrong-user accept (`403`), existing-user acceptance (`200`), and replay rejection (`400`).
  - Verifies concurrent `accept-register` replay protection (`201` vs `400`/`409`), authenticated-only `decline` (`401` unauthenticated, `200` authenticated recipient), and `expire-stale`.
- Regression suites passed in the same `--runInBand` run:
  - `phase4d-00-database-security.int-spec.ts` (`50.183 s`)
  - `phase4d-01-membership-directory.int-spec.ts` (`10.513 s`)
  - `phase4a-database-integrity-and-audit.int-spec.ts` (`15.355 s`)
  - `phase3-security-remediation.int-spec.ts` (`14.249 s`)
  - `phase2-database-foundation-rls.int-spec.ts` (`28.757 s`)
  - `phase4b-registration-routines.int-spec.ts` (`24.211 s`)
  - `phase4b-tenant-registration-api.int-spec.ts` (`12.963 s`)
  - `phase3-auth-negative-security.int-spec.ts` (`9.391 s`)
  - `phase3-auth-workflows.int-spec.ts` (`7.917 s`)
  - `phase4b-onboarding-and-settings.int-spec.ts` (`5.315 s`)
  - `foundation-stack-and-rls.int-spec.ts`
  - `phase4c-organization-branding.int-spec.ts` (`8.922 s`)

---

## 4. Historical Migration Immutability

`git diff` against `db/migrations/0001*` through `db/migrations/0010*` confirmed **0** modifications, and all 11 migration checksums matched `public.schema_migrations`.
