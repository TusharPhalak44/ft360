import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Queue } from 'bullmq';
import type { VerifiedTenantContext } from '@ft360/shared-types';
import type { RedisService } from '../../src/cache/redis.service';
import type { RequestWithAuthSession } from '../../src/common/jwt-auth.guard';
import { loadAppConfig } from '../../src/config/env.config';
import type { QueryExecutor } from '../../src/database/database.types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import {
  AuthMailOutboxService,
  redactMailLogText,
} from '../../src/modules/auth/auth-mail-outbox.service';
import {
  AuthMailDeliveryError,
  type AuthMailProviderAdapter,
  type AuthTransactionalMailMessage,
} from '../../src/modules/auth/auth-mail-provider';
import type { AuthRepository, ClaimedEmailOutboxRecord } from '../../src/modules/auth/auth.repository';
import type { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import type { RedisSessionCacheService } from '../../src/modules/auth/session-cache.service';
import type { TokenService } from '../../src/modules/auth/token.service';
import {
  AcceptNewUserInvitationDto,
  CreateWorkspaceInvitationDto,
  ListWorkspaceInvitationsQueryDto,
} from '../../src/modules/tenant-invitations/tenant-invitations.dto';
import type { TenantInvitationsRepository } from '../../src/modules/tenant-invitations/tenant-invitations.repository';
import { TenantInvitationsService } from '../../src/modules/tenant-invitations/tenant-invitations.service';

const TENANT_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91404';
const ACTOR_USER_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91101';
const MEMBERSHIP_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91505';
const ROLE_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91707';
const INVITATION_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91808';
const OUTBOX_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91909';
const CORRELATION_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91606';

const UNIT_TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  DATABASE_APP_URL: 'postgresql://ft360_app:unit_pw@127.0.0.1:5432/funneltrack360',
  DATABASE_MIGRATOR_URL: 'postgresql://ft360_migrator:unit_pw@127.0.0.1:5432/funneltrack360',
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT: '6379',
  JWT_ACCESS_SECRET: 'unit-test-access-secret-minimum-64-chars-long-0123456789abcdef0123456789',
  JWT_REFRESH_SECRET: 'unit-test-refresh-secret-minimum-64-chars-long-0123456789abcdef0123456789',
  AUTH_OUTBOX_ENCRYPTION_SECRET:
    'unit-test-outbox-encryption-secret-minimum-64-chars-0123456789abcdef',
  AUTH_DEV_OUTBOX_ENABLED: 'true',
};

const mockCtx: VerifiedTenantContext = {
  tenantId: TENANT_ID,
  actorUserId: ACTOR_USER_ID,
  membershipId: MEMBERSHIP_ID,
  correlationId: CORRELATION_ID,
};

describe('Phase 4 Stage 4D-02 Unit Suite — Workspace Invitations & Mail Outbox', () => {
  describe('1. DTO Validation', () => {
    it('normalizes CreateWorkspaceInvitationDto email and rejects invalid fields', async () => {
      const validDto = plainToInstance(CreateWorkspaceInvitationDto, {
        email: '  Alice@Acme.Example  ',
        targetRoleId: ROLE_ID,
        membershipType: 'INTERNAL',
        jobTitle: '  Staff Engineer  ',
      });
      expect(await validate(validDto)).toHaveLength(0);
      expect(validDto.email).toBe('alice@acme.example');
      expect(validDto.jobTitle).toBe('Staff Engineer');

      const invalidDto = plainToInstance(CreateWorkspaceInvitationDto, {
        email: 'not-an-email',
        targetRoleId: 'bad-uuid',
        membershipType: 'GUEST',
      });
      const errors = await validate(invalidDto);
      expect(errors.map((e) => e.property)).toEqual(
        expect.arrayContaining(['email', 'targetRoleId', 'membershipType']),
      );
    });

    it('enforces AcceptNewUserInvitationDto password & phone constraints', async () => {
      const bad = plainToInstance(AcceptNewUserInvitationDto, {
        token: 'abc',
        fullName: 'A',
        password: 'short',
        phoneE164: '12345',
      });
      const errors = await validate(bad);
      expect(errors.map((e) => e.property)).toEqual(
        expect.arrayContaining(['fullName', 'password', 'phoneE164']),
      );
    });

    it('validates ListWorkspaceInvitationsQueryDto', async () => {
      const dto = plainToInstance(ListWorkspaceInvitationsQueryDto, {
        status: 'PENDING',
        limit: '20',
      });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.limit).toBe(20);
    });
  });

  describe('2. AuthMailOutboxService TENANT_INVITATION Encryption, Rendering & Retries', () => {
    function buildOutboxService(overrides?: {
      authRepo?: Partial<AuthRepository>;
      mailProvider?: AuthMailProviderAdapter;
      mailQueue?: Partial<Queue>;
      redis?: Partial<RedisService>;
    }) {
      const config = loadAppConfig({
        ...UNIT_TEST_ENV,
        AUTH_DEV_OUTBOX_ENABLED: 'true',
      });
      const authRepo = {
        claimEmailOutboxById: jest.fn(),
        completeEmailOutboxDelivery: jest.fn().mockResolvedValue(undefined),
        failEmailOutboxDelivery: jest.fn().mockResolvedValue('FAILED_RETRYABLE'),
        ...overrides?.authRepo,
      } as unknown as AuthRepository;
      const mailProvider: AuthMailProviderAdapter = overrides?.mailProvider ?? {
        providerName: 'test-smtp',
        send: jest.fn().mockResolvedValue({ provider: 'test-smtp', messageId: 'msg-1' }),
      };
      const mailQueue = {
        add: jest.fn().mockResolvedValue({ id: 'job-1' }),
        ...overrides?.mailQueue,
      } as unknown as Queue;
      const redis = {
        setAuthJson: jest.fn().mockResolvedValue(undefined),
        getAuthJson: jest.fn().mockResolvedValue(null),
        ...overrides?.redis,
      } as unknown as RedisService;

      return {
        service: new AuthMailOutboxService(mailQueue, redis, authRepo, mailProvider, config),
        authRepo,
        mailProvider,
        mailQueue,
        redis,
      };
    }

    it('seals and opens TENANT_INVITATION token with recipientEmail AAD and renders escaped HTML', async () => {
      const sentMessages: AuthTransactionalMailMessage[] = [];
      const { service } = buildOutboxService({
        mailProvider: {
          providerName: 'capture',
          send: jest.fn(async (msg) => {
            sentMessages.push(msg);
            return { provider: 'capture', messageId: 'msg-inv-1' };
          }),
        },
      });

      const rawToken = 'raw-invite-secret-token-value-123456';
      const email = 'invitee@acme.example';
      const sealed = service.sealInvitationToken(rawToken, email);
      expect(sealed).not.toContain(rawToken);

      const claimedRecord: ClaimedEmailOutboxRecord = {
        outboxId: OUTBOX_ID,
        kind: 'TENANT_INVITATION',
        userId: null,
        recipientEmail: email,
        recipientFullName: '<script>alert(1)</script>',
        encryptedActionToken: sealed,
        tokenExpiresAtIso: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        status: 'PROCESSING',
        attemptCount: 1,
        maxAttempts: 5,
        correlationId: CORRELATION_ID,
      };

      const { service: deliverySvc, authRepo } = buildOutboxService({
        authRepo: {
          claimEmailOutboxById: jest.fn().mockResolvedValue(claimedRecord),
          completeEmailOutboxDelivery: jest.fn().mockResolvedValue(undefined),
        },
        mailProvider: {
          providerName: 'capture',
          send: jest.fn(async (msg) => {
            sentMessages.push(msg);
            return { provider: 'capture', messageId: 'msg-inv-1' };
          }),
        },
      });

      const outcome = await deliverySvc.deliverOutboxItem(OUTBOX_ID);
      expect(outcome).toEqual({
        delivered: true,
        status: 'SENT',
        outboxId: OUTBOX_ID,
        provider: 'capture',
        providerMessageId: 'msg-inv-1',
      });
      expect(authRepo.completeEmailOutboxDelivery).toHaveBeenCalledWith(
        OUTBOX_ID,
        'capture',
        'msg-inv-1',
      );
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0].subject).toContain('invited to join a workspace');
      expect(sentMessages[0].textBody).toContain(`/invitations/accept?token=${encodeURIComponent(rawToken)}`);
      expect(sentMessages[0].htmlBody).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(sentMessages[0].htmlBody).not.toContain('<script>');
    });

    it('schedules retry on retryable provider failure and redacts invitation tokens from logs', async () => {
      const rawToken = 'super-secret-invite-token-xyz987';
      const { service: helperSvc } = buildOutboxService();
      const sealed = helperSvc.sealInvitationToken(rawToken, 'u@acme.example');

      const { service, authRepo, mailQueue } = buildOutboxService({
        authRepo: {
          claimEmailOutboxById: jest.fn().mockResolvedValue({
            outboxId: OUTBOX_ID,
            kind: 'TENANT_INVITATION',
            userId: null,
            recipientEmail: 'u@acme.example',
            recipientFullName: 'u@acme.example',
            encryptedActionToken: sealed,
            tokenExpiresAtIso: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
            status: 'PROCESSING',
            attemptCount: 1,
            maxAttempts: 5,
            correlationId: CORRELATION_ID,
          } satisfies ClaimedEmailOutboxRecord),
          failEmailOutboxDelivery: jest.fn().mockResolvedValue('FAILED_RETRYABLE'),
        },
        mailProvider: {
          providerName: 'flaky',
          send: jest
            .fn()
            .mockRejectedValue(
              new AuthMailDeliveryError(
                'SMTP_TRANSIENT',
                `Failed sending https://app.example/invitations/accept?token=${rawToken}`,
                true,
              ),
            ),
        },
      });

      const outcome = await service.deliverOutboxItem(OUTBOX_ID);
      expect(outcome.delivered).toBe(false);
      expect(outcome.status).toBe('FAILED_RETRYABLE');
      expect(authRepo.failEmailOutboxDelivery).toHaveBeenCalledWith(
        expect.objectContaining({
          outboxId: OUTBOX_ID,
          errorCode: 'SMTP_TRANSIENT',
          forceDeadLetter: false,
        }),
      );
      const passedError = (authRepo.failEmailOutboxDelivery as jest.Mock).mock.calls[0][0]
        .errorRedacted as string;
      expect(passedError).not.toContain(rawToken);
      expect(passedError).toContain('[REDACTED_ACTION_URL]');
      expect(mailQueue.add).toHaveBeenCalledWith(
        'tenant_invitation-retry',
        { outboxId: OUTBOX_ID, correlationId: CORRELATION_ID },
        expect.objectContaining({ jobId: `outbox-${OUTBOX_ID}-attempt-1` }),
      );

      expect(
        redactMailLogText(`url=https://app.test/invitations/accept?token=${rawToken}`, rawToken),
      ).not.toContain(rawToken);
    });

    it('stores TENANT_INVITATION dev_outbox preview and survives BullMQ queue outage', async () => {
      const { service, redis } = buildOutboxService({
        mailQueue: {
          add: jest.fn().mockRejectedValue(new Error('Redis offline')),
        },
      });

      const res = await service.dispatchEnqueuedInvitation({
        outboxId: OUTBOX_ID,
        recipientEmail: 'invitee@acme.example',
        rawToken: 'tok-123456',
        expiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
        correlationId: CORRELATION_ID,
      });

      expect(res).toEqual({ outboxId: OUTBOX_ID, queuedToWorker: false });
      expect(redis.setAuthJson).toHaveBeenCalledWith(
        'dev_outbox',
        expect.stringContaining('TENANT_INVITATION:'),
        expect.objectContaining({ kind: 'TENANT_INVITATION', rawToken: 'tok-123456' }),
        expect.any(Number),
      );
    });
  });

  describe('3. TenantInvitationsService Orchestration & PG Error Mapping', () => {
    function buildService(repoOverrides?: Partial<TenantInvitationsRepository>) {
      const fakeTx = {} as QueryExecutor;
      const txManager = {
        withVerifiedMemberTransaction: jest.fn(
          async (_ctx: VerifiedTenantContext, fn: (tx: QueryExecutor) => Promise<unknown>) =>
            fn(fakeTx),
        ),
        withAuthenticatedUserTransaction: jest.fn(
          async (_uid: string, fn: (tx: QueryExecutor) => Promise<unknown>) => fn(fakeTx),
        ),
      } as unknown as TenantTransactionManager;

      const repo = {
        listTenantInvitations: jest.fn().mockResolvedValue([]),
        getTenantInvitationById: jest.fn(),
        issueOrResendInvitation: jest.fn(),
        enqueueInvitationEmailOutbox: jest.fn().mockResolvedValue(OUTBOX_ID),
        revokeInvitation: jest.fn(),
        expireStaleInvitations: jest.fn().mockResolvedValue(2),
        previewInvitationByTokenHash: jest.fn(),
        listPendingInvitationsForUser: jest.fn().mockResolvedValue([]),
        acceptExistingUserInvitation: jest.fn(),
        acceptNewUserInvitation: jest.fn(),
        declineInvitation: jest.fn(),
        ...repoOverrides,
      } as unknown as TenantInvitationsRepository;

      const tokenService = {
        generateOpaqueSecret: jest.fn().mockReturnValue({
          rawToken: 'raw-tok-abc',
          tokenHashHex: 'a'.repeat(64),
        }),
        sha256Hex: jest.fn().mockReturnValue('b'.repeat(64)),
        signAccessToken: jest.fn().mockReturnValue('jwt-token'),
        setSessionCookies: jest.fn(),
      } as unknown as TokenService;

      const mailOutbox = {
        sealInvitationToken: jest.fn().mockReturnValue('v1:sealed'),
        dispatchEnqueuedInvitation: jest
          .fn()
          .mockResolvedValue({ outboxId: OUTBOX_ID, queuedToWorker: true }),
      } as unknown as AuthMailOutboxService;

      const passwordHashService = {
        hashPassword: jest.fn().mockResolvedValue('$argon2id$hashed'),
      } as unknown as PasswordHashService;

      const sessionCache = {
        evictSessionCache: jest.fn().mockResolvedValue(undefined),
        cacheActiveSession: jest.fn().mockResolvedValue(undefined),
      } as unknown as RedisSessionCacheService;

      const config = loadAppConfig(UNIT_TEST_ENV);

      return {
        service: new TenantInvitationsService(
          repo,
          txManager,
          tokenService,
          mailOutbox,
          passwordHashService,
          sessionCache,
          config,
        ),
        repo,
        mailOutbox,
      };
    }

    it('issues invitation atomically in tx and dispatches outbox post-commit', async () => {
      const invSummary = {
        id: INVITATION_ID,
        tenantId: TENANT_ID,
        invitedEmail: 'new@acme.example',
        membershipType: 'INTERNAL' as const,
        targetRoleId: ROLE_ID,
        jobTitle: 'Engineer',
        status: 'PENDING' as const,
        expiresAt: '2026-12-15T00:00:00.000Z',
        resendCount: 0,
        lastSentAt: '2026-12-08T00:00:00.000Z',
        invitedByUserId: ACTOR_USER_ID,
        invitedByMembershipId: MEMBERSHIP_ID,
        acceptedAt: null,
        acceptedByUserId: null,
        acceptedMembershipId: null,
        revokedAt: null,
        revokedByUserId: null,
        revokedReason: null,
        declinedAt: null,
        declinedByUserId: null,
        declinedReason: null,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
      };
      const { service, repo, mailOutbox } = buildService({
        issueOrResendInvitation: jest
          .fn()
          .mockResolvedValue({ invitation: invSummary, auditLogId: 'audit-1' }),
      });

      const res = await service.createInvitation(
        mockCtx,
        { email: 'new@acme.example', targetRoleId: ROLE_ID, jobTitle: 'Engineer' },
        { headers: {}, socket: {} } as unknown as RequestWithAuthSession,
      );

      expect(res.invitation.id).toBe(INVITATION_ID);
      expect(res.outboxId).toBe(OUTBOX_ID);
      expect(res.queuedToWorker).toBe(true);
      expect(repo.enqueueInvitationEmailOutbox).toHaveBeenCalled();
      expect(mailOutbox.dispatchEnqueuedInvitation).toHaveBeenCalledWith(
        expect.objectContaining({
          outboxId: OUTBOX_ID,
          rawToken: 'raw-tok-abc',
        }),
      );
    });

    it('rejects malformed or calendar-invalid cursor and maps PG security exceptions', async () => {
      const { service } = buildService({
        getTenantInvitationById: jest.fn().mockResolvedValue({
          invitation: {
            id: INVITATION_ID,
            invitedEmail: 'a@b.com',
            membershipType: 'INTERNAL',
            targetRoleId: ROLE_ID,
            jobTitle: null,
          },
          outboxDelivery: null,
        }),
        previewInvitationByTokenHash: jest
          .fn()
          .mockRejectedValue(
            Object.assign(new Error('INVITATION_INVALID_OR_EXPIRED'), { code: '22023' }),
          ),
        revokeInvitation: jest
          .fn()
          .mockRejectedValue(Object.assign(new Error('INVITATION_NOT_FOUND'), { code: 'P0002' })),
        issueOrResendInvitation: jest
          .fn()
          .mockRejectedValueOnce(Object.assign(new Error('RESEND_COOLDOWN_ACTIVE'), { code: '22023' }))
          .mockRejectedValueOnce(
            Object.assign(new Error('CANNOT_INVITE_SELF'), { code: '22023' }),
          )
          .mockRejectedValueOnce(
            Object.assign(new Error('MEMBER_ALREADY_EXISTS_IN_TENANT'), { code: '23505' }),
          )
          .mockRejectedValueOnce(
            Object.assign(new Error('INSUFFICIENT_TENANT_PERMISSIONS'), { code: '42501' }),
          ),
      });

      await expect(
        service.listTenantInvitations(mockCtx, { cursor: 'bad-cursor' }),
      ).rejects.toThrow(BadRequestException);

      const badDateCursor = Buffer.from(
        JSON.stringify({ createdAt: '2026-02-30T00:00:00.000000Z', id: INVITATION_ID }),
        'utf8',
      ).toString('base64url');
      await expect(
        service.listTenantInvitations(mockCtx, { cursor: badDateCursor }),
      ).rejects.toThrow(BadRequestException);

      await expect(service.previewInvitation('tok')).rejects.toThrow(BadRequestException);
      await expect(
        service.revokeInvitation(
          mockCtx,
          INVITATION_ID,
          {},
          { headers: {}, socket: {} } as unknown as RequestWithAuthSession,
        ),
      ).rejects.toThrow(NotFoundException);

      const req = { headers: {}, socket: {} } as unknown as RequestWithAuthSession;
      await expect(service.resendInvitation(mockCtx, INVITATION_ID, req)).rejects.toThrow(
        HttpException,
      );
      await expect(
        service.createInvitation(mockCtx, { email: 'a@b.com', targetRoleId: ROLE_ID }, req),
      ).rejects.toThrow(UnprocessableEntityException);
      await expect(
        service.createInvitation(mockCtx, { email: 'a@b.com', targetRoleId: ROLE_ID }, req),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.createInvitation(mockCtx, { email: 'a@b.com', targetRoleId: ROLE_ID }, req),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});
