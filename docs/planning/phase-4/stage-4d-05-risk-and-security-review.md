# Stage 4D-05 Risk & Security Review

**Verified Baseline:** `origin/development` @ `9ac9d3559e6a23ff0bb8da11fdd0c59ae7b34fba`

---

## 1. Threat Model & 14 Cross-Cutting Security Scenarios

| # | Scenario | Threat / Failure | Expected Behavior | Enforcement Layer & DB Protection | Test Requirement |
|---|---|---|---|---|---|
| **1** | Primary owner attempts to leave without transferring ownership | Tenant orphaned without owner | Rejected with `422 PRIMARY_OWNER_TRANSFER_REQUIRED` | Service + `lockMembershipForUpdate` (`is_primary_owner`) + `0010` `trg_tenant_memberships_immutability` | Integration test: owner `POST /members/me/leave` -> `422` |
| **2** | Last tenant administrator is suspended | Tenant left with 0 active admins | Blocked (`PRIMARY_OWNER_TRANSFER_REQUIRED` / `409 LAST_TENANT_ADMIN_PROTECTED`) | `0010` `fn_tenant_transition_member_status` + `PRIMARY_OWNER_PROTECTED` | Integration test: attempt to suspend/demote last admin -> blocked |
| **3** | Ownership recipient becomes suspended during transfer | Suspended user becomes primary owner | Transfer fails `422 TARGET_MUST_BE_ACTIVE_INTERNAL_MEMBER` | `0008` `fn_tenant_transfer_primary_owner` locks `target_member FOR UPDATE` and checks `status = 'ACTIVE'` | Integration test: suspended target rejected `422` |
| **4** | Two ownership transfers occur concurrently | Dual primary owners or race corruption | Exactly 1 succeeds (`200`), 1 fails (`403 PRIMARY_OWNER_REQUIRED`) | `0008` `fn_tenant_transfer_primary_owner` locks `tenants FOR UPDATE` first | Integration test: `Promise.all` two transfers -> 1 `200`, 1 `403`, 1 owner in DB |
| **5** | Member is suspended while an authenticated session exists | Stale session continues accessing tenant | Next API request fails `403 TENANT_MEMBERSHIP_DENIED` | `fn_tenant_evict_member_sessions` + `evictSessionCache` + `JwtAuthGuard` / `TenantMembershipGuard` live PG check | Integration test: active cookie/bearer fails `403` immediately after suspend |
| **6** | Revoked member reuses an existing access token | Unauthorized access after revocation | Rejected `403` / `401` even if Redis is offline | `JwtAuthGuard` (`fn_auth_validate_session`) + `TenantMembershipGuard` check live PG `membership.status` | Integration test: revoke -> reuse token (including Redis outage) -> `403` |
| **7** | Member is active in Tenant B but suspended in Tenant A | Cross-tenant collateral session lockout | Tenant A fails `403`; Tenant B remains `200 OK` | `fn_tenant_evict_member_sessions` scopes `active_tenant_id = p_tenant_id`; Redis uses `evictSessionCache` (NOT `tombstoneSessions`) | Integration test: suspend in Alpha, verify Beta session still `200` |
| **8** | Ownership transfer commits but email delivery fails | Rollback or inconsistent owner state | Ownership transfer stays committed; outbox handles retry | DB tx commits before any post-commit notification dispatch | Unit/Integration test: post-commit dispatch failure does not roll back transfer |
| **9** | Member leaves with pending invitations or assigned responsibilities | FK errors or orphaned invitations | Leave succeeds (`REVOKED`); issued invitations keep attribution (`invited_by_*`) | Soft status transition (`REVOKED`), no hard `DELETE` on `tenant_memberships` | Integration test: member issues invite then leaves -> invite still valid |
| **10** | Cross-tenant membership modification is attempted | Tenant A admin suspends Tenant B member | Rejected `404 MEMBERSHIP_NOT_FOUND` | `withVerifiedMemberTransaction` (`app.current_tenant_id`) + `FORCE RLS` + `WHERE tm.tenant_id = p_tenant_id` | Integration test: Alpha admin targets Beta membershipId -> `404` |
| **11** | Repeated suspension request is submitted | Duplicate audit or invalid state transition | Second `SUSPEND` fails `422 INVALID_MEMBERSHIP_STATUS_TRANSITION` | `0010` `fn_tenant_transition_member_status` checks `v_target.status <> 'ACTIVE'` | Integration test: `SUSPEND` twice -> `200` then `422` |
| **12** | Revoked membership attempts to accept an old invitation | Privilege resurrection or token replay | Old token fails `400 INVITATION_INVALID_OR_EXPIRED`; new `PENDING` invite clears old roles first | `0010` `fn_invitation_accept_existing_user` (`DELETE FROM user_role_assignments` before restoring `REVOKED`) | Integration test: old token `400`; new invite assigns only new `targetRoleId` |
| **13** | Administrator attempts to revoke their own primary-owner membership | Self-revocation of primary owner | Rejected `400 CANNOT_MODIFY_OWN_MEMBERSHIP_STATUS` / `422 PRIMARY_OWNER_TRANSFER_REQUIRED` | `0010` `fn_tenant_transition_member_status` + `leaveWorkspace` check | Integration test: owner targets self -> `400`/`422` |
| **14** | Concurrent role change occurs during ownership transfer | Target loses `tenant_admin` mid-transfer | Serialized on `tenants FOR UPDATE`; either transfer finishes first or rejects target lacking `tenant_admin` | `0008` `fn_tenant_transfer_primary_owner` + `0010` `fn_tenant_replace_member_roles` both lock `tenants FOR UPDATE` | Integration test: concurrent `Promise.all` transfer + role demotion preserves valid owner invariant |

---

## 2. Key Mitigation Rules
1. **Never use `tombstoneSessions`** on single-tenant `SUSPEND` / `REVOKE` / `LEAVE` — always use `evictSessionCache(sid)` so other tenant sessions remain intact.
2. **Always acquire `tenants FOR UPDATE`** before mutating primary ownership or self-leave so concurrent role changes and transfers serialize deterministically.
3. **Never hard-delete `tenant_memberships`** on `REVOKE` or `LEAVE` — retain historical attribution and audit trails.
