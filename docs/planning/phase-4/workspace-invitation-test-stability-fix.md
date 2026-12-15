# Workspace Invitation Unit Test Stability Fix

## 1. Root Cause
Two unit tests in `apps/api/test/unit/phase4d-02-workspace-invitations.spec.ts` (`seals and opens TENANT_INVITATION token with recipientEmail AAD and renders escaped HTML` and `schedules retry on retryable provider failure and redacts invitation tokens from logs`) hardcoded `tokenExpiresAtIso: '2026-12-15T00:00:00.000Z'` in their `ClaimedEmailOutboxRecord` fixtures. Once the wall-clock date reached `2026-12-15`, `AuthMailOutboxService.deliverOutboxItem` correctly rejected the expired token with `TOKEN_EXPIRED_BEFORE_SEND` (`forceDeadLetter: true`).

## 2. Files Changed
- `apps/api/test/unit/phase4d-02-workspace-invitations.spec.ts` (lines 178 & 233 only)
- `docs/planning/phase-4/workspace-invitation-test-stability-fix.md`

## 3. Chosen Testing Approach
Replaced the hardcoded `2026-12-15T00:00:00.000Z` fixture timestamps with a relative future timestamp (`new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()`). No production logic or expiry validation in `AuthMailOutboxService` was modified.

## 4. Before / After Test Results
- **Before (`2026-12-15`):** `phase4d-02-workspace-invitations.spec.ts` failed 2/8 tests (`TOKEN_EXPIRED_BEFORE_SEND`); full unit suite failed (`17/18` on P3-02A branch, `276/278`).
- **After (`task-10738`):**
  - `phase4d-02-workspace-invitations.spec.ts`: **PASS — 8/8 tests** (`73.488 s`)
  - Full Unit Suite (`npm run test:unit`): **PASS — 17/17 suites, 272/272 tests** (`150.514 s`)
  - `npm run check:no-orm`: **PASS**
  - `npm run lint`: **PASS**
  - `npm run typecheck`: **PASS**
  - `npm run build --workspace=@ft360/api`: **PASS**
  - `git diff --check`: **PASS**
