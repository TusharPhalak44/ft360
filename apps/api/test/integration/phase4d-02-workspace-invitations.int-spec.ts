import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type {
  AcceptExistingInvitationResponsePayload,
  AcceptNewUserInvitationResponsePayload,
  ApiSuccessResponse,
  AuthenticatedPendingInvitationItem,
  InvitationPreviewPayload,
  IssueInvitationResponsePayload,
  RoleEntity,
  TenantEntity,
  TenantInvitationDetailPayload,
  TenantInvitationPagePayload,
} from '@ft360/shared-types';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { RedisService } from '../../src/cache/redis.service';
import { APP_CONFIG, loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { AuthMailOutboxService, type DevOutboxPreviewMessage } from '../../src/modules/auth/auth-mail-outbox.service';
import { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';

const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d402';

function parseSetCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const arr = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : typeof setCookieHeader === 'string'
      ? [setCookieHeader]
      : [];
  const map: Record<string, string> = {};
  for (const raw of arr) {
    const first = raw.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      map[first.slice(0, eq).trim()] = decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return map;
}

function buildCookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

jest.setTimeout(60000);

describe('Phase 4 Stage 4D-02 — Workspace Invitations & Mail Outbox Integration Suite', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let redisService: RedisService;
  let passwordHashService: PasswordHashService;
  let rbacRepo: RbacRepository;
  let mailOutbox: AuthMailOutboxService;

  const USER_PW = 'Stage4D02#Secure2026!';

  let alphaAdminEmail: string;
  let alphaMemberEmail: string;
  let existingInviteeEmail: string;
  let betaOwnerEmail: string;
  let suffix: string;

  let tenantAlpha: TenantEntity;
  let tenantBeta: TenantEntity;

  let alphaAdminRole: RoleEntity;
  let alphaMemberRole: RoleEntity;
  let betaAdminRole: RoleEntity;

  interface RedisTestClient {
    status: string;
    keys(pattern: string): Promise<string[]>;
    del(...keys: string[]): Promise<number>;
    once(event: string, listener: (...args: unknown[]) => void): void;
    removeListener(event: string, listener: (...args: unknown[]) => void): void;
  }

  async function waitForRedisReady(client: RedisTestClient): Promise<void> {
    if (client.status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      if (client.status === 'ready') return resolve();
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Redis failed to reach ready state (current: ${client.status})`));
      }, 5000);
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = (err: unknown) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        clearTimeout(timer);
        client.removeListener('ready', onReady);
        client.removeListener('error', onError);
      };
      client.once('ready', onReady);
      client.once('error', onError);
    });
  }

  async function loginUser(
    email: string,
    tenantId?: string,
  ): Promise<{ jar: Record<string, string>; csrf: string }> {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Correlation-Id', CORR_ID)
      .send({ email, password: USER_PW })
      .expect(200);

    let jar = parseSetCookies(loginRes.headers['set-cookie']);
    if (tenantId) {
      const selRes = await request(app.getHttpServer())
        .post('/api/v1/auth/select-organization')
        .set('Cookie', buildCookieHeader(jar))
        .set('X-CSRF-Token', jar.ft360_csrf)
        .set('X-Correlation-Id', CORR_ID)
        .send({ targetOrganizationId: tenantId })
        .expect(200);
      jar = { ...jar, ...parseSetCookies(selRes.headers['set-cookie']) };
    }
    return { jar, csrf: jar.ft360_csrf };
  }

  async function fetchDevInviteToken(email: string): Promise<DevOutboxPreviewMessage> {
    const res = await request(app.getHttpServer())
      .get(`/api/v1/auth/dev-outbox?kind=TENANT_INVITATION&email=${encodeURIComponent(email)}`)
      .expect(200);
    return (res.body as ApiSuccessResponse<DevOutboxPreviewMessage>).data;
  }

  beforeAll(async () => {
    const baseConfig = loadAppConfig();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue({
        ...baseConfig,
        auth: {
          ...baseConfig.auth,
          devOutboxEnabled: true,
          rateLimitIpBurstMax: 100,
          mail: {
            ...baseConfig.auth.mail,
            provider: 'sandbox',
            pollIntervalMs: 0,
          },
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureNestApp(app);
    await app.init();

    config = moduleRef.get<AppEnvConfig>(APP_CONFIG);
    redisService = moduleRef.get(RedisService);
    passwordHashService = moduleRef.get(PasswordHashService);
    rbacRepo = moduleRef.get(RbacRepository);
    mailOutbox = moduleRef.get(AuthMailOutboxService);
    void moduleRef.get(TenantTransactionManager);

    const rClient = (redisService as unknown as { client: RedisTestClient }).client;
    await waitForRedisReady(rClient);
    const rlKeys = await rClient.keys('ft360:auth:rl*');
    if (rlKeys.length > 0) await rClient.del(...rlKeys.map((k) => k.replace(/^ft360:/, '')));

    suffix = Date.now().toString(36);
    alphaAdminEmail = `4d02-admin-${suffix}@example.com`;
    alphaMemberEmail = `4d02-member-${suffix}@example.com`;
    existingInviteeEmail = `4d02-existing-${suffix}@example.com`;
    betaOwnerEmail = `4d02-beta-${suffix}@example.com`;

    const pwHash = await passwordHashService.hashPassword(USER_PW);
    const migPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      const client = await migPool.connect();
      try {
        await client.query('BEGIN');

        const insertUser = async (email: string, fullName: string): Promise<string> => {
          const r = await client.query<{ id: string }>(
            `INSERT INTO public.users (email, password_hash, full_name, status, is_platform_super_admin, email_verified)
             VALUES ($1, $2, $3, 'ACTIVE', FALSE, TRUE)
             RETURNING id`,
            [email, pwHash, fullName],
          );
          return r.rows[0].id;
        };

        const alphaAdminUid = await insertUser(alphaAdminEmail, 'Alpha Admin');
        const alphaMemberUid = await insertUser(alphaMemberEmail, 'Alpha Member');
        await insertUser(existingInviteeEmail, 'Existing User');
        const betaOwnerUid = await insertUser(betaOwnerEmail, 'Beta Owner');

        const seedTenant = async (slug: string, name: string): Promise<TenantEntity> => {
          const tRes = await client.query<{
            id: string;
            slug: string;
            legal_name: string;
            display_name: string;
            status: TenantEntity['status'];
            default_timezone: string;
            default_currency: string;
            created_at: Date;
            updated_at: Date;
          }>(
            `INSERT INTO public.tenants (slug, legal_name, display_name, status)
             VALUES ($1, $2, $3, 'ACTIVE')
             RETURNING id, slug::text AS slug, legal_name, display_name, status, default_timezone, default_currency, created_at, updated_at`,
            [slug, name, name],
          );
          const row = tRes.rows[0];
          await client.query(`INSERT INTO public.tenant_settings (tenant_id) VALUES ($1)`, [row.id]);
          return {
            id: row.id,
            slug: row.slug,
            legalName: row.legal_name,
            displayName: row.display_name,
            status: row.status,
            defaultTimezone: row.default_timezone,
            defaultCurrency: row.default_currency,
            activatedAt: null,
            suspendedAt: null,
            createdAt: row.created_at.toISOString(),
            updatedAt: row.updated_at.toISOString(),
          };
        };

        tenantAlpha = await seedTenant(`4d02-alpha-${suffix}`, '4D02 Alpha Corp');
        tenantBeta = await seedTenant(`4d02-beta-${suffix}`, '4D02 Beta Corp');

        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantAlpha.id]);
        alphaAdminRole = await rbacRepo.createRole(client, {
          tenantId: tenantAlpha.id,
          slug: 'tenant_admin',
          name: 'Tenant Admin',
          isSystemRole: true,
          dataAccessScope: 'TENANT',
        });
        alphaMemberRole = await rbacRepo.createRole(client, {
          tenantId: tenantAlpha.id,
          slug: 'member',
          name: 'Member',
          isSystemRole: true,
          dataAccessScope: 'OWN',
        });

        const permsRes = await client.query<{ id: string; code: string }>(
          `SELECT id, code::text AS code FROM public.permissions WHERE scope_plane = 'TENANT'`,
        );
        const permMap = new Map(permsRes.rows.map((p) => [p.code, p.id]));
        for (const p of permsRes.rows) {
          await rbacRepo.grantPermissionToRole(client, {
            tenantId: tenantAlpha.id,
            roleId: alphaAdminRole.id,
            permissionId: p.id,
          });
        }
        await rbacRepo.grantPermissionToRole(client, {
          tenantId: tenantAlpha.id,
          roleId: alphaMemberRole.id,
          permissionId: permMap.get('tenant:invitations:read')!,
        });

        const seedMember = async (
          tenantId: string,
          userId: string,
          isPrimaryOwner = false,
        ): Promise<string> => {
          const mRes = await client.query<{ id: string }>(
            `INSERT INTO public.tenant_memberships (tenant_id, user_id, membership_type, status, is_primary_owner, joined_at)
             VALUES ($1, $2, 'INTERNAL', 'ACTIVE', $3, NOW())
             RETURNING id`,
            [tenantId, userId, isPrimaryOwner],
          );
          return mRes.rows[0].id;
        };

        const alphaAdminMid = await seedMember(tenantAlpha.id, alphaAdminUid, true);
        const alphaMemberMid = await seedMember(tenantAlpha.id, alphaMemberUid, false);
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaAdminMid,
          roleId: alphaAdminRole.id,
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaMemberMid,
          roleId: alphaMemberRole.id,
        });

        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantBeta.id]);
        betaAdminRole = await rbacRepo.createRole(client, {
          tenantId: tenantBeta.id,
          slug: 'tenant_admin',
          name: 'Tenant Admin',
          isSystemRole: true,
          dataAccessScope: 'TENANT',
        });
        for (const p of permsRes.rows) {
          await rbacRepo.grantPermissionToRole(client, {
            tenantId: tenantBeta.id,
            roleId: betaAdminRole.id,
            permissionId: p.id,
          });
        }
        const betaOwnerMid = await seedMember(tenantBeta.id, betaOwnerUid, true);
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantBeta.id,
          membershipId: betaOwnerMid,
          roleId: betaAdminRole.id,
        });

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } finally {
      await migPool.end();
    }
  });

  afterAll(async () => {
    const migPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await migPool.query(`DELETE FROM public.auth_email_outbox WHERE tenant_id = ANY($1::uuid[])`, [
        [tenantAlpha?.id, tenantBeta?.id].filter(Boolean),
      ]);
      await migPool.query(`DELETE FROM public.tenant_audit_logs WHERE tenant_id = ANY($1::uuid[])`, [
        [tenantAlpha?.id, tenantBeta?.id].filter(Boolean),
      ]);
      await migPool.query(`DELETE FROM public.tenants WHERE id = ANY($1::uuid[])`, [
        [tenantAlpha?.id, tenantBeta?.id].filter(Boolean),
      ]);
      await migPool.query(`DELETE FROM public.users WHERE email LIKE '4d02-%@example.com'`);
    } finally {
      await migPool.end();
    }

    const rClient = (redisService as unknown as { client: RedisTestClient }).client;
    if (rClient && rClient.status === 'ready') {
      const keys = await rClient.keys('ft360:*');
      if (keys.length > 0) await rClient.del(...keys);
    }

    await app.close();
  });

  it('enforces permissions, issues invitation, renders outbox, prevents duplicates/self-invite, and isolates tenants', async () => {
    const { jar: memberJar } = await loginUser(alphaMemberEmail, tenantAlpha.id);
    await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', buildCookieHeader(memberJar))
      .set('X-CSRF-Token', memberJar.ft360_csrf)
      .send({ email: `denied-${suffix}@example.com`, targetRoleId: alphaMemberRole.id })
      .expect(403);

    const { jar: adminJar } = await loginUser(alphaAdminEmail, tenantAlpha.id);
    const cookie = buildCookieHeader(adminJar);

    // Self-invite rejected
    const selfRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({ email: alphaAdminEmail, targetRoleId: alphaMemberRole.id })
      .expect(422);
    expect(selfRes.body.error.code).toBe('CANNOT_INVITE_SELF');

    // External membership cannot target admin role
    const extAdminRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({
        email: `ext-${suffix}@example.com`,
        membershipType: 'CLIENT_PORTAL',
        targetRoleId: alphaAdminRole.id,
      })
      .expect(422);
    expect(extAdminRes.body.error.code).toBe('INVALID_ROLE_FOR_MEMBERSHIP_TYPE');

    // Create invitation
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({
        email: existingInviteeEmail,
        targetRoleId: alphaMemberRole.id,
        jobTitle: 'Solutions Architect',
      })
      .expect(201);

    const issued = (createRes.body as ApiSuccessResponse<IssueInvitationResponsePayload>).data;
    expect(issued.invitation.status).toBe('PENDING');
    expect(issued.invitation.invitedEmail).toBe(existingInviteeEmail);
    expect(JSON.stringify(createRes.body)).not.toContain('token_hash');

    // Duplicate pending invitation blocked
    await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({ email: existingInviteeEmail, targetRoleId: alphaMemberRole.id })
      .expect(409);

    // List & detail
    const listRes = await request(app.getHttpServer())
      .get('/api/v1/workspace/invitations?status=PENDING')
      .set('Cookie', cookie)
      .expect(200);
    const listData = (listRes.body as ApiSuccessResponse<TenantInvitationPagePayload>).data;
    expect(listData.items.some((i) => i.id === issued.invitation.id)).toBe(true);

    const detailRes = await request(app.getHttpServer())
      .get(`/api/v1/workspace/invitations/${issued.invitation.id}`)
      .set('Cookie', cookie)
      .expect(200);
    const detailData = (detailRes.body as ApiSuccessResponse<TenantInvitationDetailPayload>).data;
    expect(detailData.outboxDelivery?.outboxId).toBe(issued.outboxId);

    // Cross-tenant detail returns 404
    const { jar: betaJar } = await loginUser(betaOwnerEmail, tenantBeta.id);
    await request(app.getHttpServer())
      .get(`/api/v1/workspace/invitations/${issued.invitation.id}`)
      .set('Cookie', buildCookieHeader(betaJar))
      .expect(404);

    // Dev outbox preview + outbox delivery
    const previewMsg = await fetchDevInviteToken(existingInviteeEmail);
    expect(previewMsg.kind).toBe('TENANT_INVITATION');
    expect(previewMsg.actionUrl).toContain('/invitations/accept?token=');
    await mailOutbox.deliverOutboxItem(issued.outboxId);

    // Public token preview masks email
    const publicPreview = await request(app.getHttpServer())
      .get(`/api/v1/invitations/preview?token=${encodeURIComponent(previewMsg.rawToken)}`)
      .expect(200);
    const previewBody = (publicPreview.body as ApiSuccessResponse<InvitationPreviewPayload>).data;
    expect(previewBody.valid).toBe(true);
    expect(previewBody.existingAccountDetected).toBe(true);
    expect(previewBody.invitedEmailMasked).not.toBe(existingInviteeEmail);
  });

  it('handles resend cooldown, token rotation, revoke outbox wipe, and existing-user acceptance', async () => {
    const { jar: adminJar } = await loginUser(alphaAdminEmail, tenantAlpha.id);
    const cookie = buildCookieHeader(adminJar);

    // Issue invitation for resend/revoke flow
    const revokeTargetEmail = `4d02-revoke-${suffix}@example.com`;
    const issueRevokeRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({ email: revokeTargetEmail, targetRoleId: alphaMemberRole.id })
      .expect(201);
    const revokeInv = (issueRevokeRes.body as ApiSuccessResponse<IssueInvitationResponsePayload>).data;
    const oldToken = (await fetchDevInviteToken(revokeTargetEmail)).rawToken;

    // Immediate resend hits 429 cooldown
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/invitations/${revokeInv.invitation.id}/resend`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .expect(429);

    // Backdate last_sent_at and resend -> rotates token
    const migPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await migPool.query(
        `UPDATE public.tenant_invitations SET last_sent_at = NOW() - interval '120 seconds' WHERE id = $1`,
        [revokeInv.invitation.id],
      );
    } finally {
      await migPool.end();
    }

    const resendRes = await request(app.getHttpServer())
      .post(`/api/v1/workspace/invitations/${revokeInv.invitation.id}/resend`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .expect(200);
    const resent = (resendRes.body as ApiSuccessResponse<IssueInvitationResponsePayload>).data;
    expect(resent.invitation.resendCount).toBe(1);
    const rotatedToken = (await fetchDevInviteToken(revokeTargetEmail)).rawToken;
    expect(rotatedToken).not.toBe(oldToken);

    // Old token invalid
    await request(app.getHttpServer())
      .get(`/api/v1/invitations/preview?token=${encodeURIComponent(oldToken)}`)
      .expect(400);

    // Revoke wipes outbox and blocks preview
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/invitations/${revokeInv.invitation.id}/revoke`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({ reason: 'Position closed' })
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/invitations/preview?token=${encodeURIComponent(rotatedToken)}`)
      .expect(400);

    // Existing user pending inbox & acceptance (from earlier test's existingInviteeEmail)
    const { jar: inviteeJar } = await loginUser(existingInviteeEmail);
    const pendingRes = await request(app.getHttpServer())
      .get('/api/v1/invitations/pending')
      .set('Cookie', buildCookieHeader(inviteeJar))
      .expect(200);
    const pendingItems = (
      pendingRes.body as ApiSuccessResponse<AuthenticatedPendingInvitationItem[]>
    ).data;
    expect(pendingItems.length).toBeGreaterThanOrEqual(1);

    const existingToken = (await fetchDevInviteToken(existingInviteeEmail)).rawToken;

    // Wrong user cannot accept
    const { jar: betaJar } = await loginUser(betaOwnerEmail);
    await request(app.getHttpServer())
      .post('/api/v1/invitations/accept')
      .set('Cookie', buildCookieHeader(betaJar))
      .set('X-CSRF-Token', betaJar.ft360_csrf)
      .send({ token: existingToken })
      .expect(403);

    // Correct verified user accepts & binds session
    const acceptRes = await request(app.getHttpServer())
      .post('/api/v1/invitations/accept')
      .set('Cookie', buildCookieHeader(inviteeJar))
      .set('X-CSRF-Token', inviteeJar.ft360_csrf)
      .send({ token: existingToken })
      .expect(200);
    const accepted = (
      acceptRes.body as ApiSuccessResponse<AcceptExistingInvitationResponsePayload>
    ).data;
    expect(accepted.tenantId).toBe(tenantAlpha.id);

    // Replay rejected
    await request(app.getHttpServer())
      .post('/api/v1/invitations/accept')
      .set('Cookie', buildCookieHeader(inviteeJar))
      .set('X-CSRF-Token', inviteeJar.ft360_csrf)
      .send({ token: existingToken })
      .expect(400);
  });

  it('supports new-user atomic registration+acceptance, concurrent replay protection, decline, and expire-stale', async () => {
    const { jar: adminJar } = await loginUser(alphaAdminEmail, tenantAlpha.id);
    const cookie = buildCookieHeader(adminJar);

    // 1. Concurrent new-user accept-register
    const newUserEmail = `4d02-new-${suffix}@example.com`;
    await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({ email: newUserEmail, targetRoleId: alphaMemberRole.id })
      .expect(201);
    const newToken = (await fetchDevInviteToken(newUserEmail)).rawToken;

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/invitations/accept-register')
        .send({ token: newToken, fullName: 'New User One', password: USER_PW }),
      request(app.getHttpServer())
        .post('/api/v1/invitations/accept-register')
        .send({ token: newToken, fullName: 'New User Two', password: USER_PW }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses[0]).toBe(201);
    expect([400, 409]).toContain(statuses[1]);
    const winner = r1.status === 201 ? r1 : r2;
    const winnerBody = (winner.body as ApiSuccessResponse<AcceptNewUserInvitationResponsePayload>)
      .data;
    expect(winnerBody.tenantId).toBe(tenantAlpha.id);

    // 2. Decline flow (authenticated recipient required)
    const { jar: betaDeclineAdminJar } = await loginUser(betaOwnerEmail, tenantBeta.id);
    await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', buildCookieHeader(betaDeclineAdminJar))
      .set('X-CSRF-Token', betaDeclineAdminJar.ft360_csrf)
      .send({ email: existingInviteeEmail, targetRoleId: betaAdminRole.id })
      .expect(201);
    const declineToken = (await fetchDevInviteToken(existingInviteeEmail)).rawToken;

    // Unauthenticated decline fails closed (401)
    await request(app.getHttpServer())
      .post('/api/v1/invitations/decline')
      .send({ token: declineToken, reason: 'Unauthenticated' })
      .expect(401);

    const { jar: recipientJar } = await loginUser(existingInviteeEmail);
    await request(app.getHttpServer())
      .post('/api/v1/invitations/decline')
      .set('Cookie', buildCookieHeader(recipientJar))
      .set('X-CSRF-Token', recipientJar.ft360_csrf)
      .send({ token: declineToken, reason: 'Wrong workspace' })
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/invitations/preview?token=${encodeURIComponent(declineToken)}`)
      .expect(400);

    // 3. Expire stale invitations
    const staleEmail = `4d02-stale-${suffix}@example.com`;
    const staleRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({ email: staleEmail, targetRoleId: alphaMemberRole.id })
      .expect(201);
    const staleId = (staleRes.body as ApiSuccessResponse<IssueInvitationResponsePayload>).data
      .invitation.id;

    const migPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await migPool.query(
        `UPDATE public.tenant_invitations
            SET created_at = NOW() - interval '2 hours',
                expires_at = NOW() - interval '1 hour'
          WHERE id = $1`,
        [staleId],
      );
    } finally {
      await migPool.end();
    }

    const expireRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations/expire-stale')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', adminJar.ft360_csrf)
      .send({})
      .expect(200);
    expect(expireRes.body.data.expiredCount).toBeGreaterThanOrEqual(1);
  });
});
