# Stage 4D-05 Test Report — Member Status Lifecycle, Self-Leave & Ownership Transfer

## 1. Execution Context
- **Branch:** `feature/phase-4d-05-member-lifecycle-ownership`
- **Baseline:** `origin/development` @ `9ac9d3559e6a23ff0bb8da11fdd0c59ae7b34fba`
- **Runtime:** Windows, Node `v20.11.1`, isolated PostgreSQL 18 (`127.0.0.1:5432`) & Redis 8 (`127.0.0.1:6379`) via `npm run infra:up`.

## 2. Quality Gate Results

| Check | Command | Task ID | Result | Details |
| --- | --- | --- | --- | --- |
| Zero-ORM | `npm run check:no-orm` | `task-9395` | **PASS** | Exit `0`, `0` ORM packages |
| Lint | `npm run lint` | `task-9395` | **PASS** | Exit `0`, `@ft360/api` & `@ft360/web` clean |
| Typecheck | `npm run typecheck` | `task-9395` | **PASS** | Exit `0`, `@ft360/shared-types`, `@ft360/api`, `@ft360/web` clean |
| Unit Tests | `npm run test:unit --workspace=@ft360/api -- --runInBand --testTimeout=15000` | `task-9395` | **PASS** | **15/15 suites**, **245/245 tests** (`114.338 s`), including `phase4d-05-member-lifecycle-ownership.spec.ts` (`36.324 s`) |
| Migration Status | `npm run db:migrate:status` | `task-9395` | **PASS** | `0001`–`0011` all `APPLIED` (`0001`–`0011` unmodified) |
| Migration Checksums | `SELECT * FROM public.schema_migrations` vs SHA-256 | `task-9395` | **PASS** | `0001`–`0011` all `MATCH=true` |
| Full Integration Suite | `npm run test:integration --workspace=@ft360/api` | `task-9405` | **PASS** | **15/15 suites**, **100/100 tests** (`185.399 s`), including `phase4d-05-member-lifecycle-ownership.int-spec.ts` (`12.928 s`) |
| Git Diff Hygiene | `git diff --check` | `task-9405` | **PASS** | Exit `0` |

## 3. Security Scenarios Verified
- Self-suspend / self-revoke blocked (`400 CANNOT_MODIFY_OWN_MEMBERSHIP_STATUS`); secondary admin suspend of primary owner blocked (`422 PRIMARY_OWNER_TRANSFER_REQUIRED`).
- Cross-tenant status transition blocked (`404 MEMBERSHIP_NOT_FOUND`).
- Suspend evicts Tenant Alpha session (`401`/`403` on old token), preserves Tenant Beta session (`200 OK`), and repeated `SUSPEND` returns `422`.
- Simulated Redis cache outage during transition leaves DB commit intact and PostgreSQL rejects suspended/revoked access (`401`/`403`).
- Voluntary self-leave (`POST /members/me/leave`) succeeds (`200 REVOKED`), retains issued pending invitations, immediately revokes workspace access, and blocks primary owner (`422 PRIMARY_OWNER_TRANSFER_REQUIRED`).
- `GET /workspace/admins` excludes suspended/revoked members and identifies primary owner & eligible transfer targets.
- `POST /workspace/ownership/transfer` rejects wrong `confirmationSlug` (`400`), non-owner caller (`403`), suspended recipient (`422`), serializes concurrent `Promise.all` transfers (`200` vs `403`), and serializes concurrent role demotion vs transfer while preserving `1` primary owner in PostgreSQL.
- *Not executed locally:* Playwright E2E (frontend UI out of scope).
