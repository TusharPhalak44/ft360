import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';

export interface CreatePlatformTenantInput {
  name: string;
  slug: string;
  adminName: string;
  adminEmail: string;
  planCode?: string;
  moduleKeys?: string[];
  trialDays?: number;
}

@Injectable()
export class PlatformTenantsService {
  constructor(private readonly txManager: TenantTransactionManager) {}

  async getPlatformSummary(actorUserId: string) {
    return this.txManager.withPlatformAdminTransaction(actorUserId, async (tx) => {
      const [tenants, users, subs, modules] = await Promise.all([
        tx.query<{ total: number; active: number; suspended: number }>(
          `SELECT
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
             COUNT(*) FILTER (WHERE status = 'SUSPENDED')::int AS suspended
           FROM public.tenants`,
        ),
        tx.query<{ total: number }>(`SELECT COUNT(*)::int AS total FROM public.users`),
        tx.query<{ active: number; trialing: number }>(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
             COUNT(*) FILTER (WHERE status = 'TRIALING')::int AS trialing
           FROM public.subscriptions`,
        ),
        tx.query<{ module_key: string; count: number }>(
          `SELECT mc.module_key, COUNT(DISTINCT si.subscription_id)::int AS count
             FROM public.subscription_items si
             JOIN public.module_catalog mc ON mc.id = si.module_id
            WHERE si.status IN ('ACTIVE', 'TRIALING')
            GROUP BY mc.module_key
            ORDER BY count DESC`,
        ),
      ]);
      return {
        tenants: tenants.rows[0] ?? { total: 0, active: 0, suspended: 0 },
        totalUsers: users.rows[0]?.total ?? 0,
        subscriptions: subs.rows[0] ?? { active: 0, trialing: 0 },
        moduleAdoption: modules.rows,
      };
    });
  }

  async listTenants(actorUserId: string, search?: string, status?: string) {
    return this.txManager.withPlatformAdminTransaction(actorUserId, async (tx) => {
      const params: unknown[] = [];
      const clauses: string[] = [];
      if (search && search.trim()) {
        params.push(`%${search.trim().toLowerCase()}%`);
        clauses.push(`(LOWER(t.display_name) LIKE $${params.length} OR LOWER(t.slug) LIKE $${params.length})`);
      }
      if (status && status.trim()) {
        params.push(status.trim().toUpperCase());
        clauses.push(`t.status = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await tx.query(
        `SELECT t.id, t.display_name AS "displayName", t.legal_name AS "legalName",
                t.slug, t.status, t.created_at AS "createdAt",
                (SELECT COUNT(*)::int FROM public.tenant_memberships tm WHERE tm.tenant_id = t.id AND tm.status = 'ACTIVE') AS "memberCount",
                (SELECT ts.status FROM public.subscriptions ts WHERE ts.tenant_id = t.id ORDER BY ts.created_at DESC LIMIT 1) AS "subscriptionStatus"
           FROM public.tenants t
           ${where}
          ORDER BY t.created_at DESC
          LIMIT 100`,
        params,
      );
      return res.rows;
    });
  }

  async createTenant(actorUserId: string, input: CreatePlatformTenantInput) {
    const slug = input.slug.trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(slug)) {
      throw new BadRequestException({
        code: 'INVALID_SLUG',
        message: 'Slug must contain only lowercase letters, numbers, and hyphens.',
      });
    }
    const { tenant, adminUserId } = await this.txManager.withPlatformAdminTransaction(
      actorUserId,
      async (tx) => {
        const existing = await tx.query<{ id: string }>(
          `SELECT id FROM public.tenants WHERE slug = $1`,
          [slug],
        );
        if (existing.rows.length > 0) {
          throw new ConflictException({
            code: 'TENANT_SLUG_EXISTS',
            message: `Organization slug "${slug}" is already in use.`,
          });
        }

        const tenantRes = await tx.query<{ id: string; slug: string; display_name: string }>(
          `INSERT INTO public.tenants (legal_name, display_name, slug, status)
           VALUES ($1, $1, $2, 'ACTIVE')
           RETURNING id, slug, display_name`,
          [input.name.trim(), slug],
        );
        const createdTenant = tenantRes.rows[0];

        const adminEmail = input.adminEmail.trim().toLowerCase();
        let userRes = await tx.query<{ id: string }>(
          `SELECT id FROM public.users WHERE email = $1`,
          [adminEmail],
        );
        if (userRes.rows.length === 0) {
          const tempHash = await argon2.hash(randomBytes(24).toString('hex'));
          userRes = await tx.query<{ id: string }>(
            `INSERT INTO public.users (email, password_hash, full_name, status, is_platform_super_admin, email_verified)
             VALUES ($1, $2, $3, 'ACTIVE', FALSE, FALSE)
             RETURNING id`,
            [adminEmail, tempHash, input.adminName.trim()],
          );
        }
        return { tenant: createdTenant, adminUserId: userRes.rows[0].id };
      },
    );

    return this.txManager.withPlatformAdminTransaction(
      actorUserId,
      async (tx) => {

      const memRes = await tx.query<{ id: string }>(
        `INSERT INTO public.tenant_memberships (tenant_id, user_id, status, is_primary_owner)
         VALUES ($1, $2, 'ACTIVE', TRUE)
         RETURNING id`,
        [tenant.id, adminUserId],
      );
      const membershipId = memRes.rows[0].id;

      const roleRes = await tx.query<{ id: string }>(
        `INSERT INTO public.roles (tenant_id, name, slug, description)
         VALUES ($1, 'Owner', 'owner', 'Primary organization owner')
         RETURNING id`,
        [tenant.id],
      );
      const roleId = roleRes.rows[0].id;
      await tx.query(
        `INSERT INTO public.role_permissions (tenant_id, role_id, permission_id)
         SELECT $1, $2, id FROM public.permissions WHERE code LIKE 'tenant:%'
         ON CONFLICT DO NOTHING`,
        [tenant.id, roleId],
      );
      await tx.query(
        `INSERT INTO public.user_role_assignments (tenant_id, membership_id, role_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [tenant.id, membershipId, roleId],
      );

      if (input.planCode) {
        const planRes = await tx.query<{ id: string; default_seat_limit: number | null }>(
          `SELECT id, default_seat_limit FROM public.plans WHERE plan_code = $1 AND is_active = TRUE LIMIT 1`,
          [input.planCode],
        );
        if (planRes.rows.length > 0) {
          const plan = planRes.rows[0];
          const trialDays = input.trialDays ?? 0;
          const status = trialDays > 0 ? 'TRIALING' : 'ACTIVE';
          const subRes = await tx.query<{ id: string }>(
            `INSERT INTO public.subscriptions
               (tenant_id, plan_id, status, current_period_start, current_period_end, trial_ends_at)
             VALUES ($1, $2, $3, NOW(), NOW() + INTERVAL '30 days',
               CASE WHEN $4 > 0 THEN NOW() + ($4 || ' days')::interval ELSE NULL END)
             RETURNING id`,
            [tenant.id, plan.id, status, trialDays],
          );
          const subId = subRes.rows[0].id;
          const moduleKeys = input.moduleKeys?.length ? input.moduleKeys : [];
          if (moduleKeys.length > 0) {
            await tx.query(
              `INSERT INTO public.subscription_items (tenant_id, subscription_id, module_id, status, seat_limit)
               SELECT $1, $2, id, $3, $4 FROM public.module_catalog WHERE module_key = ANY($5::text[])`,
              [tenant.id, subId, status, plan.default_seat_limit ?? 10, moduleKeys],
            );
          }
        }
      }

      return { tenantId: tenant.id, slug: tenant.slug, displayName: tenant.display_name, adminUserId };
    },
    tenant.id,
  );
  }

  async updateTenantStatus(actorUserId: string, tenantId: string, status: 'ACTIVE' | 'SUSPENDED') {
    return this.txManager.withPlatformAdminTransaction(actorUserId, async (tx) => {
      const res = await tx.query<{ id: string; status: string }>(
        `UPDATE public.tenants SET status = $2, updated_at = NOW() WHERE id = $1::uuid RETURNING id, status`,
        [tenantId, status],
      );
      if (res.rows.length === 0) {
        throw new NotFoundException({ code: 'TENANT_NOT_FOUND', message: 'Tenant not found.' });
      }
      return res.rows[0];
    });
  }

  async listUsers(actorUserId: string) {
    return this.txManager.withPlatformAdminTransaction(actorUserId, async (tx) => {
      const res = await tx.query(
        `SELECT id, email, full_name AS "fullName", status,
                is_platform_super_admin AS "isPlatformSuperAdmin",
                email_verified AS "emailVerified", created_at AS "createdAt"
           FROM public.users
          ORDER BY created_at DESC
          LIMIT 100`,
      );
      return res.rows;
    });
  }

  async listSubscriptions(actorUserId: string) {
    return this.txManager.withPlatformAdminTransaction(actorUserId, async (tx) => {
      const res = await tx.query(
        `SELECT ts.id, ts.tenant_id AS "tenantId", t.display_name AS "tenantName", t.slug AS "tenantSlug",
                p.plan_code AS "planCode", p.name AS "planName", ts.status,
                ts.current_period_end AS "currentPeriodEnd", ts.trial_ends_at AS "trialEndsAt"
           FROM public.subscriptions ts
           JOIN public.tenants t ON t.id = ts.tenant_id
           LEFT JOIN public.plans p ON p.id = ts.plan_id
          ORDER BY ts.created_at DESC
          LIMIT 100`,
      );
      return res.rows;
    });
  }
}
