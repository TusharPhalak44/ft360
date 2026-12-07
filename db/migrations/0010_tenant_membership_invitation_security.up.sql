-- =============================================================================
-- Migration: 0010_tenant_membership_invitation_security (UP)
-- Owner Role: ft360_migrator (ft360_app NEVER owns tables or SECURITY DEFINER fns)
-- Purpose:
--   1. Invitation decline lifecycle (`DECLINED` status, recipient columns,
--      partial expiry lookup index) without weakening `token_hash` exclusion.
--   2. Role referential integrity hardening (`fk_ura_tenant_role`, `fk_ti_target_role`
--      switched from `ON DELETE CASCADE` to `ON DELETE NO ACTION DEFERRABLE
--      INITIALLY DEFERRED` + `BEFORE DELETE` `ROLE_IN_USE` protection).
--   3. System-role & custom-role privilege protection:
--        - Immutable system role metadata (`name`, `description`, `data_access_scope`,
--          `slug`, `is_system_role`) and system-role permissions (`role_permissions`)
--        - Custom admin role detection covering both `tenant_admin` slug and
--          critical `tenant:admins:manage` permission across triggers
--        - Grant-subset escalation prevention on `role_permissions` &
--          `user_role_assignments`
--        - Primary owner `BEFORE DELETE` protection on `tenant_memberships`
--   4. Hardened `SECURITY DEFINER` routines (`SET search_path = pg_catalog, public, pg_temp`):
--        - `fn_mask_email`
--        - `fn_role_is_protected_admin`, `fn_actor_has_permission`
--        - `fn_tenant_list_workspace_members`, `fn_tenant_get_workspace_member_detail`
--        - `fn_tenant_transition_member_status`, `fn_tenant_replace_member_roles`
--        - `fn_tenant_issue_or_resend_invitation`, `fn_tenant_revoke_invitation`
--        - `fn_invitation_preview_by_token`, `fn_invitation_list_for_authenticated_user`
--        - `fn_invitation_accept_existing_user`, `fn_invitation_accept_new_user`
--        - `fn_invitation_decline`, `fn_tenant_expire_stale_invitations`
--   5. Session lifecycle hardening:
--        - Update `fn_auth_validate_session` to LEFT JOIN `public.tenants` and
--          `public.tenant_memberships`, returning `active_tenant_status` and
--          `active_membership_status` directly from PostgreSQL.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. INVITATION DECLINE LIFECYCLE & EXPIRY INDEXING
-- -----------------------------------------------------------------------------
ALTER TABLE public.tenant_invitations
  ADD COLUMN declined_at TIMESTAMPTZ NULL,
  ADD COLUMN declined_by_user_id UUID NULL,
  ADD COLUMN declined_reason VARCHAR(500) NULL;

ALTER TABLE public.tenant_invitations
  DROP CONSTRAINT chk_ti_status,
  DROP CONSTRAINT chk_ti_pending_recipient_unbound;

ALTER TABLE public.tenant_invitations
  ADD CONSTRAINT fk_ti_declined_by_user
    FOREIGN KEY (declined_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL,
  ADD CONSTRAINT chk_ti_status CHECK (
    status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED', 'DECLINED')
  ),
  -- Pending invitations must leave accepted/declined/revoked recipient bindings unbound
  ADD CONSTRAINT chk_ti_pending_recipient_unbound CHECK (
    status <> 'PENDING'
    OR (
      accepted_by_user_id IS NULL
      AND accepted_membership_id IS NULL
      AND accepted_at IS NULL
      AND declined_at IS NULL
      AND declined_by_user_id IS NULL
      AND revoked_at IS NULL
    )
  ),
  -- Declined invitations require authenticated recipient identity + timestamp and zero acceptance binding
  ADD CONSTRAINT chk_ti_declined_integrity CHECK (
    status <> 'DECLINED'
    OR (
      declined_at IS NOT NULL
      AND declined_by_user_id IS NOT NULL
      AND accepted_by_user_id IS NULL
      AND accepted_membership_id IS NULL
      AND accepted_at IS NULL
    )
  ),
  ADD CONSTRAINT chk_ti_declined_initiator_distinct CHECK (
    declined_by_user_id IS NULL
    OR invited_by_user_id IS NULL
    OR declined_by_user_id <> invited_by_user_id
  ),
  ADD CONSTRAINT chk_ti_declined_reason_nonempty CHECK (
    declined_reason IS NULL OR btrim(declined_reason) <> ''
  );

CREATE INDEX idx_ti_pending_expires
  ON public.tenant_invitations (expires_at ASC)
  WHERE status = 'PENDING';

-- Extend column-level SELECT to include decline metadata while continuing to omit `token_hash`
GRANT SELECT (
  declined_at,
  declined_by_user_id,
  declined_reason
) ON public.tenant_invitations TO ft360_app;

-- -----------------------------------------------------------------------------
-- 2. ROLE REFERENTIAL INTEGRITY (PREVENT SILENT ON DELETE CASCADE LOSS)
-- -----------------------------------------------------------------------------
-- Note: Using `ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED` preserves
-- historical assignments/invitations against direct role deletion while still
-- allowing parent `public.tenants` test/platform deletions to cascade cleanly
-- within one statement/transaction, backed by an immediate `ROLE_IN_USE` trigger.
ALTER TABLE public.user_role_assignments
  DROP CONSTRAINT fk_ura_tenant_role;

ALTER TABLE public.user_role_assignments
  ADD CONSTRAINT fk_ura_tenant_role
    FOREIGN KEY (tenant_id, role_id)
    REFERENCES public.roles(tenant_id, id)
    ON DELETE NO ACTION
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.tenant_invitations
  DROP CONSTRAINT fk_ti_target_role;

ALTER TABLE public.tenant_invitations
  ADD CONSTRAINT fk_ti_target_role
    FOREIGN KEY (tenant_id, target_role_id)
    REFERENCES public.roles(tenant_id, id)
    ON DELETE NO ACTION
    DEFERRABLE INITIALLY DEFERRED;

CREATE OR REPLACE FUNCTION public.trigger_prevent_role_delete_in_use()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- Allow parent `public.tenants` FK cascade deletions when triggered internally (`pg_trigger_depth() > 1`) and parent tenant no longer exists
  IF pg_trigger_depth() > 1 AND NOT EXISTS (
    SELECT 1
      FROM public.tenants t
     WHERE t.id = OLD.tenant_id
  ) THEN
    RETURN OLD;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.user_role_assignments ura
     WHERE ura.tenant_id = OLD.tenant_id
       AND ura.role_id = OLD.id
  ) OR EXISTS (
    SELECT 1
      FROM public.tenant_invitations ti
     WHERE ti.tenant_id = OLD.tenant_id
       AND ti.target_role_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'ROLE_IN_USE: role (%) cannot be deleted while referenced by memberships or invitations', OLD.id
      USING ERRCODE = '23503';
  END IF;

  RETURN OLD;
END;
$$;

ALTER FUNCTION public.trigger_prevent_role_delete_in_use() OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.trigger_prevent_role_delete_in_use() FROM PUBLIC;

-- Alphabetically ordered after `trg_roles_protect_system_roles` so system-role immutability (`42501`) takes precedence over `ROLE_IN_USE` (`23503`)
CREATE TRIGGER trg_roles_z_prevent_delete_in_use
  BEFORE DELETE ON public.roles
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_prevent_role_delete_in_use();

-- -----------------------------------------------------------------------------
-- 3. INTERNAL AUTHORIZATION & ADMIN GOVERNANCE HELPERS
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_mask_email(p_email TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_trimmed TEXT := lower(btrim(COALESCE(p_email, '')));
  v_at INTEGER;
  v_local TEXT;
  v_domain TEXT;
BEGIN
  v_at := position('@' IN v_trimmed);
  IF v_at <= 1 THEN
    RETURN '***';
  END IF;
  v_local := substring(v_trimmed FROM 1 FOR v_at - 1);
  v_domain := substring(v_trimmed FROM v_at + 1);
  RETURN substr(v_local, 1, 1) || '***@' || v_domain;
END;
$$;

ALTER FUNCTION public.fn_mask_email(TEXT) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_mask_email(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_mask_email(TEXT) TO ft360_app;

CREATE OR REPLACE FUNCTION public.fn_role_is_protected_admin(
  p_tenant_id UUID,
  p_role_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.roles r
     WHERE r.tenant_id = p_tenant_id
       AND r.id = p_role_id
       AND (
         r.slug = 'tenant_admin'::citext
         OR EXISTS (
           SELECT 1
             FROM public.role_permissions rp
             INNER JOIN public.permissions p ON p.id = rp.permission_id
            WHERE rp.tenant_id = r.tenant_id
              AND rp.role_id = r.id
              AND p.code = 'tenant:admins:manage'
         )
       )
  );
$$;

ALTER FUNCTION public.fn_role_is_protected_admin(UUID, UUID) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_role_is_protected_admin(UUID, UUID) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.fn_actor_has_permission(
  p_tenant_id UUID,
  p_user_id UUID,
  p_permission_code VARCHAR
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.tenant_memberships tm
      INNER JOIN public.user_role_assignments ura
        ON ura.tenant_id = tm.tenant_id AND ura.membership_id = tm.id
      INNER JOIN public.role_permissions rp
        ON rp.tenant_id = ura.tenant_id AND rp.role_id = ura.role_id
      INNER JOIN public.permissions p
        ON p.id = rp.permission_id
     WHERE tm.tenant_id = p_tenant_id
       AND tm.user_id = p_user_id
       AND tm.status = 'ACTIVE'
       AND p.code = p_permission_code
  );
$$;

ALTER FUNCTION public.fn_actor_has_permission(UUID, UUID, VARCHAR) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_actor_has_permission(UUID, UUID, VARCHAR) FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 4. SYSTEM ROLE, CUSTOM ROLE PERMISSION, ASSIGNMENT & PRIMARY OWNER TRIGGERS
-- -----------------------------------------------------------------------------

-- 4A. Harden `trigger_protect_system_roles` against metadata mutation & post-bootstrap spoofing
CREATE OR REPLACE FUNCTION public.trigger_protect_system_roles()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user <> 'ft360_migrator'
       AND NOT public.app_is_super_admin()
       AND NEW.is_system_role = TRUE
       AND EXISTS (
         SELECT 1
           FROM public.user_role_assignments ura
          WHERE ura.tenant_id = NEW.tenant_id
       ) THEN
      RAISE EXCEPTION 'SYSTEM_ROLE_CREATION_FORBIDDEN: application transactions cannot create system roles in provisioned tenants'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system_role = TRUE
       AND current_user <> 'ft360_migrator'
       AND NOT public.app_is_super_admin() THEN
      RAISE EXCEPTION 'SYSTEM_ROLE_IMMUTABLE: protected system roles cannot be deleted by application transactions'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Role tenant_id and created_at are immutable'
      USING ERRCODE = '42501';
  END IF;

  IF current_user <> 'ft360_migrator' AND NOT public.app_is_super_admin() THEN
    IF NEW.is_system_role IS DISTINCT FROM OLD.is_system_role
       OR (
         OLD.is_system_role = TRUE
         AND (
           NEW.slug IS DISTINCT FROM OLD.slug
           OR NEW.name IS DISTINCT FROM OLD.name
           OR NEW.description IS DISTINCT FROM OLD.description
           OR NEW.data_access_scope IS DISTINCT FROM OLD.data_access_scope
         )
       ) THEN
      RAISE EXCEPTION 'SYSTEM_ROLE_IMMUTABLE: protected system role definitions cannot be modified by application transactions'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.trigger_protect_system_roles() OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.trigger_protect_system_roles() FROM PUBLIC;

DROP TRIGGER trg_roles_protect_system_roles ON public.roles;
CREATE TRIGGER trg_roles_protect_system_roles
  BEFORE INSERT OR UPDATE OR DELETE ON public.roles
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_protect_system_roles();

-- 4B. Protect `public.role_permissions`:
--   1. System role permissions are strictly immutable to application transactions.
--   2. Post-bootstrap custom role modifications require `rbac:roles:manage`, obey grant-subset
--      (caller cannot grant permissions they do not personally hold), and cannot add
--      `tenant:admins:manage` to a custom role assigned to external memberships or invites.
--   3. Deleting/updating `tenant:admins:manage` on a custom role cannot leave <1 active INTERNAL admin.
CREATE OR REPLACE FUNCTION public.trigger_protect_role_permissions()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_tenant_id UUID;
  v_role_id UUID;
  v_is_system BOOLEAN;
  v_current_uid UUID := public.app_current_user_id();
  v_current_tid UUID := public.app_current_tenant_id();
  v_perm_code VARCHAR(80);
  v_has_assignments BOOLEAN;
BEGIN
  IF current_user = 'ft360_migrator' OR public.app_is_super_admin() THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  -- Allow internal FK cascades triggered when a role or tenant is deleted cleanly (`pg_trigger_depth() > 1`)
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;

  v_tenant_id := COALESCE(NEW.tenant_id, OLD.tenant_id);
  v_role_id := COALESCE(NEW.role_id, OLD.role_id);

  SELECT r.is_system_role
    INTO v_is_system
    FROM public.roles r
   WHERE r.tenant_id = v_tenant_id
     AND r.id = v_role_id;

  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.user_role_assignments ura
     WHERE ura.tenant_id = v_tenant_id
  )
  INTO v_has_assignments;

  -- System role permissions: UPDATE and DELETE are always forbidden; INSERT is forbidden once tenant has role assignments
  IF v_is_system = TRUE THEN
    IF TG_OP IN ('UPDATE', 'DELETE') OR v_has_assignments THEN
      RAISE EXCEPTION 'SYSTEM_ROLE_PERMISSIONS_IMMUTABLE: permissions on system roles cannot be modified by application transactions'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Custom role permission governance once tenant has role assignments
  IF v_has_assignments THEN
    IF v_current_uid IS NULL OR v_current_tid IS NULL OR v_current_tid <> v_tenant_id THEN
      RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: verified tenant actor required to modify role permissions'
        USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.tenant_memberships tm
        INNER JOIN public.user_role_assignments ura
          ON ura.tenant_id = tm.tenant_id AND ura.membership_id = tm.id
        INNER JOIN public.role_permissions rp
          ON rp.tenant_id = ura.tenant_id AND rp.role_id = ura.role_id
        INNER JOIN public.permissions p
          ON p.id = rp.permission_id
       WHERE tm.tenant_id = v_tenant_id
         AND tm.user_id = v_current_uid
         AND tm.status = 'ACTIVE'
         AND p.code = 'rbac:roles:manage'
    ) THEN
      RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: rbac:roles:manage is required to modify custom role permissions'
        USING ERRCODE = '42501';
    END IF;

    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      SELECT p.code
        INTO v_perm_code
        FROM public.permissions p
       WHERE p.id = OLD.permission_id;

      IF v_perm_code = 'tenant:admins:manage'
         AND NOT EXISTS (
           SELECT 1
             FROM public.tenant_memberships tm
             INNER JOIN public.user_role_assignments ura
               ON ura.tenant_id = tm.tenant_id AND ura.membership_id = tm.id
             INNER JOIN public.role_permissions rp
               ON rp.tenant_id = ura.tenant_id AND rp.role_id = ura.role_id
             INNER JOIN public.permissions p2
               ON p2.id = rp.permission_id
            WHERE tm.tenant_id = v_tenant_id
              AND tm.user_id = v_current_uid
              AND tm.status = 'ACTIVE'
              AND p2.code = 'tenant:admins:manage'
         ) THEN
        RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:admins:manage is required to alter administrative permissions'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      SELECT p.code
        INTO v_perm_code
        FROM public.permissions p
       WHERE p.id = NEW.permission_id;

      IF NOT FOUND THEN
        RETURN NEW;
      END IF;

      -- Grant-subset invariant: actor cannot grant any permission they do not hold
      IF NOT EXISTS (
        SELECT 1
          FROM public.tenant_memberships tm
          INNER JOIN public.user_role_assignments ura
            ON ura.tenant_id = tm.tenant_id AND ura.membership_id = tm.id
          INNER JOIN public.role_permissions rp
            ON rp.tenant_id = ura.tenant_id AND rp.role_id = ura.role_id
          INNER JOIN public.permissions p2
            ON p2.id = rp.permission_id
         WHERE tm.tenant_id = v_tenant_id
           AND tm.user_id = v_current_uid
           AND tm.status = 'ACTIVE'
           AND p2.code = v_perm_code
      ) THEN
        RAISE EXCEPTION 'GRANT_SUBSET_VIOLATION: caller cannot grant permission (%) they do not hold', v_perm_code
          USING ERRCODE = '42501';
      END IF;

      -- Adding `tenant:admins:manage` to a custom role requires `tenant:admins:manage` and INTERNAL-only assignees
      IF v_perm_code = 'tenant:admins:manage' THEN
        IF EXISTS (
          SELECT 1
            FROM public.user_role_assignments ura
            INNER JOIN public.tenant_memberships tm
              ON tm.tenant_id = ura.tenant_id AND tm.id = ura.membership_id
           WHERE ura.tenant_id = v_tenant_id
             AND ura.role_id = v_role_id
             AND tm.membership_type <> 'INTERNAL'
        ) OR EXISTS (
          SELECT 1
            FROM public.tenant_invitations ti
           WHERE ti.tenant_id = v_tenant_id
             AND ti.target_role_id = v_role_id
             AND ti.status = 'PENDING'
             AND ti.membership_type <> 'INTERNAL'
        ) THEN
          RAISE EXCEPTION 'INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN: cannot grant tenant:admins:manage to a role used by non-INTERNAL memberships or invitations'
            USING ERRCODE = '42501';
        END IF;
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.trigger_protect_role_permissions() OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.trigger_protect_role_permissions() FROM PUBLIC;

CREATE TRIGGER trg_role_permissions_protect_system_and_custom
  BEFORE INSERT OR UPDATE OR DELETE ON public.role_permissions
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_protect_role_permissions();

-- 4C. Update `trigger_enforce_admin_membership_type` to cover `tenant:admins:manage` custom roles too
CREATE OR REPLACE FUNCTION public.trigger_enforce_admin_membership_type()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_is_admin_role BOOLEAN;
  v_member_type VARCHAR(24);
BEGIN
  IF TG_TABLE_NAME = 'user_role_assignments' THEN
    v_is_admin_role := public.fn_role_is_protected_admin(NEW.tenant_id, NEW.role_id);

    IF v_is_admin_role THEN
      SELECT tm.membership_type
        INTO v_member_type
        FROM public.tenant_memberships tm
       WHERE tm.tenant_id = NEW.tenant_id
         AND tm.id = NEW.membership_id;

      IF NOT FOUND THEN
        RETURN NEW;
      END IF;

      IF v_member_type <> 'INTERNAL' THEN
        RAISE EXCEPTION 'INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN: external (%) memberships cannot hold administrative roles', v_member_type
          USING ERRCODE = '42501';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'tenant_memberships' THEN
    IF NEW.membership_type <> 'INTERNAL' THEN
      IF EXISTS (
        SELECT 1
          FROM public.user_role_assignments ura
         WHERE ura.tenant_id = NEW.tenant_id
           AND ura.membership_id = NEW.id
           AND public.fn_role_is_protected_admin(ura.tenant_id, ura.role_id)
      ) THEN
        RAISE EXCEPTION 'INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN: cannot change an administrative role holder to %', NEW.membership_type
          USING ERRCODE = '42501';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

-- 4D. Guard `user_role_assignments` against privilege escalation via direct SQL
CREATE OR REPLACE FUNCTION public.trigger_guard_role_assignment_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_current_uid UUID := public.app_current_user_id();
  v_current_tid UUID := public.app_current_tenant_id();
  v_has_assignments BOOLEAN;
  v_is_admin_role BOOLEAN;
BEGIN
  IF current_user = 'ft360_migrator' OR public.app_is_super_admin() THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.user_role_assignments ura
     WHERE ura.tenant_id = NEW.tenant_id
  )
  INTO v_has_assignments;

  -- Legacy synthetic test fixtures bootstrap their initial owner assignment before any assignment exists
  IF NOT v_has_assignments THEN
    RETURN NEW;
  END IF;

  IF v_current_uid IS NULL OR v_current_tid IS NULL OR v_current_tid <> NEW.tenant_id THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: verified tenant actor required for role assignment'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.tenant_memberships tm
      INNER JOIN public.user_role_assignments ura
        ON ura.tenant_id = tm.tenant_id AND ura.membership_id = tm.id
      INNER JOIN public.role_permissions rp
        ON rp.tenant_id = ura.tenant_id AND rp.role_id = ura.role_id
      INNER JOIN public.permissions p
        ON p.id = rp.permission_id
     WHERE tm.tenant_id = NEW.tenant_id
       AND tm.user_id = v_current_uid
       AND tm.status = 'ACTIVE'
       AND p.code IN ('tenant:roles:assign', 'tenant:admins:manage')
  ) THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:roles:assign permission required'
      USING ERRCODE = '42501';
  END IF;

  v_is_admin_role := EXISTS (
    SELECT 1
      FROM public.roles r
     WHERE r.tenant_id = NEW.tenant_id
       AND r.id = NEW.role_id
       AND (
         r.slug = 'tenant_admin'::citext
         OR EXISTS (
           SELECT 1
             FROM public.role_permissions rp
             INNER JOIN public.permissions p ON p.id = rp.permission_id
            WHERE rp.tenant_id = r.tenant_id
              AND rp.role_id = r.id
              AND p.code = 'tenant:admins:manage'
         )
       )
  );
  IF v_is_admin_role AND NOT EXISTS (
    SELECT 1
      FROM public.tenant_memberships tm
      INNER JOIN public.user_role_assignments ura
        ON ura.tenant_id = tm.tenant_id AND ura.membership_id = tm.id
      INNER JOIN public.role_permissions rp
        ON rp.tenant_id = ura.tenant_id AND rp.role_id = ura.role_id
      INNER JOIN public.permissions p
        ON p.id = rp.permission_id
     WHERE tm.tenant_id = NEW.tenant_id
       AND tm.user_id = v_current_uid
       AND tm.status = 'ACTIVE'
       AND p.code = 'tenant:admins:manage'
  ) THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:admins:manage required to assign administrative roles'
      USING ERRCODE = '42501';
  END IF;

  -- Grant-subset invariant: caller cannot assign a role containing permissions they do not hold
  IF EXISTS (
    SELECT 1
      FROM public.role_permissions rp
      INNER JOIN public.permissions p ON p.id = rp.permission_id
     WHERE rp.tenant_id = NEW.tenant_id
       AND rp.role_id = NEW.role_id
       AND NOT EXISTS (
         SELECT 1
           FROM public.tenant_memberships tm2
           INNER JOIN public.user_role_assignments ura2
             ON ura2.tenant_id = tm2.tenant_id AND ura2.membership_id = tm2.id
           INNER JOIN public.role_permissions rp2
             ON rp2.tenant_id = ura2.tenant_id AND rp2.role_id = ura2.role_id
          WHERE tm2.tenant_id = NEW.tenant_id
            AND tm2.user_id = v_current_uid
            AND tm2.status = 'ACTIVE'
            AND rp2.permission_id = p.id
       )
  ) THEN
    RAISE EXCEPTION 'GRANT_SUBSET_VIOLATION: caller cannot assign a role granting permissions they do not possess'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.trigger_guard_role_assignment_escalation() OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.trigger_guard_role_assignment_escalation() FROM PUBLIC;

CREATE TRIGGER trg_ura_guard_role_assignment_escalation
  BEFORE INSERT OR UPDATE ON public.user_role_assignments
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_guard_role_assignment_escalation();

-- 4E. Update `trigger_prevent_last_tenant_admin_removal` to count effective admin holders
-- (slug = 'tenant_admin' OR custom role holding 'tenant:admins:manage'), plus handle
-- custom role `role_permissions` removals of `tenant:admins:manage`.
CREATE OR REPLACE FUNCTION public.trigger_prevent_last_tenant_admin_removal()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_tenant_id UUID := OLD.tenant_id;
  v_locked_tid UUID;
  v_tenant_status VARCHAR(24);
  v_affects_admin BOOLEAN := FALSE;
  v_remaining_admins BIGINT;
  v_removed_perm_code VARCHAR(80);
BEGIN
  IF TG_TABLE_NAME = 'user_role_assignments' THEN
    IF TG_OP = 'UPDATE'
       AND NEW.tenant_id = OLD.tenant_id
       AND NEW.membership_id = OLD.membership_id
       AND NEW.role_id = OLD.role_id THEN
      RETURN NEW;
    END IF;

    v_affects_admin := public.fn_role_is_protected_admin(OLD.tenant_id, OLD.role_id);

  ELSIF TG_TABLE_NAME = 'role_permissions' THEN
    IF pg_trigger_depth() > 1 THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE'
       AND NEW.tenant_id = OLD.tenant_id
       AND NEW.role_id = OLD.role_id
       AND NEW.permission_id = OLD.permission_id THEN
      RETURN NEW;
    END IF;

    SELECT p.code
      INTO v_removed_perm_code
      FROM public.permissions p
     WHERE p.id = OLD.permission_id;

    v_affects_admin := (v_removed_perm_code = 'tenant:admins:manage');

  ELSIF TG_TABLE_NAME = 'tenant_memberships' THEN
    IF OLD.status <> 'ACTIVE' OR OLD.membership_type <> 'INTERNAL' THEN
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' AND NEW.status = 'ACTIVE' AND NEW.membership_type = 'INTERNAL' THEN
      RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' THEN
      v_affects_admin := EXISTS (
        SELECT 1
          FROM public.roles r
         WHERE r.tenant_id = OLD.tenant_id
           AND public.fn_role_is_protected_admin(r.tenant_id, r.id)
      );
    ELSE
      v_affects_admin := EXISTS (
        SELECT 1
          FROM public.user_role_assignments ura
         WHERE ura.tenant_id = OLD.tenant_id
           AND ura.membership_id = OLD.id
           AND public.fn_role_is_protected_admin(ura.tenant_id, ura.role_id)
      );
    END IF;
  END IF;

  IF NOT v_affects_admin THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  -- Lock parent tenant row to serialize concurrent READ COMMITTED admin mutations
  SELECT t.id, t.status
    INTO v_locked_tid, v_tenant_status
    FROM public.tenants t
   WHERE t.id = v_tenant_id
   FOR UPDATE;

  IF NOT FOUND OR v_tenant_status NOT IN ('TRIAL', 'ACTIVE') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  SELECT COUNT(DISTINCT tm.id)
    INTO v_remaining_admins
    FROM public.user_role_assignments ura
    INNER JOIN public.tenant_memberships tm
      ON tm.tenant_id = ura.tenant_id AND tm.id = ura.membership_id
   WHERE ura.tenant_id = v_tenant_id
     AND tm.status = 'ACTIVE'
     AND tm.membership_type = 'INTERNAL'
     AND public.fn_role_is_protected_admin(ura.tenant_id, ura.role_id);

  IF v_remaining_admins < 1 THEN
    RAISE EXCEPTION 'LAST_TENANT_ADMIN_PROTECTED: operational tenant (%) must retain at least one active INTERNAL effective administrator', v_tenant_id
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.trigger_prevent_last_tenant_admin_removal() OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.trigger_prevent_last_tenant_admin_removal() FROM PUBLIC;

CREATE TRIGGER trg_role_permissions_prevent_last_admin_removal
  AFTER UPDATE OR DELETE ON public.role_permissions
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_prevent_last_tenant_admin_removal();

-- 4F. Block direct DELETE of `is_primary_owner = TRUE` by application transactions
CREATE OR REPLACE FUNCTION public.trigger_protect_membership_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user <> 'ft360_migrator'
       AND NOT public.app_is_super_admin()
       AND pg_trigger_depth() <= 1
       AND OLD.is_primary_owner = TRUE THEN
      RAISE EXCEPTION 'PRIMARY_OWNER_TRANSFER_REQUIRED: Primary Owner membership cannot be deleted directly'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF current_user <> 'ft360_migrator'
       AND NOT public.app_is_super_admin()
       AND NEW.is_primary_owner = TRUE THEN
      RAISE EXCEPTION 'Primary owner assignment requires verified provisioning or ownership-transfer routine'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Membership tenant_id, user_id, and created_at are immutable'
      USING ERRCODE = '42501';
  END IF;

  IF current_user <> 'ft360_migrator'
     AND NOT public.app_is_super_admin()
     AND NEW.is_primary_owner IS DISTINCT FROM OLD.is_primary_owner THEN
    RAISE EXCEPTION 'Primary owner transfer requires verified ownership-transfer routine'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.trigger_protect_membership_immutability() OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.trigger_protect_membership_immutability() FROM PUBLIC;

DROP TRIGGER trg_tenant_memberships_immutability ON public.tenant_memberships;
CREATE TRIGGER trg_tenant_memberships_immutability
  BEFORE INSERT OR UPDATE OR DELETE ON public.tenant_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_protect_membership_immutability();

-- -----------------------------------------------------------------------------
-- 5. WORKSPACE MEMBERSHIP DIRECTORY & LIFECYCLE ROUTINES (SECURITY DEFINER)
-- -----------------------------------------------------------------------------

-- 5A. Paginated Workspace Member Directory (`allow_member_directory_view` + status isolation)
CREATE OR REPLACE FUNCTION public.fn_tenant_list_workspace_members(
  p_tenant_id UUID,
  p_status VARCHAR(24) DEFAULT NULL,
  p_role_id UUID DEFAULT NULL,
  p_membership_type VARCHAR(24) DEFAULT NULL,
  p_search TEXT DEFAULT NULL,
  p_cursor_created_at TIMESTAMPTZ DEFAULT NULL,
  p_cursor_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 25
)
RETURNS TABLE (
  membership_id UUID,
  tenant_id UUID,
  user_id UUID,
  email TEXT,
  full_name VARCHAR(160),
  membership_type VARCHAR(24),
  status VARCHAR(24),
  job_title VARCHAR(120),
  employee_code VARCHAR(64),
  is_primary_owner BOOLEAN,
  joined_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  status_reason VARCHAR(500),
  roles_json JSONB,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_member RECORD;
  v_has_manage BOOLEAN;
  v_allow_dir BOOLEAN;
  v_safe_limit INTEGER := GREATEST(1, LEAST(100, COALESCE(p_limit, 25)));
  v_norm_status VARCHAR(24) := NULLIF(upper(btrim(COALESCE(p_status, ''))), '');
  v_norm_type VARCHAR(24) := NULLIF(upper(btrim(COALESCE(p_membership_type, ''))), '');
  v_escaped_search TEXT;
BEGIN
  IF v_is_super OR v_current_tid IS NULL OR v_current_tid <> p_tenant_id OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: fn_tenant_list_workspace_members requires active tenant member context'
      USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_member
    FROM public.fn_verify_tenant_membership(v_current_uid, p_tenant_id);

  IF NOT FOUND
     OR v_member.user_status <> 'ACTIVE'
     OR v_member.membership_status <> 'ACTIVE'
     OR v_member.tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_MEMBERSHIP_DENIED: active verified membership in operational tenant is required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:members:read') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:members:read permission required'
      USING ERRCODE = '42501';
  END IF;

  v_has_manage := public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:members:manage');

  IF NOT v_has_manage THEN
    SELECT ts.allow_member_directory_view
      INTO v_allow_dir
      FROM public.tenant_settings ts
     WHERE ts.tenant_id = p_tenant_id;

    IF COALESCE(v_allow_dir, FALSE) = FALSE THEN
      RAISE EXCEPTION 'MEMBER_DIRECTORY_RESTRICTED: workspace member directory visibility is restricted to administrators'
        USING ERRCODE = '42501';
    END IF;

    -- Ordinary members can NEVER enumerate INVITED, SUSPENDED, or REVOKED memberships
    IF v_norm_status IS NOT NULL AND v_norm_status <> 'ACTIVE' THEN
      RETURN;
    END IF;
    v_norm_status := 'ACTIVE';
  END IF;

  IF NULLIF(btrim(COALESCE(p_search, '')), '') IS NOT NULL THEN
    v_escaped_search := '%' || replace(replace(replace(lower(btrim(p_search)), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  END IF;

  RETURN QUERY
  SELECT
    tm.id AS membership_id,
    tm.tenant_id,
    tm.user_id,
    u.email::text,
    u.full_name,
    tm.membership_type,
    tm.status,
    tm.job_title,
    CASE WHEN v_has_manage THEN tm.employee_code ELSE NULL::varchar(64) END AS employee_code,
    tm.is_primary_owner,
    tm.joined_at,
    CASE WHEN v_has_manage THEN tm.suspended_at ELSE NULL::timestamptz END AS suspended_at,
    CASE WHEN v_has_manage THEN tm.revoked_at ELSE NULL::timestamptz END AS revoked_at,
    CASE WHEN v_has_manage THEN tm.status_reason ELSE NULL::varchar(500) END AS status_reason,
    COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', r.id,
          'slug', r.slug::text,
          'name', r.name,
          'isSystemRole', r.is_system_role
        )
        ORDER BY r.slug ASC
      )
      FROM public.user_role_assignments ura
      INNER JOIN public.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
      WHERE ura.tenant_id = tm.tenant_id
        AND ura.membership_id = tm.id
    ), '[]'::jsonb) AS roles_json,
    tm.created_at,
    tm.updated_at
  FROM public.tenant_memberships tm
  INNER JOIN public.users u ON u.id = tm.user_id
  WHERE tm.tenant_id = p_tenant_id
    AND (v_norm_status IS NULL OR tm.status = v_norm_status)
    AND (v_norm_type IS NULL OR tm.membership_type = v_norm_type)
    AND (
      p_role_id IS NULL
      OR EXISTS (
        SELECT 1
          FROM public.user_role_assignments ura_f
         WHERE ura_f.tenant_id = tm.tenant_id
           AND ura_f.membership_id = tm.id
           AND ura_f.role_id = p_role_id
      )
    )
    AND (
      v_escaped_search IS NULL
      OR lower(u.full_name) LIKE v_escaped_search ESCAPE '\'
      OR lower(u.email::text) LIKE v_escaped_search ESCAPE '\'
      OR lower(COALESCE(tm.job_title, '')) LIKE v_escaped_search ESCAPE '\'
    )
    AND (
      p_cursor_created_at IS NULL
      OR p_cursor_id IS NULL
      OR (tm.created_at, tm.id) < (p_cursor_created_at, p_cursor_id)
    )
  ORDER BY tm.created_at DESC, tm.id DESC
  LIMIT v_safe_limit;
END;
$$;

ALTER FUNCTION public.fn_tenant_list_workspace_members(
  UUID, VARCHAR, UUID, VARCHAR, TEXT, TIMESTAMPTZ, UUID, INTEGER
) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_tenant_list_workspace_members(
  UUID, VARCHAR, UUID, VARCHAR, TEXT, TIMESTAMPTZ, UUID, INTEGER
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_list_workspace_members(
  UUID, VARCHAR, UUID, VARCHAR, TEXT, TIMESTAMPTZ, UUID, INTEGER
) TO ft360_app;

-- 5B. Single Workspace Member Detail Routine (`SECURITY DEFINER`)
CREATE OR REPLACE FUNCTION public.fn_tenant_get_workspace_member_detail(
  p_tenant_id UUID,
  p_membership_id UUID
)
RETURNS TABLE (
  membership_id UUID,
  tenant_id UUID,
  user_id UUID,
  email TEXT,
  full_name VARCHAR(160),
  phone_e164 VARCHAR(24),
  membership_type VARCHAR(24),
  status VARCHAR(24),
  job_title VARCHAR(120),
  employee_code VARCHAR(64),
  is_primary_owner BOOLEAN,
  invited_by_user_id UUID,
  joined_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  status_reason VARCHAR(500),
  roles_json JSONB,
  effective_permissions TEXT[],
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_member RECORD;
  v_has_manage BOOLEAN;
  v_allow_dir BOOLEAN;
BEGIN
  IF v_is_super OR v_current_tid IS NULL OR v_current_tid <> p_tenant_id OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: fn_tenant_get_workspace_member_detail requires active tenant member context'
      USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_member
    FROM public.fn_verify_tenant_membership(v_current_uid, p_tenant_id);

  IF NOT FOUND
     OR v_member.user_status <> 'ACTIVE'
     OR v_member.membership_status <> 'ACTIVE'
     OR v_member.tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_MEMBERSHIP_DENIED: active verified membership in operational tenant is required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:members:read') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:members:read permission required'
      USING ERRCODE = '42501';
  END IF;

  v_has_manage := public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:members:manage');

  IF NOT v_has_manage THEN
    SELECT ts.allow_member_directory_view
      INTO v_allow_dir
      FROM public.tenant_settings ts
     WHERE ts.tenant_id = p_tenant_id;

    IF COALESCE(v_allow_dir, FALSE) = FALSE THEN
      RAISE EXCEPTION 'MEMBER_DIRECTORY_RESTRICTED: workspace member directory visibility is restricted to administrators'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    tm.id AS membership_id,
    tm.tenant_id,
    tm.user_id,
    u.email::text,
    u.full_name,
    CASE WHEN v_has_manage THEN u.phone_e164 ELSE NULL::varchar(24) END AS phone_e164,
    tm.membership_type,
    tm.status,
    tm.job_title,
    CASE WHEN v_has_manage THEN tm.employee_code ELSE NULL::varchar(64) END AS employee_code,
    tm.is_primary_owner,
    CASE WHEN v_has_manage THEN tm.invited_by_user_id ELSE NULL::uuid END AS invited_by_user_id,
    tm.joined_at,
    CASE WHEN v_has_manage THEN tm.suspended_at ELSE NULL::timestamptz END AS suspended_at,
    CASE WHEN v_has_manage THEN tm.revoked_at ELSE NULL::timestamptz END AS revoked_at,
    CASE WHEN v_has_manage THEN tm.status_reason ELSE NULL::varchar(500) END AS status_reason,
    COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', r.id,
          'slug', r.slug::text,
          'name', r.name,
          'isSystemRole', r.is_system_role
        )
        ORDER BY r.slug ASC
      )
      FROM public.user_role_assignments ura
      INNER JOIN public.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
      WHERE ura.tenant_id = tm.tenant_id
        AND ura.membership_id = tm.id
    ), '[]'::jsonb) AS roles_json,
    CASE
      WHEN v_has_manage THEN COALESCE((
        SELECT array_agg(DISTINCT p.code::text ORDER BY p.code::text ASC)
          FROM public.user_role_assignments ura
          INNER JOIN public.role_permissions rp ON rp.tenant_id = ura.tenant_id AND rp.role_id = ura.role_id
          INNER JOIN public.permissions p ON p.id = rp.permission_id
         WHERE ura.tenant_id = tm.tenant_id
           AND ura.membership_id = tm.id
           AND tm.status = 'ACTIVE'
      ), ARRAY[]::TEXT[])
      ELSE ARRAY[]::TEXT[]
    END AS effective_permissions,
    tm.created_at,
    tm.updated_at
  FROM public.tenant_memberships tm
  INNER JOIN public.users u ON u.id = tm.user_id
  WHERE tm.tenant_id = p_tenant_id
    AND tm.id = p_membership_id
    AND (v_has_manage OR tm.status = 'ACTIVE');
END;
$$;

ALTER FUNCTION public.fn_tenant_get_workspace_member_detail(UUID, UUID) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_tenant_get_workspace_member_detail(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_get_workspace_member_detail(UUID, UUID) TO ft360_app;

-- 5C. Atomic Workspace Member Status Transition (SUSPEND / REACTIVATE / REVOKE)
CREATE OR REPLACE FUNCTION public.fn_tenant_transition_member_status(
  p_tenant_id UUID,
  p_target_membership_id UUID,
  p_action VARCHAR(24),
  p_reason VARCHAR(500),
  p_correlation_id UUID,
  p_ip_address INET DEFAULT NULL,
  p_user_agent VARCHAR(512) DEFAULT NULL
)
RETURNS TABLE (
  membership_id UUID,
  previous_status VARCHAR(24),
  current_status VARCHAR(24),
  evicted_session_ids UUID[],
  audit_log_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_caller RECORD;
  v_target public.tenant_memberships%ROWTYPE;
  v_target_user_status VARCHAR(24);
  v_action VARCHAR(24) := upper(btrim(COALESCE(p_action, '')));
  v_reason VARCHAR(500) := btrim(COALESCE(p_reason, ''));
  v_next_status VARCHAR(24);
  v_event_type VARCHAR(80);
  v_target_is_admin BOOLEAN;
  v_evicted UUID[] := ARRAY[]::UUID[];
  v_audit_id UUID;
BEGIN
  IF v_is_super OR v_current_tid IS NULL OR v_current_tid <> p_tenant_id OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: verified tenant member context required'
      USING ERRCODE = '42501';
  END IF;

  IF p_target_membership_id IS NULL OR p_correlation_id IS NULL THEN
    RAISE EXCEPTION 'p_target_membership_id and p_correlation_id are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_action NOT IN ('SUSPEND', 'REACTIVATE', 'REVOKE') THEN
    RAISE EXCEPTION 'INVALID_MEMBERSHIP_ACTION: action must be SUSPEND, REACTIVATE, or REVOKE'
      USING ERRCODE = '22023';
  END IF;

  IF length(v_reason) < 10 OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: membership status reason must be between 10 and 500 characters'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_caller
    FROM public.fn_verify_tenant_membership(v_current_uid, p_tenant_id);

  IF NOT FOUND
     OR v_caller.user_status <> 'ACTIVE'
     OR v_caller.membership_status <> 'ACTIVE'
     OR v_caller.tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_MEMBERSHIP_DENIED: active verified caller in operational tenant required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:members:manage') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:members:manage permission required'
      USING ERRCODE = '42501';
  END IF;

  -- Serialize tenant member status changes on parent tenant row before target row lock
  PERFORM public.fn_assert_tenant_operational(p_tenant_id);

  SELECT tm.*
    INTO v_target
    FROM public.tenant_memberships tm
   WHERE tm.tenant_id = p_tenant_id
     AND tm.id = p_target_membership_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEMBERSHIP_NOT_FOUND: target membership does not exist in active tenant'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_target.id = v_caller.membership_id THEN
    RAISE EXCEPTION 'CANNOT_MODIFY_OWN_MEMBERSHIP_STATUS: administrators cannot suspend, reactivate, or revoke their own membership'
      USING ERRCODE = '22023';
  END IF;

  IF v_target.is_primary_owner = TRUE AND v_action IN ('SUSPEND', 'REVOKE') THEN
    RAISE EXCEPTION 'PRIMARY_OWNER_TRANSFER_REQUIRED: Primary Owner must transfer ownership before suspension or revocation'
      USING ERRCODE = '23514';
  END IF;

  v_target_is_admin := EXISTS (
    SELECT 1
      FROM public.user_role_assignments ura
     WHERE ura.tenant_id = p_tenant_id
       AND ura.membership_id = v_target.id
       AND public.fn_role_is_protected_admin(ura.tenant_id, ura.role_id)
  );

  IF v_target_is_admin AND NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:admins:manage') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:admins:manage required to alter an administrator membership status'
      USING ERRCODE = '42501';
  END IF;

  IF v_target.status = 'INVITED' THEN
    RAISE EXCEPTION 'INVALID_MEMBERSHIP_STATUS_TRANSITION: INVITED memberships must complete invitation flow'
      USING ERRCODE = '23514';
  END IF;

  IF v_action = 'SUSPEND' THEN
    IF v_target.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'INVALID_MEMBERSHIP_STATUS_TRANSITION: only ACTIVE memberships can be suspended'
        USING ERRCODE = '23514';
    END IF;
    v_next_status := 'SUSPENDED';
    v_event_type := 'TENANT_MEMBER_SUSPENDED';
  ELSIF v_action = 'REVOKE' THEN
    IF v_target.status NOT IN ('ACTIVE', 'SUSPENDED') THEN
      RAISE EXCEPTION 'INVALID_MEMBERSHIP_STATUS_TRANSITION: membership is already REVOKED'
        USING ERRCODE = '23514';
    END IF;
    v_next_status := 'REVOKED';
    v_event_type := 'TENANT_MEMBER_REVOKED';
  ELSE -- REACTIVATE
    IF v_target.status NOT IN ('SUSPENDED', 'REVOKED') THEN
      RAISE EXCEPTION 'INVALID_MEMBERSHIP_STATUS_TRANSITION: only SUSPENDED or REVOKED memberships can be reactivated'
        USING ERRCODE = '23514';
    END IF;

    SELECT u.status
      INTO v_target_user_status
      FROM public.users u
     WHERE u.id = v_target.user_id;

    IF v_target_user_status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'USER_ACCOUNT_INACTIVE: global user account must be ACTIVE before membership reactivation'
        USING ERRCODE = '42501';
    END IF;

    v_next_status := 'ACTIVE';
    v_event_type := 'TENANT_MEMBER_REACTIVATED';
  END IF;

  UPDATE public.tenant_memberships tm
     SET status = v_next_status,
         suspended_at = CASE WHEN v_next_status = 'SUSPENDED' THEN NOW() ELSE NULL END,
         revoked_at = CASE WHEN v_next_status = 'REVOKED' THEN NOW() ELSE NULL END,
         status_reason = v_reason,
         joined_at = COALESCE(tm.joined_at, CASE WHEN v_next_status = 'ACTIVE' THEN NOW() ELSE NULL END)
   WHERE tm.tenant_id = p_tenant_id
     AND tm.id = v_target.id;

  IF v_next_status IN ('SUSPENDED', 'REVOKED') THEN
    SELECT public.fn_tenant_evict_member_sessions(p_tenant_id, v_target.id)
      INTO v_evicted;
  END IF;

  INSERT INTO public.tenant_audit_logs (
    tenant_id,
    event_type,
    resource_type,
    resource_id,
    outcome,
    actor_plane,
    actor_user_id,
    actor_membership_id,
    reason,
    before_state,
    after_state,
    metadata,
    correlation_id,
    ip_address,
    user_agent
  )
  VALUES (
    p_tenant_id,
    v_event_type,
    'MEMBERSHIP',
    v_target.id,
    'SUCCESS',
    'TENANT',
    v_current_uid,
    v_caller.membership_id,
    v_reason,
    jsonb_build_object('status', v_target.status),
    jsonb_build_object('status', v_next_status),
    jsonb_build_object(
      'targetUserId', v_target.user_id,
      'evictedSessionCount', COALESCE(array_length(v_evicted, 1), 0)
    ),
    p_correlation_id,
    p_ip_address,
    p_user_agent
  )
  RETURNING id INTO v_audit_id;

  RETURN QUERY
  SELECT
    v_target.id,
    v_target.status,
    v_next_status,
    COALESCE(v_evicted, ARRAY[]::UUID[]),
    v_audit_id;
END;
$$;

ALTER FUNCTION public.fn_tenant_transition_member_status(
  UUID, UUID, VARCHAR, VARCHAR, UUID, INET, VARCHAR
) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_tenant_transition_member_status(
  UUID, UUID, VARCHAR, VARCHAR, UUID, INET, VARCHAR
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_transition_member_status(
  UUID, UUID, VARCHAR, VARCHAR, UUID, INET, VARCHAR
) TO ft360_app;

-- 5D. Atomic Member Role Assignment Replacement (`SECURITY DEFINER`)
CREATE OR REPLACE FUNCTION public.fn_tenant_replace_member_roles(
  p_tenant_id UUID,
  p_target_membership_id UUID,
  p_role_ids UUID[],
  p_reason VARCHAR(500) DEFAULT NULL,
  p_correlation_id UUID DEFAULT NULL,
  p_ip_address INET DEFAULT NULL,
  p_user_agent VARCHAR(512) DEFAULT NULL
)
RETURNS TABLE (
  membership_id UUID,
  assigned_role_ids UUID[],
  audit_log_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_caller RECORD;
  v_target public.tenant_memberships%ROWTYPE;
  v_unique_roles UUID[];
  v_valid_role_count INTEGER;
  v_before_roles UUID[];
  v_touches_admin BOOLEAN := FALSE;
  v_rid UUID;
  v_audit_id UUID;
BEGIN
  IF v_is_super OR v_current_tid IS NULL OR v_current_tid <> p_tenant_id OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: verified tenant member context required'
      USING ERRCODE = '42501';
  END IF;

  IF p_correlation_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: correlation_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_target_membership_id IS NULL OR p_role_ids IS NULL OR COALESCE(array_length(p_role_ids, 1), 0) < 1 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: at least one role_id must be specified'
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT r_id), ARRAY[]::UUID[])
    INTO v_unique_roles
    FROM unnest(p_role_ids) AS r_id;

  SELECT *
    INTO v_caller
    FROM public.fn_verify_tenant_membership(v_current_uid, p_tenant_id);

  IF NOT FOUND
     OR v_caller.user_status <> 'ACTIVE'
     OR v_caller.membership_status <> 'ACTIVE'
     OR v_caller.tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_MEMBERSHIP_DENIED: active verified caller required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:roles:assign')
     AND NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:admins:manage') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:roles:assign permission required'
      USING ERRCODE = '42501';
  END IF;

  -- Lock tenant row + target membership
  SELECT id INTO v_rid FROM public.tenants WHERE id = p_tenant_id FOR UPDATE;
  PERFORM public.fn_assert_tenant_operational(p_tenant_id);

  SELECT tm.*
    INTO v_target
    FROM public.tenant_memberships tm
   WHERE tm.tenant_id = p_tenant_id
     AND tm.id = p_target_membership_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEMBERSHIP_NOT_FOUND: target membership does not exist in active tenant'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_target.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'INVALID_MEMBERSHIP_STATUS_TRANSITION: roles can only be updated on ACTIVE memberships'
      USING ERRCODE = '23514';
  END IF;

  SELECT COUNT(*)
    INTO v_valid_role_count
    FROM public.roles r
   WHERE r.tenant_id = p_tenant_id
     AND r.id = ANY(v_unique_roles);

  IF v_valid_role_count <> array_length(v_unique_roles, 1) THEN
    RAISE EXCEPTION 'INVALID_ROLE_SELECTION: one or more role_ids do not belong to the active tenant'
      USING ERRCODE = '23503';
  END IF;

  SELECT COALESCE(array_agg(ura.role_id ORDER BY ura.role_id ASC), ARRAY[]::UUID[])
    INTO v_before_roles
    FROM public.user_role_assignments ura
   WHERE ura.tenant_id = p_tenant_id
     AND ura.membership_id = v_target.id;

  -- Check if ANY prior role or requested role is an administrative role
  v_touches_admin := EXISTS (
    SELECT 1
      FROM unnest(v_before_roles) AS br(role_id)
     WHERE public.fn_role_is_protected_admin(p_tenant_id, br.role_id)
  ) OR EXISTS (
    SELECT 1
      FROM unnest(v_unique_roles) AS nr(role_id)
     WHERE public.fn_role_is_protected_admin(p_tenant_id, nr.role_id)
  );

  IF v_touches_admin AND NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:admins:manage') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:admins:manage required when adding or removing administrative roles'
      USING ERRCODE = '42501';
  END IF;

  -- Grant-subset invariant across requested roles
  IF EXISTS (
    SELECT 1
      FROM public.role_permissions rp
      INNER JOIN public.permissions p ON p.id = rp.permission_id
     WHERE rp.tenant_id = p_tenant_id
       AND rp.role_id = ANY(v_unique_roles)
       AND NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, p.code)
  ) THEN
    RAISE EXCEPTION 'GRANT_SUBSET_VIOLATION: caller cannot assign roles granting permissions they do not hold'
      USING ERRCODE = '42501';
  END IF;

  -- Protect Primary Owner from losing administrative governance
  IF v_target.is_primary_owner = TRUE
     AND NOT EXISTS (
       SELECT 1
         FROM unnest(v_unique_roles) AS nr(role_id)
        WHERE public.fn_role_is_protected_admin(p_tenant_id, nr.role_id)
     ) THEN
    RAISE EXCEPTION 'PRIMARY_OWNER_PROTECTED: Primary Owner must retain an administrative role until ownership is transferred'
      USING ERRCODE = '23514';
  END IF;

  -- Insert new roles FIRST so triggers never observe a transient 0-admin window when swapping admin roles
  INSERT INTO public.user_role_assignments (
    tenant_id,
    membership_id,
    role_id,
    assigned_by_membership_id
  )
  SELECT
    p_tenant_id,
    v_target.id,
    nr.role_id,
    v_caller.membership_id
  FROM unnest(v_unique_roles) AS nr(role_id)
  ON CONFLICT (tenant_id, membership_id, role_id) DO NOTHING;

  DELETE FROM public.user_role_assignments ura
   WHERE ura.tenant_id = p_tenant_id
     AND ura.membership_id = v_target.id
     AND NOT (ura.role_id = ANY(v_unique_roles));

  INSERT INTO public.tenant_audit_logs (
    tenant_id,
    event_type,
    resource_type,
    resource_id,
    outcome,
    actor_plane,
    actor_user_id,
    actor_membership_id,
    reason,
    before_state,
    after_state,
    metadata,
    correlation_id,
    ip_address,
    user_agent
  )
  VALUES (
    p_tenant_id,
    'TENANT_MEMBER_ROLES_UPDATED',
    'ROLE_ASSIGNMENT',
    v_target.id,
    'SUCCESS',
    'TENANT',
    v_current_uid,
    v_caller.membership_id,
    NULLIF(btrim(COALESCE(p_reason, '')), ''),
    jsonb_build_object('roleIds', v_before_roles),
    jsonb_build_object('roleIds', v_unique_roles),
    jsonb_build_object('targetUserId', v_target.user_id),
    p_correlation_id,
    p_ip_address,
    p_user_agent
  )
  RETURNING id INTO v_audit_id;

  RETURN QUERY
  SELECT v_target.id, v_unique_roles, v_audit_id;
END;
$$;

ALTER FUNCTION public.fn_tenant_replace_member_roles(
  UUID, UUID, UUID[], VARCHAR, UUID, INET, VARCHAR
) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_tenant_replace_member_roles(
  UUID, UUID, UUID[], VARCHAR, UUID, INET, VARCHAR
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_replace_member_roles(
  UUID, UUID, UUID[], VARCHAR, UUID, INET, VARCHAR
) TO ft360_app;

-- -----------------------------------------------------------------------------
-- 6. INVITATION LIFECYCLE ROUTINES (SECURITY DEFINER, ZERO RAW TOKEN EXPOSURE)
-- -----------------------------------------------------------------------------

-- 6A. Issue New Invitation OR Resend Existing Pending Invitation (#23, #24)
CREATE OR REPLACE FUNCTION public.fn_tenant_issue_or_resend_invitation(
  p_tenant_id UUID,
  p_email CITEXT,
  p_membership_type VARCHAR(24),
  p_target_role_id UUID,
  p_job_title VARCHAR(120),
  p_token_hash CHAR(64),
  p_resend_invitation_id UUID DEFAULT NULL,
  p_resend_cooldown_seconds INTEGER DEFAULT 60,
  p_correlation_id UUID DEFAULT NULL,
  p_ip_address INET DEFAULT NULL,
  p_user_agent VARCHAR(512) DEFAULT NULL
)
RETURNS TABLE (
  invitation_id UUID,
  tenant_id UUID,
  invited_email TEXT,
  membership_type VARCHAR(24),
  target_role_id UUID,
  job_title VARCHAR(120),
  status VARCHAR(24),
  expires_at TIMESTAMPTZ,
  resend_count INTEGER,
  last_sent_at TIMESTAMPTZ,
  invited_by_user_id UUID,
  invited_by_membership_id UUID,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ,
  audit_log_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_caller RECORD;
  v_caller_email TEXT;
  v_norm_email TEXT;
  v_norm_type VARCHAR(24) := upper(btrim(COALESCE(p_membership_type, 'INTERNAL')));
  v_expiry_hours INTEGER;
  v_new_expires TIMESTAMPTZ;
  v_inv public.tenant_invitations%ROWTYPE;
  v_existing_member_status VARCHAR(24);
  v_target_role_exists BOOLEAN;
  v_is_admin_role BOOLEAN;
  v_audit_id UUID;
BEGIN
  IF v_is_super OR v_current_tid IS NULL OR v_current_tid <> p_tenant_id OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: verified tenant member context required'
      USING ERRCODE = '42501';
  END IF;

  IF p_correlation_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: correlation_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_TOKEN_HASH: 64-char lowercase hex SHA-256 token_hash is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_caller
    FROM public.fn_verify_tenant_membership(v_current_uid, p_tenant_id);

  IF NOT FOUND
     OR v_caller.user_status <> 'ACTIVE'
     OR v_caller.membership_status <> 'ACTIVE'
     OR v_caller.tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_MEMBERSHIP_DENIED: active verified caller in operational tenant required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:invitations:manage') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:invitations:manage permission required'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.fn_assert_tenant_operational(p_tenant_id);

  SELECT COALESCE(ts.invitation_expiry_hours, 168)
    INTO v_expiry_hours
    FROM public.tenant_settings ts
   WHERE ts.tenant_id = p_tenant_id;

  v_expiry_hours := GREATEST(1, LEAST(720, COALESCE(v_expiry_hours, 168)));
  v_new_expires := NOW() + make_interval(hours => v_expiry_hours);

  -- Branch 1: Resend Existing Pending Invitation
  IF p_resend_invitation_id IS NOT NULL THEN
    SELECT ti.*
      INTO v_inv
      FROM public.tenant_invitations ti
     WHERE ti.tenant_id = p_tenant_id
       AND ti.id = p_resend_invitation_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVITATION_NOT_FOUND: invitation does not exist in active tenant'
        USING ERRCODE = 'P0002';
    END IF;

    IF v_inv.status <> 'PENDING' THEN
      RAISE EXCEPTION 'INVITATION_NOT_PENDING: only PENDING invitations can be resent'
        USING ERRCODE = '23514';
    END IF;

    v_is_admin_role := public.fn_role_is_protected_admin(p_tenant_id, v_inv.target_role_id);
    IF v_is_admin_role AND NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:admins:manage') THEN
      RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:admins:manage required to resend an administrative invitation'
        USING ERRCODE = '42501';
    END IF;

    IF COALESCE(p_resend_cooldown_seconds, 60) > 0
       AND v_inv.last_sent_at > NOW() - make_interval(secs => p_resend_cooldown_seconds) THEN
      RAISE EXCEPTION 'RESEND_COOLDOWN_ACTIVE: please wait before resending this invitation'
        USING ERRCODE = '22023';
    END IF;

    IF v_inv.resend_count >= 10 THEN
      RAISE EXCEPTION 'RESEND_LIMIT_EXCEEDED: maximum invitation resend limit (10) reached'
        USING ERRCODE = '23514';
    END IF;

    UPDATE public.tenant_invitations ti
       SET token_hash = p_token_hash,
           expires_at = v_new_expires,
           resend_count = ti.resend_count + 1,
           last_sent_at = NOW()
     WHERE ti.id = v_inv.id
     RETURNING * INTO v_inv;

    UPDATE public.auth_email_outbox o
       SET status = 'EXPIRED',
           encrypted_action_token = NULL,
           last_error_code = 'SUPERSEDED_BY_NEWER_INVITATION_TOKEN',
           last_error_redacted = 'Invitation token rotated during resend.'
     WHERE o.tenant_id = p_tenant_id
       AND o.invitation_id = v_inv.id
       AND o.status IN ('PENDING', 'FAILED_RETRYABLE');

    INSERT INTO public.tenant_audit_logs (
      tenant_id,
      event_type,
      resource_type,
      resource_id,
      outcome,
      actor_plane,
      actor_user_id,
      actor_membership_id,
      before_state,
      after_state,
      metadata,
      correlation_id,
      ip_address,
      user_agent
    )
    VALUES (
      p_tenant_id,
      'TENANT_INVITATION_RESENT',
      'INVITATION',
      v_inv.id,
      'SUCCESS',
      'TENANT',
      v_current_uid,
      v_caller.membership_id,
      jsonb_build_object('resendCount', v_inv.resend_count - 1),
      jsonb_build_object('resendCount', v_inv.resend_count, 'expiresAt', v_inv.expires_at),
      jsonb_build_object('invitedEmailMasked', public.fn_mask_email(v_inv.invited_email::text)),
      p_correlation_id,
      p_ip_address,
      p_user_agent
    )
    RETURNING id INTO v_audit_id;

    RETURN QUERY
    SELECT
      v_inv.id, v_inv.tenant_id, v_inv.invited_email::text, v_inv.membership_type,
      v_inv.target_role_id, v_inv.job_title, v_inv.status, v_inv.expires_at,
      v_inv.resend_count, v_inv.last_sent_at, v_inv.invited_by_user_id,
      v_inv.invited_by_membership_id, v_inv.created_at, v_inv.updated_at, v_audit_id;
    RETURN;
  END IF;

  -- Branch 2: Issue New Pending Invitation
  v_norm_email := lower(btrim(COALESCE(p_email::text, '')));
  IF v_norm_email = '' OR v_norm_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: valid recipient email address is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT lower(btrim(u.email::text))
    INTO v_caller_email
    FROM public.users u
   WHERE u.id = v_current_uid;

  IF v_caller_email = v_norm_email THEN
    RAISE EXCEPTION 'CANNOT_INVITE_SELF: administrator cannot invite their own email address'
      USING ERRCODE = '22023';
  END IF;

  IF v_norm_type NOT IN ('INTERNAL', 'CLIENT_PORTAL', 'PARTNER') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: invalid membershipType %', v_norm_type
      USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.roles r
     WHERE r.tenant_id = p_tenant_id
       AND r.id = p_target_role_id
  )
  INTO v_target_role_exists;

  IF NOT v_target_role_exists THEN
    RAISE EXCEPTION 'ROLE_NOT_FOUND: target_role_id does not belong to the active organization'
      USING ERRCODE = 'P0002';
  END IF;

  v_is_admin_role := public.fn_role_is_protected_admin(p_tenant_id, p_target_role_id);
  IF v_is_admin_role THEN
    IF v_norm_type <> 'INTERNAL' THEN
      RAISE EXCEPTION 'INVALID_ROLE_FOR_MEMBERSHIP_TYPE: external (%) invitations cannot target administrative roles', v_norm_type
        USING ERRCODE = '22023';
    END IF;
    IF NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:admins:manage') THEN
      RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:admins:manage required to invite users into administrative roles'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Enforce grant-subset for invited target role
  IF EXISTS (
    SELECT 1
      FROM public.role_permissions rp
      INNER JOIN public.permissions p ON p.id = rp.permission_id
     WHERE rp.tenant_id = p_tenant_id
       AND rp.role_id = p_target_role_id
       AND NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, p.code)
  ) THEN
    RAISE EXCEPTION 'GRANT_SUBSET_VIOLATION: caller cannot invite users into roles holding permissions caller lacks'
      USING ERRCODE = '42501';
  END IF;

  -- Serialize concurrent invitations to the same normalized email within the same tenant
  PERFORM pg_advisory_xact_lock(hashtext('tenant_invite:' || p_tenant_id::text || ':' || v_norm_email));

  SELECT tm.status
    INTO v_existing_member_status
    FROM public.users u
    INNER JOIN public.tenant_memberships tm
      ON tm.user_id = u.id AND tm.tenant_id = p_tenant_id
   WHERE lower(btrim(u.email::text)) = v_norm_email
   LIMIT 1;

  IF v_existing_member_status IN ('ACTIVE', 'SUSPENDED') THEN
    RAISE EXCEPTION 'MEMBER_ALREADY_EXISTS_IN_TENANT: recipient already holds a % membership in this tenant', v_existing_member_status
      USING ERRCODE = '23505';
  END IF;

  -- Clean up stale expired PENDING invite lazily, or block active PENDING duplicate
  SELECT ti.*
    INTO v_inv
    FROM public.tenant_invitations ti
   WHERE ti.tenant_id = p_tenant_id
     AND ti.invited_email = v_norm_email::citext
     AND ti.status = 'PENDING'
   FOR UPDATE;

  IF FOUND THEN
    IF v_inv.expires_at > NOW() THEN
      RAISE EXCEPTION 'INVITATION_ALREADY_PENDING: a pending invitation already exists for this email in the active tenant'
        USING ERRCODE = '23505';
    END IF;

    UPDATE public.tenant_invitations ti
       SET status = 'EXPIRED'
     WHERE ti.id = v_inv.id;

    UPDATE public.auth_email_outbox o
       SET status = 'EXPIRED',
           encrypted_action_token = NULL,
           last_error_code = 'INVITATION_EXPIRED'
     WHERE o.tenant_id = p_tenant_id
       AND o.invitation_id = v_inv.id
       AND o.status IN ('PENDING', 'FAILED_RETRYABLE');
  END IF;

  INSERT INTO public.tenant_invitations (
    tenant_id,
    invited_email,
    membership_type,
    target_role_id,
    job_title,
    token_hash,
    status,
    expires_at,
    resend_count,
    last_sent_at,
    invited_by_user_id,
    invited_by_membership_id
  )
  VALUES (
    p_tenant_id,
    v_norm_email::citext,
    v_norm_type,
    p_target_role_id,
    NULLIF(btrim(COALESCE(p_job_title, '')), ''),
    p_token_hash,
    'PENDING',
    v_new_expires,
    0,
    NOW(),
    v_current_uid,
    v_caller.membership_id
  )
  RETURNING * INTO v_inv;

  INSERT INTO public.tenant_audit_logs (
    tenant_id,
    event_type,
    resource_type,
    resource_id,
    outcome,
    actor_plane,
    actor_user_id,
    actor_membership_id,
    after_state,
    metadata,
    correlation_id,
    ip_address,
    user_agent
  )
  VALUES (
    p_tenant_id,
    'TENANT_INVITATION_CREATED',
    'INVITATION',
    v_inv.id,
    'SUCCESS',
    'TENANT',
    v_current_uid,
    v_caller.membership_id,
    jsonb_build_object(
      'status', 'PENDING',
      'membershipType', v_inv.membership_type,
      'targetRoleId', v_inv.target_role_id,
      'expiresAt', v_inv.expires_at
    ),
    jsonb_build_object('invitedEmailMasked', public.fn_mask_email(v_inv.invited_email::text)),
    p_correlation_id,
    p_ip_address,
    p_user_agent
  )
  RETURNING id INTO v_audit_id;

  RETURN QUERY
  SELECT
    v_inv.id, v_inv.tenant_id, v_inv.invited_email::text, v_inv.membership_type,
    v_inv.target_role_id, v_inv.job_title, v_inv.status, v_inv.expires_at,
    v_inv.resend_count, v_inv.last_sent_at, v_inv.invited_by_user_id,
    v_inv.invited_by_membership_id, v_inv.created_at, v_inv.updated_at, v_audit_id;
END;
$$;

ALTER FUNCTION public.fn_tenant_issue_or_resend_invitation(
  UUID, CITEXT, VARCHAR, UUID, VARCHAR, CHAR, UUID, INTEGER, UUID, INET, VARCHAR
) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_tenant_issue_or_resend_invitation(
  UUID, CITEXT, VARCHAR, UUID, VARCHAR, CHAR, UUID, INTEGER, UUID, INET, VARCHAR
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_issue_or_resend_invitation(
  UUID, CITEXT, VARCHAR, UUID, VARCHAR, CHAR, UUID, INTEGER, UUID, INET, VARCHAR
) TO ft360_app;

-- 6B. Revoke Pending Invitation (#25)
CREATE OR REPLACE FUNCTION public.fn_tenant_revoke_invitation(
  p_tenant_id UUID,
  p_invitation_id UUID,
  p_reason VARCHAR(500) DEFAULT NULL,
  p_correlation_id UUID DEFAULT NULL,
  p_ip_address INET DEFAULT NULL,
  p_user_agent VARCHAR(512) DEFAULT NULL
)
RETURNS TABLE (
  invitation_id UUID,
  status VARCHAR(24),
  revoked_at TIMESTAMPTZ,
  audit_log_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_caller RECORD;
  v_inv public.tenant_invitations%ROWTYPE;
  v_reason VARCHAR(500) := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_audit_id UUID;
BEGIN
  IF v_is_super OR v_current_tid IS NULL OR v_current_tid <> p_tenant_id OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: verified tenant member context required'
      USING ERRCODE = '42501';
  END IF;

  IF p_correlation_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: correlation_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_caller
    FROM public.fn_verify_tenant_membership(v_current_uid, p_tenant_id);

  IF NOT FOUND
     OR v_caller.user_status <> 'ACTIVE'
     OR v_caller.membership_status <> 'ACTIVE'
     OR v_caller.tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_MEMBERSHIP_DENIED: active verified caller in operational tenant required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:invitations:manage') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:invitations:manage permission required'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.fn_assert_tenant_operational(p_tenant_id);

  SELECT ti.*
    INTO v_inv
    FROM public.tenant_invitations ti
   WHERE ti.tenant_id = p_tenant_id
     AND ti.id = p_invitation_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVITATION_NOT_FOUND: invitation does not exist in active tenant'
      USING ERRCODE = 'P0002';
  END IF;

  IF public.fn_role_is_protected_admin(p_tenant_id, v_inv.target_role_id)
     AND NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:admins:manage') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:admins:manage required to revoke an administrative invitation'
      USING ERRCODE = '42501';
  END IF;

  IF v_inv.status <> 'PENDING' THEN
    RAISE EXCEPTION 'INVITATION_NOT_PENDING: only PENDING invitations can be revoked (current: %)', v_inv.status
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.tenant_invitations ti
     SET status = 'REVOKED',
         revoked_at = NOW(),
         revoked_by_user_id = v_current_uid,
         revoked_reason = v_reason
   WHERE ti.id = v_inv.id
   RETURNING * INTO v_inv;

  UPDATE public.auth_email_outbox o
     SET status = 'EXPIRED',
         encrypted_action_token = NULL,
         last_error_code = 'INVITATION_REVOKED',
         last_error_redacted = 'Invitation revoked prior to dispatch.'
   WHERE o.tenant_id = p_tenant_id
     AND o.invitation_id = v_inv.id
     AND o.status IN ('PENDING', 'FAILED_RETRYABLE');

  INSERT INTO public.tenant_audit_logs (
    tenant_id,
    event_type,
    resource_type,
    resource_id,
    outcome,
    actor_plane,
    actor_user_id,
    actor_membership_id,
    reason,
    before_state,
    after_state,
    metadata,
    correlation_id,
    ip_address,
    user_agent
  )
  VALUES (
    p_tenant_id,
    'TENANT_INVITATION_REVOKED',
    'INVITATION',
    v_inv.id,
    'SUCCESS',
    'TENANT',
    v_current_uid,
    v_caller.membership_id,
    v_reason,
    jsonb_build_object('status', 'PENDING'),
    jsonb_build_object('status', 'REVOKED', 'revokedAt', v_inv.revoked_at),
    jsonb_build_object('invitedEmailMasked', public.fn_mask_email(v_inv.invited_email::text)),
    p_correlation_id,
    p_ip_address,
    p_user_agent
  )
  RETURNING id INTO v_audit_id;

  RETURN QUERY
  SELECT v_inv.id, v_inv.status, v_inv.revoked_at, v_audit_id;
END;
$$;

ALTER FUNCTION public.fn_tenant_revoke_invitation(
  UUID, UUID, VARCHAR, UUID, INET, VARCHAR
) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_tenant_revoke_invitation(
  UUID, UUID, VARCHAR, UUID, INET, VARCHAR
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_revoke_invitation(
  UUID, UUID, VARCHAR, UUID, INET, VARCHAR
) TO ft360_app;

-- 6C. Unscoped Token Preview Summary (`#26`, masked email, non-enumerating terminal states)
CREATE OR REPLACE FUNCTION public.fn_invitation_preview_by_token(
  p_token_hash CHAR(64)
)
RETURNS TABLE (
  valid BOOLEAN,
  tenant_display_name VARCHAR(160),
  role_name VARCHAR(120),
  membership_type VARCHAR(24),
  invited_email_masked TEXT,
  expires_at TIMESTAMPTZ,
  existing_account_detected BOOLEAN
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_rec RECORD;
  v_existing BOOLEAN;
BEGIN
  IF public.app_current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: fn_invitation_preview_by_token cannot execute inside a tenant transaction'
      USING ERRCODE = '42501';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVITATION_INVALID_OR_EXPIRED: invitation token is invalid or has expired'
      USING ERRCODE = '22023';
  END IF;

  SELECT
    ti.id,
    ti.status,
    ti.expires_at,
    ti.membership_type,
    ti.invited_email,
    t.display_name AS tenant_display_name,
    t.status AS tenant_status,
    r.name AS role_name
  INTO v_rec
  FROM public.tenant_invitations ti
  INNER JOIN public.tenants t ON t.id = ti.tenant_id
  INNER JOIN public.roles r ON r.tenant_id = ti.tenant_id AND r.id = ti.target_role_id
  WHERE ti.token_hash = p_token_hash;

  IF NOT FOUND OR v_rec.status <> 'PENDING' OR v_rec.expires_at <= NOW() THEN
    RAISE EXCEPTION 'INVITATION_INVALID_OR_EXPIRED: invitation token is invalid or has expired'
      USING ERRCODE = '22023';
  END IF;

  IF v_rec.tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_SUSPENDED_OR_INACTIVE: organization status is %', v_rec.tenant_status
      USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.users u
     WHERE lower(btrim(u.email::text)) = lower(btrim(v_rec.invited_email::text))
  )
  INTO v_existing;

  RETURN QUERY
  SELECT
    TRUE,
    v_rec.tenant_display_name,
    v_rec.role_name,
    v_rec.membership_type,
    public.fn_mask_email(v_rec.invited_email::text),
    v_rec.expires_at,
    v_existing;
END;
$$;

ALTER FUNCTION public.fn_invitation_preview_by_token(CHAR) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_invitation_preview_by_token(CHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_invitation_preview_by_token(CHAR) TO ft360_app;

-- 6D. Authenticated Recipient Pending Invitations Inbox (`4D-EX-09`, zero raw token/hash)
CREATE OR REPLACE FUNCTION public.fn_invitation_list_for_authenticated_user()
RETURNS TABLE (
  invitation_id UUID,
  tenant_id UUID,
  tenant_slug TEXT,
  tenant_display_name VARCHAR(160),
  membership_type VARCHAR(24),
  role_name VARCHAR(120),
  invited_by_name VARCHAR(160),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_uid UUID := public.app_current_user_id();
  v_current_tid UUID := public.app_current_tenant_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_user public.users%ROWTYPE;
BEGIN
  IF v_current_tid IS NOT NULL OR v_is_super OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'USER_CONTEXT_REQUIRED: fn_invitation_list_for_authenticated_user requires unscoped user context'
      USING ERRCODE = '42501';
  END IF;

  SELECT u.*
    INTO v_user
    FROM public.users u
   WHERE u.id = v_current_uid;

  IF NOT FOUND OR v_user.status <> 'ACTIVE' OR v_user.email_verified IS DISTINCT FROM TRUE OR v_user.is_platform_super_admin = TRUE THEN
    RAISE EXCEPTION 'USER_ACCOUNT_INACTIVE: active verified non-super-admin user account required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    ti.id AS invitation_id,
    ti.tenant_id,
    t.slug::text AS tenant_slug,
    t.display_name AS tenant_display_name,
    ti.membership_type,
    r.name AS role_name,
    inviter.full_name AS invited_by_name,
    ti.expires_at,
    ti.created_at
  FROM public.tenant_invitations ti
  INNER JOIN public.tenants t ON t.id = ti.tenant_id
  INNER JOIN public.roles r ON r.tenant_id = ti.tenant_id AND r.id = ti.target_role_id
  LEFT JOIN public.users inviter ON inviter.id = ti.invited_by_user_id
  WHERE ti.status = 'PENDING'
    AND ti.expires_at > NOW()
    AND t.status IN ('ACTIVE', 'TRIAL')
    AND lower(btrim(ti.invited_email::text)) = lower(btrim(v_user.email::text))
    AND (ti.invited_by_user_id IS NULL OR ti.invited_by_user_id <> v_user.id)
  ORDER BY ti.created_at DESC;
END;
$$;

ALTER FUNCTION public.fn_invitation_list_for_authenticated_user() OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_invitation_list_for_authenticated_user() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_invitation_list_for_authenticated_user() TO ft360_app;

-- 6E. Atomic Existing-User Invitation Acceptance (#27, USER_ONBOARDING Dual Audit)
CREATE OR REPLACE FUNCTION public.fn_invitation_accept_existing_user(
  p_token_hash CHAR(64),
  p_session_id UUID,
  p_correlation_id UUID,
  p_ip_address INET DEFAULT NULL,
  p_user_agent VARCHAR(512) DEFAULT NULL
)
RETURNS TABLE (
  invitation_id UUID,
  tenant_id UUID,
  tenant_slug TEXT,
  tenant_display_name VARCHAR(160),
  membership_id UUID,
  membership_type VARCHAR(24),
  target_role_id UUID,
  session_id UUID,
  tenant_audit_log_id UUID,
  auth_audit_log_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_uid UUID := public.app_current_user_id();
  v_current_tid UUID := public.app_current_tenant_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_user public.users%ROWTYPE;
  v_sess public.auth_sessions%ROWTYPE;
  v_inv public.tenant_invitations%ROWTYPE;
  v_tenant public.tenants%ROWTYPE;
  v_existing_member public.tenant_memberships%ROWTYPE;
  v_membership_id UUID;
  v_tenant_audit_id UUID;
  v_auth_audit_id UUID;
BEGIN
  IF v_current_tid IS NOT NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: fn_invitation_accept_existing_user must execute in unscoped user context'
      USING ERRCODE = '42501';
  END IF;

  IF v_is_super THEN
    RAISE EXCEPTION 'PLATFORM_ADMIN_CANNOT_JOIN_TENANT: Platform Super Admin cannot accept workspace invitations'
      USING ERRCODE = '42501';
  END IF;

  IF v_current_uid IS NULL OR p_session_id IS NULL OR p_correlation_id IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED: authenticated user context, session_id, and correlation_id are required'
      USING ERRCODE = '42501';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVITATION_INVALID_OR_EXPIRED: invitation token is invalid or has expired'
      USING ERRCODE = '22023';
  END IF;

  SELECT u.*
    INTO v_user
    FROM public.users u
   WHERE u.id = v_current_uid
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED: authenticated user does not exist'
      USING ERRCODE = '42501';
  END IF;

  IF v_user.is_platform_super_admin = TRUE THEN
    RAISE EXCEPTION 'PLATFORM_ADMIN_CANNOT_JOIN_TENANT: Platform Super Admin cannot accept workspace invitations'
      USING ERRCODE = '42501';
  END IF;

  IF v_user.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'USER_ACCOUNT_INACTIVE: account must be ACTIVE'
      USING ERRCODE = '42501';
  END IF;

  IF v_user.email_verified IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'EMAIL_NOT_VERIFIED: email verification required before accepting invitations'
      USING ERRCODE = '42501';
  END IF;

  SELECT s.*
    INTO v_sess
    FROM public.auth_sessions s
   WHERE s.id = p_session_id
     AND s.user_id = v_user.id
     AND s.revoked_at IS NULL
     AND s.expires_at > NOW()
     AND s.idle_expires_at > NOW()
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_SESSION: active valid session is required'
      USING ERRCODE = '42501';
  END IF;

  -- Lock invitation row FIRST for strict single-use replay prevention
  SELECT ti.*
    INTO v_inv
    FROM public.tenant_invitations ti
   WHERE ti.token_hash = p_token_hash
   FOR UPDATE;

  IF NOT FOUND OR v_inv.status <> 'PENDING' OR v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'INVITATION_INVALID_OR_EXPIRED: invitation token is invalid or has expired'
      USING ERRCODE = '22023';
  END IF;

  IF v_inv.invited_by_user_id IS NOT NULL AND v_inv.invited_by_user_id = v_user.id THEN
    RAISE EXCEPTION 'CANNOT_ACCEPT_OWN_INVITATION: invitation initiator cannot accept their own invitation'
      USING ERRCODE = '42501';
  END IF;

  IF lower(btrim(v_user.email::text)) <> lower(btrim(v_inv.invited_email::text)) THEN
    RAISE EXCEPTION 'INVITATION_EMAIL_MISMATCH: authenticated email does not match invited email'
      USING ERRCODE = '42501';
  END IF;

  SELECT t.*
    INTO v_tenant
    FROM public.tenants t
   WHERE t.id = v_inv.tenant_id
   FOR UPDATE;

  IF NOT FOUND OR v_tenant.status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_SUSPENDED_OR_INACTIVE: organization status is %', COALESCE(v_tenant.status, 'NOT_FOUND')
      USING ERRCODE = '42501';
  END IF;

  IF v_inv.membership_type <> 'INTERNAL'
     AND public.fn_role_is_protected_admin(v_inv.tenant_id, v_inv.target_role_id) THEN
    RAISE EXCEPTION 'INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN: external membership cannot receive administrative role'
      USING ERRCODE = '42501';
  END IF;

  SELECT tm.*
    INTO v_existing_member
    FROM public.tenant_memberships tm
   WHERE tm.tenant_id = v_inv.tenant_id
     AND tm.user_id = v_user.id
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing_member.status IN ('ACTIVE', 'SUSPENDED') THEN
      RAISE EXCEPTION 'MEMBER_ALREADY_EXISTS_IN_TENANT: user already holds a % membership in this tenant', v_existing_member.status
        USING ERRCODE = '23505';
    END IF;

    -- Clear stale historical role assignments before restoring REVOKED/INVITED membership
    -- to prevent privilege resurrection or non-INTERNAL admin constraint mismatches.
    DELETE FROM public.user_role_assignments ura
     WHERE ura.tenant_id = v_inv.tenant_id
       AND ura.membership_id = v_existing_member.id;

    -- Restore prior REVOKED or INVITED membership atomically under `uq_tenant_memberships_tenant_user`
    UPDATE public.tenant_memberships tm
       SET status = 'ACTIVE',
           membership_type = v_inv.membership_type,
           job_title = COALESCE(v_inv.job_title, tm.job_title),
           invited_by_user_id = COALESCE(v_inv.invited_by_user_id, tm.invited_by_user_id),
           joined_at = NOW(),
           suspended_at = NULL,
           revoked_at = NULL,
           status_reason = NULL
     WHERE tm.id = v_existing_member.id
     RETURNING tm.id INTO v_membership_id;
  ELSE
    INSERT INTO public.tenant_memberships (
      tenant_id,
      user_id,
      membership_type,
      status,
      is_primary_owner,
      job_title,
      invited_by_user_id,
      joined_at
    )
    VALUES (
      v_inv.tenant_id,
      v_user.id,
      v_inv.membership_type,
      'ACTIVE',
      FALSE,
      v_inv.job_title,
      v_inv.invited_by_user_id,
      NOW()
    )
    RETURNING id INTO v_membership_id;
  END IF;

  INSERT INTO public.user_role_assignments (
    tenant_id,
    membership_id,
    role_id,
    assigned_by_membership_id
  )
  VALUES (
    v_inv.tenant_id,
    v_membership_id,
    v_inv.target_role_id,
    v_inv.invited_by_membership_id
  )
  ON CONFLICT (tenant_id, membership_id, role_id) DO NOTHING;

  UPDATE public.tenant_invitations ti
     SET status = 'ACCEPTED',
         accepted_at = NOW(),
         accepted_by_user_id = v_user.id,
         accepted_membership_id = v_membership_id
   WHERE ti.id = v_inv.id;

  UPDATE public.auth_email_outbox o
     SET status = 'EXPIRED',
         encrypted_action_token = NULL,
         last_error_code = 'INVITATION_ACCEPTED'
   WHERE o.tenant_id = v_inv.tenant_id
     AND o.invitation_id = v_inv.id
     AND o.status IN ('PENDING', 'FAILED_RETRYABLE');

  UPDATE public.auth_sessions s
     SET active_tenant_id = v_inv.tenant_id,
         active_membership_id = v_membership_id,
         last_active_at = NOW()
   WHERE s.id = v_sess.id;

  INSERT INTO public.tenant_audit_logs (
    tenant_id,
    event_type,
    resource_type,
    resource_id,
    outcome,
    actor_plane,
    actor_user_id,
    actor_membership_id,
    before_state,
    after_state,
    metadata,
    correlation_id,
    ip_address,
    user_agent
  )
  VALUES (
    v_inv.tenant_id,
    'TENANT_INVITATION_ACCEPTED',
    'INVITATION',
    v_inv.id,
    'SUCCESS',
    'USER_ONBOARDING',
    v_user.id,
    v_membership_id,
    jsonb_build_object('status', 'PENDING'),
    jsonb_build_object('status', 'ACCEPTED', 'membershipId', v_membership_id, 'targetRoleId', v_inv.target_role_id),
    jsonb_build_object(
      'invitedByUserId', v_inv.invited_by_user_id,
      'membershipType', v_inv.membership_type
    ),
    p_correlation_id,
    p_ip_address,
    p_user_agent
  )
  RETURNING id INTO v_tenant_audit_id;

  INSERT INTO public.auth_audit_logs (
    event_type,
    outcome,
    actor_user_id,
    target_user_id,
    tenant_id,
    session_id,
    correlation_id,
    ip_address,
    user_agent,
    metadata
  )
  VALUES (
    'TENANT_INVITATION_ACCEPTED',
    'SUCCESS',
    v_user.id,
    v_user.id,
    v_inv.tenant_id,
    v_sess.id,
    p_correlation_id,
    p_ip_address,
    p_user_agent,
    jsonb_build_object(
      'invitationId', v_inv.id,
      'membershipId', v_membership_id,
      'invitedByUserId', v_inv.invited_by_user_id
    )
  )
  RETURNING id INTO v_auth_audit_id;

  RETURN QUERY
  SELECT
    v_inv.id,
    v_inv.tenant_id,
    v_tenant.slug::text,
    v_tenant.display_name,
    v_membership_id,
    v_inv.membership_type,
    v_inv.target_role_id,
    v_sess.id,
    v_tenant_audit_id,
    v_auth_audit_id;
END;
$$;

ALTER FUNCTION public.fn_invitation_accept_existing_user(
  CHAR, UUID, UUID, INET, VARCHAR
) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_invitation_accept_existing_user(
  CHAR, UUID, UUID, INET, VARCHAR
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_invitation_accept_existing_user(
  CHAR, UUID, UUID, INET, VARCHAR
) TO ft360_app;

-- 6F. Atomic New-User Invitation Registration + Acceptance (#28)
-- Serializes email uniqueness with `fn_auth_register_user` via shared advisory lock
-- `global_user_email:<email>`, leaving the PENDING invitation unburned on race conflicts.
CREATE OR REPLACE FUNCTION public.fn_invitation_accept_new_user(
  p_token_hash CHAR(64),
  p_password_hash TEXT,
  p_full_name VARCHAR(160),
  p_phone_e164 VARCHAR(24) DEFAULT NULL,
  p_refresh_token_hash CHAR(64) DEFAULT NULL,
  p_csrf_secret_hash CHAR(64) DEFAULT NULL,
  p_idle_ttl_seconds INTEGER DEFAULT NULL,
  p_absolute_ttl_seconds INTEGER DEFAULT NULL,
  p_correlation_id UUID DEFAULT NULL,
  p_ip_address INET DEFAULT NULL,
  p_user_agent VARCHAR(512) DEFAULT NULL
)
RETURNS TABLE (
  user_id UUID,
  email TEXT,
  full_name VARCHAR(160),
  invitation_id UUID,
  tenant_id UUID,
  tenant_slug TEXT,
  tenant_display_name VARCHAR(160),
  membership_id UUID,
  membership_type VARCHAR(24),
  target_role_id UUID,
  session_id UUID,
  family_id UUID,
  tenant_audit_log_id UUID,
  auth_audit_log_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_inv public.tenant_invitations%ROWTYPE;
  v_tenant public.tenants%ROWTYPE;
  v_norm_email TEXT;
  v_new_user public.users%ROWTYPE;
  v_membership_id UUID;
  v_session_id UUID;
  v_family_id UUID;
  v_idle_exp TIMESTAMPTZ;
  v_abs_exp TIMESTAMPTZ;
  v_tenant_audit_id UUID;
  v_auth_audit_id UUID;
BEGIN
  IF public.app_current_tenant_id() IS NOT NULL OR public.app_is_super_admin() THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: fn_invitation_accept_new_user cannot execute inside tenant or super-admin context'
      USING ERRCODE = '42501';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVITATION_INVALID_OR_EXPIRED: invitation token is invalid or has expired'
      USING ERRCODE = '22023';
  END IF;

  IF p_password_hash IS NULL OR btrim(p_password_hash) = '' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: password hash is required'
      USING ERRCODE = '22023';
  END IF;

  IF NULLIF(btrim(COALESCE(p_full_name, '')), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: full_name is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_correlation_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: correlation_id is required'
      USING ERRCODE = '22023';
  END IF;

  -- Lock invitation row FIRST
  SELECT ti.*
    INTO v_inv
    FROM public.tenant_invitations ti
   WHERE ti.token_hash = p_token_hash
   FOR UPDATE;

  IF NOT FOUND OR v_inv.status <> 'PENDING' OR v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'INVITATION_INVALID_OR_EXPIRED: invitation token is invalid or has expired'
      USING ERRCODE = '22023';
  END IF;

  SELECT t.*
    INTO v_tenant
    FROM public.tenants t
   WHERE t.id = v_inv.tenant_id
   FOR UPDATE;

  IF NOT FOUND OR v_tenant.status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_SUSPENDED_OR_INACTIVE: organization status is %', COALESCE(v_tenant.status, 'NOT_FOUND')
      USING ERRCODE = '42501';
  END IF;

  IF v_inv.membership_type <> 'INTERNAL'
     AND public.fn_role_is_protected_admin(v_inv.tenant_id, v_inv.target_role_id) THEN
    RAISE EXCEPTION 'INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN: external membership cannot receive administrative role'
      USING ERRCODE = '42501';
  END IF;

  v_norm_email := lower(btrim(v_inv.invited_email::text));

  -- Acquire identical email advisory lock used by `fn_auth_register_user`
  PERFORM pg_advisory_xact_lock(hashtext('global_user_email:' || v_norm_email));

  -- Abort cleanly WITHOUT mutating `v_inv` if another transaction registered this global email
  IF EXISTS (
    SELECT 1
      FROM public.users u
     WHERE lower(btrim(u.email::text)) = v_norm_email
  ) THEN
    RAISE EXCEPTION 'USER_ALREADY_REGISTERED_SIGN_IN_TO_ACCEPT: an account with this email already exists'
      USING ERRCODE = '23505', CONSTRAINT = 'uq_users_email_normalized';
  END IF;

  INSERT INTO public.users (
    email,
    password_hash,
    full_name,
    phone_e164,
    status,
    is_platform_super_admin,
    email_verified,
    last_login_at
  )
  VALUES (
    v_norm_email::citext,
    p_password_hash,
    btrim(p_full_name),
    NULLIF(btrim(COALESCE(p_phone_e164, '')), ''),
    'ACTIVE',
    FALSE,
    TRUE,
    CASE WHEN p_refresh_token_hash IS NOT NULL THEN NOW() ELSE NULL END
  )
  RETURNING * INTO v_new_user;

  INSERT INTO public.tenant_memberships (
    tenant_id,
    user_id,
    membership_type,
    status,
    is_primary_owner,
    job_title,
    invited_by_user_id,
    joined_at
  )
  VALUES (
    v_inv.tenant_id,
    v_new_user.id,
    v_inv.membership_type,
    'ACTIVE',
    FALSE,
    v_inv.job_title,
    v_inv.invited_by_user_id,
    NOW()
  )
  RETURNING id INTO v_membership_id;

  INSERT INTO public.user_role_assignments (
    tenant_id,
    membership_id,
    role_id,
    assigned_by_membership_id
  )
  VALUES (
    v_inv.tenant_id,
    v_membership_id,
    v_inv.target_role_id,
    v_inv.invited_by_membership_id
  );

  UPDATE public.tenant_invitations ti
     SET status = 'ACCEPTED',
         accepted_at = NOW(),
         accepted_by_user_id = v_new_user.id,
         accepted_membership_id = v_membership_id
   WHERE ti.id = v_inv.id;

  UPDATE public.auth_email_outbox o
     SET status = 'EXPIRED',
         encrypted_action_token = NULL,
         last_error_code = 'INVITATION_ACCEPTED'
   WHERE o.tenant_id = v_inv.tenant_id
     AND o.invitation_id = v_inv.id
     AND o.status IN ('PENDING', 'FAILED_RETRYABLE');

  IF p_refresh_token_hash IS NOT NULL THEN
    IF p_csrf_secret_hash IS NULL OR COALESCE(p_idle_ttl_seconds, 0) < 60 OR COALESCE(p_absolute_ttl_seconds, 0) < 60 THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: session hashes and TTL bounds are required when issuing session'
        USING ERRCODE = '22023';
    END IF;

    v_family_id := uuidv7();
    v_abs_exp := NOW() + make_interval(secs => p_absolute_ttl_seconds);
    v_idle_exp := LEAST(v_abs_exp, NOW() + make_interval(secs => p_idle_ttl_seconds));

    INSERT INTO public.auth_sessions (
      family_id,
      user_id,
      active_tenant_id,
      active_membership_id,
      refresh_token_hash,
      csrf_secret_hash,
      ip_address,
      user_agent,
      last_active_at,
      idle_expires_at,
      expires_at
    )
    VALUES (
      v_family_id,
      v_new_user.id,
      v_inv.tenant_id,
      v_membership_id,
      p_refresh_token_hash,
      p_csrf_secret_hash,
      p_ip_address,
      p_user_agent,
      NOW(),
      v_idle_exp,
      v_abs_exp
    )
    RETURNING id INTO v_session_id;

    INSERT INTO public.auth_refresh_token_history (
      session_id,
      family_id,
      user_id,
      token_hash,
      generation,
      issued_at
    )
    VALUES (
      v_session_id,
      v_family_id,
      v_new_user.id,
      p_refresh_token_hash,
      1,
      NOW()
    );
  END IF;

  INSERT INTO public.tenant_audit_logs (
    tenant_id,
    event_type,
    resource_type,
    resource_id,
    outcome,
    actor_plane,
    actor_user_id,
    actor_membership_id,
    before_state,
    after_state,
    metadata,
    correlation_id,
    ip_address,
    user_agent
  )
  VALUES (
    v_inv.tenant_id,
    'TENANT_INVITATION_ACCEPTED',
    'INVITATION',
    v_inv.id,
    'SUCCESS',
    'USER_ONBOARDING',
    v_new_user.id,
    v_membership_id,
    jsonb_build_object('status', 'PENDING'),
    jsonb_build_object('status', 'ACCEPTED', 'membershipId', v_membership_id, 'targetRoleId', v_inv.target_role_id),
    jsonb_build_object(
      'invitedByUserId', v_inv.invited_by_user_id,
      'membershipType', v_inv.membership_type,
      'registeredNewUser', TRUE
    ),
    p_correlation_id,
    p_ip_address,
    p_user_agent
  )
  RETURNING id INTO v_tenant_audit_id;

  INSERT INTO public.auth_audit_logs (
    event_type,
    outcome,
    actor_user_id,
    target_user_id,
    tenant_id,
    session_id,
    correlation_id,
    ip_address,
    user_agent,
    metadata
  )
  VALUES (
    'AUTH_USER_REGISTERED_VIA_INVITATION',
    'SUCCESS',
    v_new_user.id,
    v_new_user.id,
    v_inv.tenant_id,
    v_session_id,
    p_correlation_id,
    p_ip_address,
    p_user_agent,
    jsonb_build_object(
      'invitationId', v_inv.id,
      'membershipId', v_membership_id,
      'invitedByUserId', v_inv.invited_by_user_id
    )
  )
  RETURNING id INTO v_auth_audit_id;

  RETURN QUERY
  SELECT
    v_new_user.id,
    v_new_user.email::text,
    v_new_user.full_name,
    v_inv.id,
    v_inv.tenant_id,
    v_tenant.slug::text,
    v_tenant.display_name,
    v_membership_id,
    v_inv.membership_type,
    v_inv.target_role_id,
    v_session_id,
    v_family_id,
    v_tenant_audit_id,
    v_auth_audit_id;
END;
$$;

ALTER FUNCTION public.fn_invitation_accept_new_user(
  CHAR, TEXT, VARCHAR, VARCHAR, CHAR, CHAR, INTEGER, INTEGER, UUID, INET, VARCHAR
) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_invitation_accept_new_user(
  CHAR, TEXT, VARCHAR, VARCHAR, CHAR, CHAR, INTEGER, INTEGER, UUID, INET, VARCHAR
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_invitation_accept_new_user(
  CHAR, TEXT, VARCHAR, VARCHAR, CHAR, CHAR, INTEGER, INTEGER, UUID, INET, VARCHAR
) TO ft360_app;

-- 6G. Authenticated Recipient Invitation Decline (`4D-EX-08`, USER_ONBOARDING Dual Audit)
CREATE OR REPLACE FUNCTION public.fn_invitation_decline(
  p_token_hash CHAR(64),
  p_reason VARCHAR(500) DEFAULT NULL,
  p_correlation_id UUID DEFAULT NULL,
  p_ip_address INET DEFAULT NULL,
  p_user_agent VARCHAR(512) DEFAULT NULL
)
RETURNS TABLE (
  invitation_id UUID,
  tenant_id UUID,
  status VARCHAR(24),
  declined_at TIMESTAMPTZ,
  tenant_audit_log_id UUID,
  auth_audit_log_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_uid UUID := public.app_current_user_id();
  v_current_tid UUID := public.app_current_tenant_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_user public.users%ROWTYPE;
  v_inv public.tenant_invitations%ROWTYPE;
  v_tenant_status VARCHAR(24);
  v_reason VARCHAR(500) := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_tenant_audit_id UUID;
  v_auth_audit_id UUID;
BEGIN
  IF v_current_tid IS NOT NULL OR v_is_super OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED: authenticated recipient user context required to decline invitation'
      USING ERRCODE = '42501';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVITATION_INVALID_OR_EXPIRED: invitation token is invalid or has expired'
      USING ERRCODE = '22023';
  END IF;

  IF p_correlation_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: correlation_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT u.*
    INTO v_user
    FROM public.users u
   WHERE u.id = v_current_uid
   FOR SHARE;

  IF NOT FOUND OR v_user.is_platform_super_admin = TRUE THEN
    RAISE EXCEPTION 'USER_ACCOUNT_INACTIVE: invalid user context'
      USING ERRCODE = '42501';
  END IF;

  IF v_user.status <> 'ACTIVE' OR v_user.email_verified IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'EMAIL_NOT_VERIFIED: active verified recipient account required to decline invitation'
      USING ERRCODE = '42501';
  END IF;

  SELECT ti.*
    INTO v_inv
    FROM public.tenant_invitations ti
   WHERE ti.token_hash = p_token_hash
   FOR UPDATE;

  IF NOT FOUND OR v_inv.status <> 'PENDING' OR v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'INVITATION_INVALID_OR_EXPIRED: invitation token is invalid or has expired'
      USING ERRCODE = '22023';
  END IF;

  IF v_inv.invited_by_user_id IS NOT NULL AND v_inv.invited_by_user_id = v_user.id THEN
    RAISE EXCEPTION 'CANNOT_DECLINE_OWN_INVITATION: initiating user must revoke rather than decline'
      USING ERRCODE = '42501';
  END IF;

  IF lower(btrim(v_user.email::text)) <> lower(btrim(v_inv.invited_email::text)) THEN
    RAISE EXCEPTION 'INVITATION_EMAIL_MISMATCH: authenticated email does not match invited email'
      USING ERRCODE = '42501';
  END IF;

  SELECT t.status
    INTO v_tenant_status
    FROM public.tenants t
   WHERE t.id = v_inv.tenant_id
   FOR UPDATE;

  IF NOT FOUND OR v_tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_SUSPENDED_OR_INACTIVE: organization status is %', COALESCE(v_tenant_status, 'NOT_FOUND')
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.tenant_invitations ti
     SET status = 'DECLINED',
         declined_at = NOW(),
         declined_by_user_id = v_user.id,
         declined_reason = v_reason
   WHERE ti.id = v_inv.id
   RETURNING * INTO v_inv;

  UPDATE public.auth_email_outbox o
     SET status = 'EXPIRED',
         encrypted_action_token = NULL,
         last_error_code = 'INVITATION_DECLINED',
         last_error_redacted = 'Invitation declined by recipient.'
   WHERE o.tenant_id = v_inv.tenant_id
     AND o.invitation_id = v_inv.id
     AND o.status IN ('PENDING', 'FAILED_RETRYABLE');

  INSERT INTO public.tenant_audit_logs (
    tenant_id,
    event_type,
    resource_type,
    resource_id,
    outcome,
    actor_plane,
    actor_user_id,
    actor_membership_id,
    reason,
    before_state,
    after_state,
    metadata,
    correlation_id,
    ip_address,
    user_agent
  )
  VALUES (
    v_inv.tenant_id,
    'TENANT_INVITATION_DECLINED',
    'INVITATION',
    v_inv.id,
    'SUCCESS',
    'USER_ONBOARDING',
    v_user.id,
    NULL,
    v_reason,
    jsonb_build_object('status', 'PENDING'),
    jsonb_build_object('status', 'DECLINED', 'declinedAt', v_inv.declined_at),
    jsonb_build_object('invitedEmailMasked', public.fn_mask_email(v_inv.invited_email::text)),
    p_correlation_id,
    p_ip_address,
    p_user_agent
  )
  RETURNING id INTO v_tenant_audit_id;

  INSERT INTO public.auth_audit_logs (
    event_type,
    outcome,
    actor_user_id,
    target_user_id,
    tenant_id,
    session_id,
    correlation_id,
    ip_address,
    user_agent,
    metadata
  )
  VALUES (
    'TENANT_INVITATION_DECLINED',
    'SUCCESS',
    v_user.id,
    v_user.id,
    v_inv.tenant_id,
    NULL,
    p_correlation_id,
    p_ip_address,
    p_user_agent,
    jsonb_build_object(
      'invitationId', v_inv.id,
      'reason', v_reason
    )
  )
  RETURNING id INTO v_auth_audit_id;

  RETURN QUERY
  SELECT
    v_inv.id,
    v_inv.tenant_id,
    v_inv.status,
    v_inv.declined_at,
    v_tenant_audit_id,
    v_auth_audit_id;
END;
$$;

ALTER FUNCTION public.fn_invitation_decline(
  CHAR, VARCHAR, UUID, INET, VARCHAR
) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_invitation_decline(
  CHAR, VARCHAR, UUID, INET, VARCHAR
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_invitation_decline(
  CHAR, VARCHAR, UUID, INET, VARCHAR
) TO ft360_app;

-- 6H. Stale Pending Invitation Expiry Sweeper
CREATE OR REPLACE FUNCTION public.fn_tenant_expire_stale_invitations(
  p_tenant_id UUID DEFAULT NULL,
  p_batch_size INTEGER DEFAULT 100
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_limit INTEGER := GREATEST(1, LEAST(500, COALESCE(p_batch_size, 100)));
  v_expired_count INTEGER := 0;
BEGIN
  IF p_tenant_id IS NOT NULL THEN
    IF session_user <> 'ft360_migrator'
       AND NOT v_is_super
       AND (v_current_tid IS NULL OR v_current_tid <> p_tenant_id OR v_current_uid IS NULL OR NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:invitations:manage')) THEN
      RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: authorized tenant context required'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF session_user <> 'ft360_migrator' AND NOT v_is_super THEN
      RAISE EXCEPTION 'PLATFORM_ADMIN_REQUIRED: global invitation expiry sweep restricted to platform or migrator context'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  WITH target_rows AS (
    SELECT ti.id, ti.tenant_id
      FROM public.tenant_invitations ti
     WHERE ti.status = 'PENDING'
       AND ti.expires_at <= NOW()
       AND (p_tenant_id IS NULL OR ti.tenant_id = p_tenant_id)
     ORDER BY ti.expires_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  ),
  upd AS (
    UPDATE public.tenant_invitations ti
       SET status = 'EXPIRED'
      FROM target_rows tr
     WHERE ti.id = tr.id
     RETURNING ti.id, ti.tenant_id
  ),
  wiped AS (
    UPDATE public.auth_email_outbox o
       SET status = 'EXPIRED',
           encrypted_action_token = NULL,
           last_error_code = 'INVITATION_EXPIRED'
      FROM upd
     WHERE o.tenant_id = upd.tenant_id
       AND o.invitation_id = upd.id
       AND o.status IN ('PENDING', 'FAILED_RETRYABLE')
  )
  SELECT COUNT(*)::integer INTO v_expired_count FROM upd;

  RETURN COALESCE(v_expired_count, 0);
END;
$$;

ALTER FUNCTION public.fn_tenant_expire_stale_invitations(UUID, INTEGER) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_tenant_expire_stale_invitations(UUID, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_expire_stale_invitations(UUID, INTEGER) TO ft360_app;

-- -----------------------------------------------------------------------------
-- 7. SESSION LIFECYCLE VALIDATION HARDENING (LAYER 2 PG TENANT & MEMBERSHIP CHECK)
-- -----------------------------------------------------------------------------
-- Preserves all 12 existing columns returned to `AuthRepository.validateSessionInDb`
-- while joining `public.tenants` and `public.tenant_memberships` to expose
-- authoritative `active_tenant_status` and `active_membership_status` in PostgreSQL.
DROP FUNCTION IF EXISTS public.fn_auth_validate_session(UUID, CHAR);

CREATE FUNCTION public.fn_auth_validate_session(
  p_session_id UUID,
  p_candidate_csrf_hash CHAR(64) DEFAULT NULL
)
RETURNS TABLE (
  session_id UUID,
  family_id UUID,
  user_id UUID,
  active_tenant_id UUID,
  active_membership_id UUID,
  idle_expires_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  user_status VARCHAR(24),
  user_email_verified BOOLEAN,
  is_platform_super_admin BOOLEAN,
  csrf_valid BOOLEAN,
  active_tenant_status VARCHAR(24),
  active_membership_status VARCHAR(24)
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_owner_uid UUID;
BEGIN
  IF public.app_current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'fn_auth_validate_session cannot be invoked inside a tenant transaction'
      USING ERRCODE = '42501';
  END IF;

  IF v_current_uid IS NULL THEN
    RAISE EXCEPTION 'fn_auth_validate_session requires verified app.current_user_id context'
      USING ERRCODE = '42501';
  END IF;

  IF v_is_super THEN
    IF NOT EXISTS (
      SELECT 1
        FROM public.users admin_u
       WHERE admin_u.id = v_current_uid
         AND admin_u.is_platform_super_admin = TRUE
         AND admin_u.status = 'ACTIVE'
    ) THEN
      RAISE EXCEPTION 'Platform Super Admin context could not be verified'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT s_chk.user_id
      INTO v_owner_uid
      FROM public.auth_sessions s_chk
     WHERE s_chk.id = p_session_id;

    IF v_owner_uid IS NOT NULL AND v_owner_uid <> v_current_uid THEN
      RAISE EXCEPTION 'Cross-user session validation is forbidden'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    s.id AS session_id,
    s.family_id,
    s.user_id,
    s.active_tenant_id,
    s.active_membership_id,
    s.idle_expires_at,
    s.expires_at,
    s.revoked_at,
    u.status AS user_status,
    u.email_verified AS user_email_verified,
    u.is_platform_super_admin,
    (p_candidate_csrf_hash IS NOT NULL AND s.csrf_secret_hash = p_candidate_csrf_hash) AS csrf_valid,
    t.status AS active_tenant_status,
    tm.status AS active_membership_status
  FROM public.auth_sessions s
  INNER JOIN public.users u ON u.id = s.user_id
  LEFT JOIN public.tenants t ON t.id = s.active_tenant_id
  LEFT JOIN public.tenant_memberships tm
    ON tm.tenant_id = s.active_tenant_id
   AND tm.id = s.active_membership_id
   AND tm.user_id = s.user_id
  WHERE s.id = p_session_id
    AND (v_is_super OR s.user_id = v_current_uid);
END;
$$;

ALTER FUNCTION public.fn_auth_validate_session(UUID, CHAR) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_auth_validate_session(UUID, CHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_auth_validate_session(UUID, CHAR) TO ft360_app;
