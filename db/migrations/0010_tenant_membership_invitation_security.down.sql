-- =============================================================================
-- Migration: 0010_tenant_membership_invitation_security (DOWN)
-- Purpose:
--   Safely rolls back Migration 0010 routines, triggers, FK changes, session
--   validation signature, and `DECLINED` invitation columns, restoring 0004/0006/
--   0007/0008 definitions cleanly.
-- Rollback Limitation Note:
--   Any `DECLINED` rows in `public.tenant_invitations` cannot remain under the
--   0008 `chk_ti_status` constraint; prior to restoring `chk_ti_status`, any
--   `DECLINED` rows are preserved by converting status to `REVOKED` with
--   `revoked_reason = COALESCE(declined_reason, 'ROLLED_BACK_FROM_DECLINED')`.
-- =============================================================================

-- 1. Restore Migration 0006 `fn_auth_validate_session` (12-column signature)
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
  csrf_valid BOOLEAN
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
    (p_candidate_csrf_hash IS NOT NULL AND s.csrf_secret_hash = p_candidate_csrf_hash) AS csrf_valid
  FROM public.auth_sessions s
  INNER JOIN public.users u ON u.id = s.user_id
  WHERE s.id = p_session_id
    AND (v_is_super OR s.user_id = v_current_uid);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_auth_validate_session(UUID, CHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_auth_validate_session(UUID, CHAR) TO ft360_app;

-- 2. Drop Stage 4D-00 SECURITY DEFINER workspace, membership, and invitation routines
DROP FUNCTION IF EXISTS public.fn_tenant_expire_stale_invitations(UUID, INTEGER);
DROP FUNCTION IF EXISTS public.fn_invitation_decline(CHAR, VARCHAR, UUID, INET, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_invitation_accept_new_user(CHAR, TEXT, VARCHAR, VARCHAR, CHAR, CHAR, INTEGER, INTEGER, UUID, INET, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_invitation_accept_existing_user(CHAR, UUID, UUID, INET, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_invitation_list_for_authenticated_user();
DROP FUNCTION IF EXISTS public.fn_invitation_preview_by_token(CHAR);
DROP FUNCTION IF EXISTS public.fn_tenant_revoke_invitation(UUID, UUID, VARCHAR, UUID, INET, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_tenant_issue_or_resend_invitation(UUID, CITEXT, VARCHAR, UUID, VARCHAR, CHAR, UUID, INTEGER, UUID, INET, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_tenant_replace_member_roles(UUID, UUID, UUID[], VARCHAR, UUID, INET, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_tenant_transition_member_status(UUID, UUID, VARCHAR, VARCHAR, UUID, INET, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_tenant_get_workspace_member_detail(UUID, UUID);
DROP FUNCTION IF EXISTS public.fn_tenant_list_workspace_members(UUID, VARCHAR, UUID, VARCHAR, TEXT, TIMESTAMPTZ, UUID, INTEGER);

-- 3. Restore 0007 `trigger_protect_membership_immutability` (`BEFORE INSERT OR UPDATE`)
DROP TRIGGER trg_tenant_memberships_immutability ON public.tenant_memberships;

CREATE OR REPLACE FUNCTION public.trigger_protect_membership_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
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

CREATE TRIGGER trg_tenant_memberships_immutability
  BEFORE INSERT OR UPDATE ON public.tenant_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_protect_membership_immutability();

-- 4. Restore 0008 admin triggers & drop Stage 4D role_permissions / assignment escalation triggers
DROP TRIGGER IF EXISTS trg_role_permissions_prevent_last_admin_removal ON public.role_permissions;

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
BEGIN
  IF TG_TABLE_NAME = 'user_role_assignments' THEN
    IF TG_OP = 'UPDATE'
       AND NEW.tenant_id = OLD.tenant_id
       AND NEW.membership_id = OLD.membership_id
       AND NEW.role_id = OLD.role_id THEN
      RETURN NEW;
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM public.roles r
       WHERE r.tenant_id = OLD.tenant_id
         AND r.id = OLD.role_id
         AND r.slug = 'tenant_admin'::citext
    )
    INTO v_affects_admin;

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
           AND r.slug = 'tenant_admin'::citext
      );
    ELSE
      SELECT EXISTS (
        SELECT 1
          FROM public.user_role_assignments ura
          INNER JOIN public.roles r
            ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
         WHERE ura.tenant_id = OLD.tenant_id
           AND ura.membership_id = OLD.id
           AND r.slug = 'tenant_admin'::citext
      )
      INTO v_affects_admin;
    END IF;
  END IF;

  IF NOT v_affects_admin THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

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

  SELECT COUNT(*)
    INTO v_remaining_admins
    FROM public.user_role_assignments ura
    INNER JOIN public.roles r
      ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
    INNER JOIN public.tenant_memberships tm
      ON tm.tenant_id = ura.tenant_id AND tm.id = ura.membership_id
   WHERE ura.tenant_id = v_tenant_id
     AND r.slug = 'tenant_admin'::citext
     AND tm.status = 'ACTIVE'
     AND tm.membership_type = 'INTERNAL';

  IF v_remaining_admins < 1 THEN
    RAISE EXCEPTION 'LAST_TENANT_ADMIN_PROTECTED: operational tenant (%) must retain at least one active INTERNAL tenant_admin', v_tenant_id
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ura_guard_role_assignment_escalation ON public.user_role_assignments;
DROP FUNCTION IF EXISTS public.trigger_guard_role_assignment_escalation();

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
    SELECT EXISTS (
      SELECT 1
        FROM public.roles r
       WHERE r.tenant_id = NEW.tenant_id
         AND r.id = NEW.role_id
         AND r.slug = 'tenant_admin'::citext
    )
    INTO v_is_admin_role;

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
        RAISE EXCEPTION 'INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN: external (%) memberships cannot hold tenant_admin', v_member_type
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
          INNER JOIN public.roles r
            ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
         WHERE ura.tenant_id = NEW.tenant_id
           AND ura.membership_id = NEW.id
           AND r.slug = 'tenant_admin'::citext
      ) THEN
        RAISE EXCEPTION 'INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN: cannot change a tenant_admin holder to %', NEW.membership_type
          USING ERRCODE = '42501';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_role_permissions_protect_system_and_custom ON public.role_permissions;
DROP FUNCTION IF EXISTS public.trigger_protect_role_permissions();

-- Restore 0004 `trigger_protect_system_roles`
DROP TRIGGER trg_roles_protect_system_roles ON public.roles;

CREATE OR REPLACE FUNCTION public.trigger_protect_system_roles()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system_role = TRUE
       AND current_user <> 'ft360_migrator'
       AND NOT public.app_is_super_admin() THEN
      RAISE EXCEPTION 'Protected system roles cannot be deleted by tenant transactions'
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
       OR (OLD.is_system_role = TRUE AND NEW.slug IS DISTINCT FROM OLD.slug) THEN
      RAISE EXCEPTION 'Protected system role flags and slugs cannot be mutated by tenant transactions'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_roles_protect_system_roles
  BEFORE UPDATE OR DELETE ON public.roles
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_protect_system_roles();

-- 5. Drop internal helper functions
DROP FUNCTION IF EXISTS public.fn_actor_has_permission(UUID, UUID, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_role_is_protected_admin(UUID, UUID);
DROP FUNCTION IF EXISTS public.fn_mask_email(TEXT);

-- 6. Restore 0004/0008 `ON DELETE CASCADE` on `fk_ura_tenant_role` & `fk_ti_target_role`
DROP TRIGGER IF EXISTS trg_roles_z_prevent_delete_in_use ON public.roles;
DROP TRIGGER IF EXISTS trg_roles_prevent_delete_in_use ON public.roles;
DROP FUNCTION IF EXISTS public.trigger_prevent_role_delete_in_use();

ALTER TABLE public.tenant_invitations
  DROP CONSTRAINT fk_ti_target_role;

ALTER TABLE public.tenant_invitations
  ADD CONSTRAINT fk_ti_target_role
    FOREIGN KEY (tenant_id, target_role_id)
    REFERENCES public.roles(tenant_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.user_role_assignments
  DROP CONSTRAINT fk_ura_tenant_role;

ALTER TABLE public.user_role_assignments
  ADD CONSTRAINT fk_ura_tenant_role
    FOREIGN KEY (tenant_id, role_id)
    REFERENCES public.roles(tenant_id, id)
    ON DELETE CASCADE;

-- 7. Remove decline lifecycle columns, index, and constraints on `public.tenant_invitations`
REVOKE SELECT (
  declined_at,
  declined_by_user_id,
  declined_reason
) ON public.tenant_invitations FROM ft360_app;

DROP INDEX IF EXISTS public.idx_ti_pending_expires;

UPDATE public.tenant_invitations
   SET status = 'REVOKED',
       revoked_at = COALESCE(revoked_at, declined_at, NOW()),
       revoked_by_user_id = COALESCE(revoked_by_user_id, declined_by_user_id),
       revoked_reason = COALESCE(declined_reason, 'ROLLED_BACK_FROM_DECLINED')
 WHERE status = 'DECLINED';

ALTER TABLE public.tenant_invitations
  DROP CONSTRAINT chk_ti_declined_reason_nonempty,
  DROP CONSTRAINT chk_ti_declined_initiator_distinct,
  DROP CONSTRAINT chk_ti_declined_integrity,
  DROP CONSTRAINT chk_ti_pending_recipient_unbound,
  DROP CONSTRAINT chk_ti_status,
  DROP CONSTRAINT fk_ti_declined_by_user;

ALTER TABLE public.tenant_invitations
  DROP COLUMN declined_reason,
  DROP COLUMN declined_by_user_id,
  DROP COLUMN declined_at;

ALTER TABLE public.tenant_invitations
  ADD CONSTRAINT chk_ti_status CHECK (
    status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED')
  ),
  ADD CONSTRAINT chk_ti_pending_recipient_unbound CHECK (
    status <> 'PENDING'
    OR (
      accepted_by_user_id IS NULL
      AND accepted_membership_id IS NULL
      AND accepted_at IS NULL
    )
  );
