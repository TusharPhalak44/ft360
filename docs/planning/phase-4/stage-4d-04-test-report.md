# Stage 4D-04 Test Report

## 1. Execution Context
- **Branch:** `feature/phase-4d-04-roles-metadata-onboarding`
- **Baseline:** `origin/development` @ `7b7818630abdecae7fbcc79ff663663833c35329`
- **Task ID:** `task-9204`
- **Runtime:** Windows, Node `v20.11.1`, isolated PostgreSQL 18 (`127.0.0.1:5432`) & Redis 8 (`127.0.0.1:6379`) via `npm run infra:up`.

## 2. Verification Results

| Check | Command | Result | Details |
| --- | --- | --- | --- |
| Zero-ORM | `npm run check:no-orm` | **PASS** | Exit `0`, `0` ORM packages |
| Lint | `npm run lint` | **PASS** | Exit `0`, `@ft360/api` & `@ft360/web` clean |
| Typecheck | `npm run typecheck` | **PASS** | Exit `0`, `@ft360/shared-types`, `@ft360/api`, `@ft360/web` clean |
| Unit Tests | `npm run test:unit --workspace=@ft360/api -- --runInBand --testTimeout=15000` | **PASS** | **14/14 suites**, **240/240 tests** (`62.147 s`), including `phase4d-04-roles-metadata-onboarding.spec.ts` (`20.368 s`) |
| Migration Status | `npm run db:migrate:status` | **PASS** | `0001`–`0011` all `APPLIED` (`0001`–`0011` unmodified) |
| Full Integration Suite | `npm run test:integration --workspace=@ft360/api` | **PASS** | **14/14 suites**, **98/98 tests** (`272.81 s`), including `phase4d-04-roles-metadata-onboarding.int-spec.ts` (`56.269 s`) |
| Git Diff Hygiene | `git diff --check` | **PASS** | Exit `0` |

## 3. Security & Regression Coverage Verified
- Assignable permissions omit `PLATFORM`; `PLATFORM` permission assignment blocked (`422`).
- `GRANT_SUBSET_VIOLATION` blocked (`403`) for secondary admin lacking `tenant:invitations:manage`.
- System roles (`tenant_admin`, `member`) immutable (`403`).
- `ROLE_IN_USE` blocks deleting assigned custom role (`409`); cross-tenant role access returns `404`.
- `PUT /workspace/members/:membershipId/roles` enforces `PRIMARY_OWNER_PROTECTED` (`422`), `tenant:admins:manage` (`403`), cross-tenant role rejection (`422`), `PARTNER` admin rejection (`422`), and records `auditLogId`.
- `PATCH /workspace/members/:membershipId` enforces `tenant:members:manage` (`403`), rejects `isPrimaryOwner` (`400`), blocks duplicate `employeeCode` (`409`), and records `TENANT_MEMBER_UPDATED`.
- Onboarding Step 4 (`team-invites`) rolls back atomically on partial invitation failure, emits invitations + advances version on valid batch, and rejects stale `expectedVersion` (`409`).
- *Not executed:* Playwright E2E (`apps/web` UI for Stage 4D is out of scope) and GitHub Actions CI (branch not pushed yet).
