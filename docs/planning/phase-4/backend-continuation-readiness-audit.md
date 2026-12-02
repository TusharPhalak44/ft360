# FunnelTrack360 — Stage 4B-BE-03 Backend Continuation & API Readiness Assessment

**Document Version:** 1.0.0  
**Audit Date:** 2026-11-28  
**Audit Scope:** Backend Architecture & Enterprise API Continuation Assessment (Post-Stage 4B-API-02 Baseline)  
**Execution Plane:** BACKEND / API Track Exclusively  
**Canonical Baseline:** `origin/development` @ `9458344` (`Merge pull request #9 from TusharPhalak44/feature/phase-4b-onboarding-profile-settings-api`)  
**Active Worktree:** `feature/phase-4b-onboarding-profile-settings-api` @ `27a5d83`  
**Audit Mode:** READ-ONLY AUDIT & ARCHITECTURAL PLANNING (Zero Code/DB Changes)

---

## 1. Git and Repository Baseline

### 1.1 Milestone Verification
The repository has reached and confirmed the following verified milestones:
1. **Phase 1 — Monorepo Foundation:** Turborepo monorepo structure, package boundaries (`@ft360/shared-types`, `@ft360/api`, `@ft360/web`), ESLint flat config, TypeScript strict mode, and automated Zero-ORM gate.
2. **Phase 2 — Database Foundation:** PostgreSQL 18 with least-privilege roles (`ft360_migrator`, `ft360_app`), RLS helper functions, schema migration runner (`SqlMigrationRunner`), and canary RLS tests.
3. **Phase 3 — Authentication Foundation:** Hybrid secure cookie + Bearer authentication, rotating opaque refresh tokens with family tracking, brute-force lockout, single-use email verification, and password reset outbox.
4. **Stage 4A — Tenant Foundation:** Core tenant tables, composite tenant foreign keys `(tenant_id, id)`, operational state validation triggers, tenant audit immutability triggers, and session eviction routines.
5. **Stage 4B — Tenant Registration API (PR #8, `f99f609`):** Public onboarding plane endpoints `GET /api/v1/tenants/slug-availability` and `POST /api/v1/tenants/register` backed by stored procedure `public.fn_tenant_provision_organization`.
6. **Stage 4B-API-02 — Onboarding, Organization Profile & Settings APIs (PR #9, `9458344`):** Workspace plane endpoints for 4-step wizard state management, optimistic locking profile updates, and Redis cache-aside settings.

### 1.2 Git Reference Points
- **Upstream Development HEAD:** `9458344 Merge pull request #9 from TusharPhalak44/feature/phase-4b-onboarding-profile-settings-api`
- **Feature Branch HEAD:** `27a5d83 test(api): persist active tenant context in session fixtures`
- **Canonical Migrations:** Migrations `0001` through `0009` are fully applied, reversible (`down.sql`), and verified idempotent.

---

## 2. Backend Module Inventory

Every backend domain is classified using strict evidence-based criteria:
- **`IMPLEMENTED`**: Production source code, database tables/routines, and passing test suites exist.
- **`PARTIALLY IMPLEMENTED`**: Database schema or helper routines exist, but REST controllers, services, or full lifecycle workflows are incomplete.
- **`PLANNED`**: Formally specified in planning documents (`phase-4-api-specification.md`), but zero production code written.
- **`NOT IMPLEMENTED`**: No database schema, source code, or tests exist.
- **`BLOCKED`**: Depends on prior unmerged layers or external decisions.

### A. Platform Foundation
| Capability | Classification | Evidence & Verified State |
|---|:---:|---|
| **Authentication** | `IMPLEMENTED` | `modules/auth/` (`auth.controller.ts`, `auth.service.ts`, `token.service.ts`, `auth.repository.ts`). Hybrid cookie/Bearer, single-use refresh rotation, lockout. |
| **User Management** | `PARTIALLY IMPLEMENTED` | Self-service registration, password reset, and `/auth/me` are implemented. Administrative user directory and global user management APIs are not yet authored. |
| **Tenant Registration** | `IMPLEMENTED` | `modules/tenant-registration/` (`tenant-registration.controller.ts`). Slug availability check with Redis rate-limiting and atomic tenant creation. |
| **Tenant Provisioning** | `IMPLEMENTED` | Stored procedure `public.fn_tenant_provision_organization` (`0009_phase4b_tenant_registration_routines.up.sql`). Creates tenant, profile, settings, onboarding state, owner membership, and admin role atomically. |
| **Tenant Membership** | `PARTIALLY IMPLEMENTED` | Table `public.tenant_memberships` and `TenantMembershipGuard` are active. Workspace-facing member management APIs (roster listing, role changes, membership suspension) are not yet implemented. |
| **Tenant Switching** | `IMPLEMENTED` | `POST /api/v1/auth/select-organization` and `POST /api/v1/auth/exit-organization` in `auth.controller.ts`. Validates active membership and issues bound tokens. |
| **Tenant Lifecycle** | `PARTIALLY IMPLEMENTED` | Database routine `public.fn_platform_transition_tenant_status` exists in migration `0008`. Control plane REST endpoints for tenant suspension/cancellation are stubs. |
| **Session Management** | `IMPLEMENTED` | `auth.controller.ts` (`GET /auth/sessions`, `DELETE /auth/sessions/:sessionId`, `POST /auth/logout-all`). Redis session caching, tombstoning, and idle TTL enforcement. |
| **RBAC and Permissions** | `IMPLEMENTED` | Tables `roles`, `permissions`, `role_permissions`, `user_role_assignments`. Guards `TenantAdminGuard`, `TenantPermissionGuard`, and decorator `@RequirePermissions`. |
| **Audit Logging** | `IMPLEMENTED` | Append-only tables `auth_audit_logs` and `tenant_audit_logs` protected by PostgreSQL immutable triggers. Queryable via `tenant-audit.controller.ts` and `platform-boundary.controller.ts`. |

### B. Organization Management
| Capability | Classification | Evidence & Verified State |
|---|:---:|---|
| **Organization Onboarding** | `IMPLEMENTED` | `modules/tenant-onboarding/` (`tenant-onboarding.controller.ts`). Implements APIs #3, #4, #5: step retrieval, step saving/skipping, and final completion. |
| **Organization Profile** | `IMPLEMENTED` | `modules/organization-profile/` (`organization-profile.controller.ts`). Implements APIs #6, #7: read and update with optimistic locking (`expectedVersion`). |
| **Organization Settings** | `IMPLEMENTED` | `modules/organization-settings/` (`organization-settings.controller.ts`). Implements APIs #8, #9: regional/localization preferences with Redis cache-aside. |
| **Organization Branding** | `PLANNED` | Tables `tenant_branding_settings` and `tenant_branding_assets` exist in migration `0007`. Endpoints #10–#14 specified in `phase-4-api-specification.md`, but no backend code authored. |
| **Logo & Document Storage** | `PLANNED` | Table `tenant_branding_assets` schema specifies checksums, MIME filtering, dimension bounds, and byte constraints. Storage abstraction and upload handlers are missing. |
| **Organization Preferences** | `IMPLEMENTED` | Handled within `organization-settings.controller.ts` (timezone, dateFormat, timeFormat, currency, fiscalYearStart, directory privacy). |

### C. HRMS (Human Resource Management System)
| Capability | Classification | Evidence & Verified State |
|---|:---:|---|
| **Employee Management** | `NOT IMPLEMENTED` | No database schema, DTOs, or controllers exist. |
| **Employee Lifecycle** | `NOT IMPLEMENTED` | No onboarding, probation, promotion, or offboarding workflows. |
| **Department Management** | `NOT IMPLEMENTED` | No department tables or hierarchy models exist. |
| **Designation Management** | `NOT IMPLEMENTED` | No job title or designation tables exist. |
| **Attendance Tracking** | `NOT IMPLEMENTED` | No punch-in, geofence, or attendance logs exist. |
| **Leave Management** | `NOT IMPLEMENTED` | No leave policy, balance, or approval tables exist. |
| **Payroll Foundations** | `NOT IMPLEMENTED` | No salary structures, tax declarations, or payroll cycles exist. |
| **Recruitment & Hiring** | `NOT IMPLEMENTED` | No job requisition or candidate pipeline models exist. |
| **Performance Management** | `NOT IMPLEMENTED` | No appraisal cycles, OKRs, or KPI tracking exist. |
| **Employee Self-Service** | `NOT IMPLEMENTED` | No employee self-service endpoints exist. |

### D. CRM (Customer Relationship Management)
| Capability | Classification | Evidence & Verified State |
|---|:---:|---|
| **Leads** | `NOT IMPLEMENTED` | No lead scoring, capture, or assignment schema exists. |
| **Contacts** | `NOT IMPLEMENTED` | No customer contact directory schema exists. |
| **Accounts** | `NOT IMPLEMENTED` | No B2B client account management schema exists. |
| **Opportunities** | `NOT IMPLEMENTED` | No deal tracking or stage management schema exists. |
| **Activities** | `NOT IMPLEMENTED` | No customer call, email, or meeting logs exist. |
| **Pipelines** | `NOT IMPLEMENTED` | No customizable sales pipeline stages exist. |
| **Follow-ups** | `NOT IMPLEMENTED` | No task scheduling or CRM reminders exist. |

### E. Sales & Commerce
| Capability | Classification | Evidence & Verified State |
|---|:---:|---|
| **Products & Services** | `NOT IMPLEMENTED` | No product catalog, SKU, or pricing tables exist. |
| **Quotations** | `NOT IMPLEMENTED` | No quotation generation or versioning models exist. |
| **Proposals** | `NOT IMPLEMENTED` | No proposal tracking or client sign-off models exist. |
| **Sales Orders** | `NOT IMPLEMENTED` | No sales order processing or fulfillment schema exists. |
| **Invoicing Foundations** | `NOT IMPLEMENTED` | No invoice ledger, tax calculation, or payment receipt models exist. |
| **Sales Performance** | `NOT IMPLEMENTED` | No revenue quota or sales rep performance telemetry exists. |

### F. Operations & Workflows
| Capability | Classification | Evidence & Verified State |
|---|:---:|---|
| **Task Management** | `NOT IMPLEMENTED` | No cross-module task delegation or kanban tables exist. |
| **Workflow Management** | `NOT IMPLEMENTED` | No state machine or multi-step approval engine exists. |
| **Approvals** | `NOT IMPLEMENTED` | No multi-tier hierarchical sign-off tables exist. |
| **Projects** | `NOT IMPLEMENTED` | No project milestone, deliverable, or time tracking exists. |
| **Work Allocation** | `NOT IMPLEMENTED` | No resource capacity or scheduling schema exists. |
| **Notifications** | `PARTIALLY IMPLEMENTED` | Database outbox `auth_email_outbox` and claiming routines (`fn_auth_claim_email_outbox_batch`) exist for email delivery. In-app and push notification systems are NOT IMPLEMENTED. |

---

## 3. Implemented API Inventory

All active backend endpoints exposed under `/api/v1`:

```
========================================================================================================================
METHOD   PATH                                            AUTH REQUIRED?     PERMISSIONS REQUIRED      STATUS
========================================================================================================================
GET      /public/branding                                Public             None                      IMPLEMENTED
GET      /health, /health/ready, /health/live            Public             None                      IMPLEMENTED
GET      /auth/csrf                                      Public             None                      IMPLEMENTED
POST     /auth/register                                  Public             None                      IMPLEMENTED
POST     /auth/verify-email                              Public             None                      IMPLEMENTED
POST     /auth/resend-verification                       Public             None                      IMPLEMENTED
POST     /auth/login                                     Public             None                      IMPLEMENTED
POST     /auth/refresh                                   Cookie/Bearer      None                      IMPLEMENTED
POST     /auth/logout                                    Cookie/Bearer      None                      IMPLEMENTED
POST     /auth/logout-all                                Cookie/Bearer      None                      IMPLEMENTED
POST     /auth/forgot-password                           Public             None                      IMPLEMENTED
POST     /auth/reset-password                            Public             None                      IMPLEMENTED
GET      /auth/me                                        Cookie/Bearer      None                      IMPLEMENTED
GET      /auth/sessions                                  Cookie/Bearer      None                      IMPLEMENTED
DELETE   /auth/sessions/:sessionId                       Cookie/Bearer      None                      IMPLEMENTED
POST     /auth/select-organization                       Cookie/Bearer      None (Active Member)      IMPLEMENTED
POST     /auth/exit-organization                         Cookie/Bearer      None                      IMPLEMENTED
GET      /auth/dev-outbox                                Public (Dev Only)  None                      IMPLEMENTED
GET      /tenants/slug-availability                      Authenticated      None (Verified User)      IMPLEMENTED
POST     /tenants/register                               Authenticated      None (Verified User)      IMPLEMENTED
GET      /workspace/onboarding                           Tenant-Scoped      tenant:organization:read  IMPLEMENTED
PATCH    /workspace/onboarding/steps/:step               Tenant-Scoped      tenant:organization:manage IMPLEMENTED
POST     /workspace/onboarding/complete                  Tenant-Scoped      tenant:organization:manage IMPLEMENTED
GET      /workspace/organization/profile                 Tenant-Scoped      tenant:organization:read  IMPLEMENTED
PUT      /workspace/organization/profile                 Tenant-Scoped      tenant:organization:manage IMPLEMENTED
GET      /workspace/organization/settings                Tenant-Scoped      tenant:settings:read      IMPLEMENTED
PUT      /workspace/organization/settings                Tenant-Scoped      tenant:settings:manage    IMPLEMENTED
GET      /workspace/context                              Tenant-Scoped      None (Active Member)      IMPLEMENTED
GET      /workspace/audit-logs                           Tenant-Scoped      audit:tenant:read         IMPLEMENTED
GET      /workspace/admin/auth-logs                      Tenant-Scoped      Admin Membership          IMPLEMENTED
GET      /workspace/admin/rbac-posture                   Tenant-Scoped      rbac:roles:manage         IMPLEMENTED
GET      /platform/auth/overview                         Platform Admin     Super Admin Context       IMPLEMENTED
GET      /platform/audit/auth-logs                       Platform Admin     Super Admin Context       IMPLEMENTED
========================================================================================================================
```

---

## 4. Missing API Inventory (Phase 4 Tenant Scope)

The following endpoints are formally specified in `docs/planning/phase-4/phase-4-api-specification.md` but are not yet implemented in backend code:

### 4.1 Organization Branding & Asset Management (Module 4.9 — 5 Endpoints)
- `GET /api/v1/workspace/branding`: Retrieves resolved branding theme (primary/accent colors, logo URLs, favicon URL).
- `PUT /api/v1/workspace/branding`: Updates branding theme colors, typography, support URLs, and email footer.
- `POST /api/v1/workspace/branding/assets`: Multipart asset upload (LOGO_LIGHT, LOGO_DARK, FAVICON) with magic-byte validation, dimension checking, and checksum deduplication.
- `GET /api/v1/workspace/branding/assets/:assetId/content`: Streams binary raster/SVG assets with strict content-type headers.
- `DELETE /api/v1/workspace/branding/assets/:assetId`: Safely unlinks and soft-deletes a branding asset.

### 4.2 Member Invitations & Lifecycle (Module 4.6 — 7 Endpoints)
- `GET /api/v1/workspace/invitations`: Paginated listing of pending, accepted, expired, and revoked invitations.
- `POST /api/v1/workspace/invitations`: Creates single-use cryptographic invitation, links target role, and queues outbox email.
- `POST /api/v1/workspace/invitations/:invitationId/resend`: Regulates invitation resending with cooldown protection.
- `POST /api/v1/workspace/invitations/:invitationId/revoke`: Revokes a pending invitation.
- `GET /api/v1/invitations/preview`: Public endpoint to preview invitation metadata by cryptographic token without authentication.
- `POST /api/v1/invitations/accept`: Authenticated acceptance of invitation, creating `tenant_memberships` and role assignment.
- `POST /api/v1/invitations/accept-register`: Atomic registration and invitation acceptance for new users.

### 4.3 Workspace Members, Roles & Administrator Roster (Modules 4.5 & 4.7 — 7 Endpoints)
- `GET /api/v1/workspace/members`: Paginated member directory with role, status, and department filtering.
- `PATCH /api/v1/workspace/members/:membershipId`: Updates member job title, department, or internal attributes.
- `POST /api/v1/workspace/members/:membershipId/status`: Activates or suspends membership and evicts active sessions.
- `GET /api/v1/workspace/roles`: Retrieves available system and custom roles within the active tenant.
- `PUT /api/v1/workspace/members/:membershipId/roles`: Replaces assigned roles on a tenant membership.
- `GET /api/v1/workspace/admins`: Retrieves organization administrator roster and primary owner posture.
- `POST /api/v1/workspace/admins/transfer-ownership`: Atomically transfers primary owner status to another administrator via `fn_tenant_transfer_primary_owner`.

### 4.4 Platform Control Plane Operations (Modules 4.1, 4.4, 4.5 & 4.10 — 6 Endpoints)
- `GET /api/v1/platform/tenants`: Global tenant listing with pagination, search, and lifecycle status filter.
- `POST /api/v1/platform/tenants`: Platform super-admin manual tenant provisioning.
- `GET /api/v1/platform/tenants/:tenantId`: Deep inspection of a single tenant organization.
- `PATCH /api/v1/platform/tenants/:tenantId/status`: Transitions tenant lifecycle (`ACTIVE`, `SUSPENDED`, `CANCELLED`).
- `GET /api/v1/platform/tenants/:tenantId/members`: Global inspection of memberships belonging to a target tenant.
- `GET /api/v1/platform/audit/tenant-logs`: Cross-tenant operational audit log investigation.

---

## 5. Database Capability Assessment

PostgreSQL Migrations `0001` through `0009` have established a robust enterprise database foundation:

1. **Strict RLS Architecture:**
   - Every tenant table enforces `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and `ALTER TABLE ... FORCE ROW LEVEL SECURITY`.
   - Security policies strictly evaluate against session variables:
     - `public.app_current_tenant_id()` -> `current_setting('app.current_tenant_id', true)::uuid`
     - `public.app_current_user_id()` -> `current_setting('app.current_user_id', true)::uuid`
2. **Schema Coverage for Upcoming Phases:**
   - **Branding Ready:** `tenant_branding_settings` and `tenant_branding_assets` tables are fully defined in migration `0007` with MIME constraints, byte size bounds, and FK references.
   - **Invitations Ready:** `tenant_invitations` table is fully defined in migration `0008` with token hash uniqueness, TTL expiry, and resend limits.
   - **Integrity Routines Ready:**
     - `fn_tenant_enqueue_invitation_email_outbox`: Atomically inserts invitation and queues outbox email.
     - `fn_tenant_transfer_primary_owner`: Validates target admin and safely swaps ownership.
     - `fn_tenant_evict_member_sessions`: Evicts active sessions when membership is suspended or revoked.
     - `trigger_prevent_last_tenant_admin_removal`: Prevents organizations from being orphaned without an administrator.
3. **Database Migration Status:**
   - **Zero New Migrations Required for Stage 4C or 4D.** All required tables, check constraints, indexes, and stored routines for Branding, Assets, Invitations, and Member Management already exist in the verified canonical database.

---

## 6. Security & Transaction Architecture Assessment

1. **Transaction Isolation (`TenantTransactionManager`):**
   - Workspace operations strictly execute through `TenantTransactionManager.withVerifiedMemberTransaction()`.
   - The transaction begins with `SET LOCAL app.current_tenant_id = $1` and `SET LOCAL app.current_user_id = $2`.
   - Any query attempting to read or write cross-tenant records is blocked at the database engine level by RLS policies, even if application code forgets a `WHERE tenant_id = ...` filter.
2. **Authorization Guards:**
   - `TenantMembershipGuard`: Confirms active membership in an operational tenant before controller execution.
   - `TenantAdminGuard`: Ensures membership has administrative privileges or matches primary ownership.
   - `TenantPermissionGuard`: Enforces granular RBAC permissions via `@RequirePermissions('permission:code')`.
3. **Audit Immutability:**
   - Both `auth_audit_logs` and `tenant_audit_logs` are protected by triggers rejecting `UPDATE` or `DELETE` statements (`42501 Insufficient Privilege`).
   - Audit logging occurs within the operational transaction or via autonomous logging channels.

---

## 7. Permission Matrix Assessment

All required permissions for Phase 4 are already seeded in `public.permissions`:

| Permission Code | Scope Plane | Module | Seeded Migration | Covered Controller Endpoints |
|---|:---:|:---:|:---:|---|
| `tenant:organization:read` | `TENANT` | `M04` | `0004` | `GET /workspace/onboarding`, `GET /workspace/organization/profile` |
| `tenant:organization:manage` | `TENANT` | `M04` | `0004` | `PATCH /workspace/onboarding/steps/:step`, `POST /workspace/onboarding/complete`, `PUT /workspace/organization/profile` |
| `tenant:settings:read` | `TENANT` | `M04` | `0007` | `GET /workspace/organization/settings` |
| `tenant:settings:manage` | `TENANT` | `M04` | `0007` | `PUT /workspace/organization/settings` |
| `tenant:branding:read` | `TENANT` | `M04` | `0007` | Specified for Stage 4C (`GET /workspace/branding`, `GET /workspace/branding/assets/:id/content`) |
| `tenant:branding:manage` | `TENANT` | `M04` | `0007` | Specified for Stage 4C (`PUT /workspace/branding`, `POST /workspace/branding/assets`, `DELETE /assets/:id`) |
| `tenant:invitations:read` | `TENANT` | `M04` | `0007` | Specified for Stage 4D (`GET /workspace/invitations`) |
| `tenant:invitations:manage` | `TENANT` | `M04` | `0007` | Specified for Stage 4D (`POST /workspace/invitations`, `/resend`, `/revoke`) |
| `tenant:members:read` | `TENANT` | `M04` | `0004` | Specified for Stage 4E (`GET /workspace/members`) |
| `tenant:members:manage` | `TENANT` | `M04` | `0004` | Specified for Stage 4E (`PATCH /workspace/members/:id`, `/status`) |
| `tenant:roles:assign` | `TENANT` | `M05` | `0007` | Specified for Stage 4E (`PUT /workspace/members/:id/roles`) |
| `tenant:admins:read` | `TENANT` | `M04` | `0007` | Specified for Stage 4E (`GET /workspace/admins`) |
| `tenant:admins:manage` | `TENANT` | `M04` | `0007` | Specified for Stage 4E (`POST /workspace/admins/transfer-ownership`) |
| `audit:tenant:read` | `TENANT` | `M31` | `0007` | `GET /workspace/audit-logs` |

---

## 8. Frontend Integration Contract Mapping

The frontend application (`apps/web`) is developed independently. The backend serves as the single source of truth for security and authorization.

### 8.1 API Response Standard
All backend endpoints return the standard envelope:
```typescript
export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
  meta?: {
    correlationId?: string;
    timestamp?: string;
    [key: string]: unknown;
  };
}

export interface ApiErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
    correlationId?: string;
    timestamp?: string;
  };
}
```

### 8.2 Frontend Integration Deficits
While the backend has implemented APIs `#1` through `#9`, `apps/web/src/lib/api/client.ts` currently lacks typed SDK methods for:
- Tenant slug checking (`/tenants/slug-availability`)
- Tenant registration (`/tenants/register`)
- Onboarding state management (`/workspace/onboarding`, `/workspace/onboarding/steps/:step`, `/workspace/onboarding/complete`)
- Organization profile read/write (`/workspace/organization/profile`)
- Organization settings read/write (`/workspace/organization/settings`)

These contracts are already published in `@ft360/shared-types`. The backend is ready to receive requests immediately once the frontend client connects.

---

## 9. Scalability Assessment

1. **Multi-Organization Scaling:**
   - RLS policies use B-tree indexed `tenant_id` columns, enabling horizontal partitioning and sub-millisecond tenant record isolation.
2. **Cache-Aside Architecture:**
   - Organization settings use Redis cache-aside with a 1-hour TTL and automated invalidation on mutations, reducing database load for localization checks.
3. **Optimistic Locking:**
   - All profile, settings, and onboarding updates require `expectedVersion`. Concurrent writes return HTTP `409 Conflict`, eliminating silent data overwrites.
4. **Background Job Processing:**
   - BullMQ and Redis are wired for transactional email outbox claiming and asynchronous delivery, insulating HTTP request lifecycles from mail server latency.

---

## 10. Technical Debt & Architectural Risks

1. **Local Test Infrastructure Gap:**
   - Docker daemon was offline on the development machine during recent verification cycles, preventing local execution of the full PostgreSQL integration test suite. CI in GitHub Actions currently serves as the primary integration gate.
2. **Missing Asset Storage Layer:**
   - While `tenant_branding_assets` schema exists in PostgreSQL, an enterprise S3/MinIO/local blob storage service abstraction is not yet implemented. For Stage 4C, a disk/database-backed storage driver must be established.
3. **Onboarding Completeness Dependency:**
   - Onboarding Step 3 (`org-branding`) and Step 4 (`team-invites`) can currently only be skipped. To complete a non-skipped onboarding wizard flow, Stage 4C (Branding) and Stage 4D (Invitations) must be completed.

---

## 11. Recommended Next Backend Milestone

### **Recommended Milestone: Stage 4C-API-01 — Organization Branding & Asset Management (APIs #10–#14)**

#### Why Stage 4C is the Strategic Next Step:
1. **Unblocks Onboarding Step 3 (`org-branding`):** Directly completes the third step of the Onboarding Wizard implemented in Stage 4B-API-02.
2. **Zero Database Migrations Required:** The database schema (`tenant_branding_settings` and `tenant_branding_assets`) is 100% complete and tested in Migration `0007`.
3. **Self-Contained Scope:** Does not depend on external email delivery or complex invitation lifecycles (which belongs to Stage 4D).
4. **Delivers Essential Customization:** Enables logos, favicons, brand colors, and theme customization required by the frontend layout shell.

---

## 12. Implementation Sequence for Stage 4C-API-01

```
Stage 4C-API-01: Organization Branding & Asset Management
│
├── Step 1: Shared Types & DTO Definitions
│   ├── Update packages/shared-types with Branding & Asset contracts
│   └── Define request/response DTOs with class-validator in apps/api
│
├── Step 2: Storage Service Foundation
│   ├── Author StorageDriver interface (local disk / byte storage)
│   └── Implement magic-byte verification (PNG, JPEG, WebP) and dimension checking
│
├── Step 3: Organization Branding Repository
│   ├── Author queries for tenant_branding_settings with RLS isolation
│   └── Author queries for tenant_branding_assets with checksum deduplication
│
├── Step 4: Organization Branding Service & Controller
│   ├── GET /workspace/branding (resolved branding theme)
│   ├── PUT /workspace/branding (optimistic locking theme update)
│   ├── POST /workspace/branding/assets (validated asset upload)
│   ├── GET /workspace/branding/assets/:assetId/content (binary stream)
│   └── DELETE /workspace/branding/assets/:assetId (safe asset unlinking)
│
└── Step 5: Comprehensive Testing & Verification
    ├── Unit test suite (Jest) covering service logic & magic-byte validation
    ├── Integration test suite (Supertest) verifying RLS isolation & file streaming
    └── Zero-ORM & Typecheck gates
```

---

## 13. Acceptance Criteria for Stage 4C-API-01

1. **API #10 (`GET /workspace/branding`):** Returns resolved colors, logo URLs, and favicon URL with fallback defaults.
2. **API #11 (`PUT /workspace/branding`):** Updates hex color codes with regex validation (`^#[0-9a-fA-F]{6}$`), enforces optimistic locking (`expectedVersion`), and invalidates cache.
3. **API #12 (`POST /workspace/branding/assets`):** Rejects files over 2MB (logos) or 256KB (favicons); enforces MIME allowlist (`image/png`, `image/jpeg`, `image/webp`); strips EXIF metadata; computes SHA-256.
4. **API #13 (`GET /workspace/branding/assets/:assetId/content`):** Streams binary asset content with correct `Content-Type`, `ETag`, and `Cache-Control: public, max-age=86400` headers.
5. **API #14 (`DELETE /workspace/branding/assets/:assetId`):** Safely deletes asset record and unlinks any references in `tenant_branding_settings`.
6. **Negative RLS Verification:** Requests by User Beta attempting to access Tenant Alpha branding assets must be rejected with HTTP 404/403.
7. **Audit Trail:** Every branding mutation must record an immutable entry in `public.tenant_audit_logs`.

---

## 14. Expected Files for Stage 4C-API-01 Implementation

### New Files to Create:
- `apps/api/src/modules/organization-branding/organization-branding.module.ts`
- `apps/api/src/modules/organization-branding/organization-branding.controller.ts`
- `apps/api/src/modules/organization-branding/organization-branding.service.ts`
- `apps/api/src/modules/organization-branding/organization-branding.repository.ts`
- `apps/api/src/modules/organization-branding/organization-branding.dto.ts`
- `apps/api/src/modules/organization-branding/branding-storage.service.ts`
- `apps/api/test/unit/phase4c-organization-branding.spec.ts`
- `apps/api/test/integration/phase4c-organization-branding.int-spec.ts`

### Existing Files to Update:
- `packages/shared-types/src/index.ts` (export new branding payload types)
- `apps/api/src/app.module.ts` (register `OrganizationBrandingModule`)

---

## 15. Dependencies & Blockers

- **Zero External Blockers:** The database schema is ready, permissions are seeded, and transaction managers are operational.
- **Frontend Independence:** The backend implementation can proceed completely independently of UI progress.
- **Human Decision Required:** Explicit human authorization is required before beginning Stage 4C-API-01 implementation.
