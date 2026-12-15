import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Response } from 'express';
import type {
  AcceptExistingInvitationResponsePayload,
  AcceptNewUserInvitationResponsePayload,
  AuthenticatedPendingInvitationItem,
  DeclineInvitationResponsePayload,
  ExpireStaleInvitationsResponsePayload,
  InvitationPreviewPayload,
  IssueInvitationResponsePayload,
  RevokeInvitationResponsePayload,
  TenantInvitationDetailPayload,
  TenantInvitationPagePayload,
  TenantInvitationSummary,
  VerifiedTenantContext,
} from '@ft360/shared-types';
import { extractClientIp, extractUserAgent } from '../../common/http-cookie.util';
import type { RequestWithAuthSession } from '../../common/jwt-auth.guard';
import { isValidUuid } from '../../common/uuid.util';
import { APP_CONFIG, type AppEnvConfig } from '../../config/env.config';
import type { QueryExecutor } from '../../database/database.types';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { UsageMeteringService } from '../../platform/entitlements/usage-metering.service';
import { AuthMailOutboxService } from '../auth/auth-mail-outbox.service';
import { PasswordHashService } from '../auth/password-hash.service';
import { RedisSessionCacheService } from '../auth/session-cache.service';
import { TokenService } from '../auth/token.service';
import type {
  AcceptExistingInvitationDto,
  AcceptNewUserInvitationDto,
  CreateInvitationDto,
  DeclineInvitationDto,
  ExpireStaleInvitationsDto,
  ListInvitationsQueryDto,
  RevokeInvitationDto,
} from './tenant-invitations.dto';
import { TenantInvitationsRepository } from './tenant-invitations.repository';

interface CursorPayload {
  createdAt: string;
  id: string;
}

interface PgErrorShape {
  code?: string;
  message?: string;
}

@Injectable()
export class TenantInvitationsService {
  constructor(
    private readonly repo: TenantInvitationsRepository,
    private readonly txManager: TenantTransactionManager,
    private readonly tokenService: TokenService,
    private readonly mailOutbox: AuthMailOutboxService,
    private readonly passwordHashService: PasswordHashService,
    private readonly sessionCache: RedisSessionCacheService,
    @Inject(APP_CONFIG) private readonly config: AppEnvConfig,
    @Optional() private readonly usageMeteringService?: UsageMeteringService,
  ) {}

  async listTenantInvitations(
    ctx: VerifiedTenantContext,
    query: ListInvitationsQueryDto,
  ): Promise<TenantInvitationPagePayload> {
    const decodedCursor = query.cursor ? this.decodeCursor(query.cursor) : null;
    const safeLimit = Math.min(100, Math.max(1, query.limit ?? 25));
    const fetchLimit = safeLimit < 100 ? safeLimit + 1 : 100;

    let rows: TenantInvitationSummary[];
    try {
      rows = await this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
        this.repo.listTenantInvitations(tx, {
          tenantId: ctx.tenantId,
          status: query.status ?? null,
          search: query.search?.trim() ? query.search.trim() : null,
          cursorCreatedAt: decodedCursor?.createdAt ?? null,
          cursorId: decodedCursor?.id ?? null,
          limit: fetchLimit,
        }),
      );
    } catch (err) {
      this.rethrowMappedPgError(err);
    }

    const hasMore = safeLimit < 100 ? rows.length > safeLimit : rows.length === 100;
    const items = rows.slice(0, safeLimit);
    const last = items.length > 0 ? items[items.length - 1] : null;
    const nextCursor =
      hasMore && last
        ? Buffer.from(
            JSON.stringify({ createdAt: last.createdAt, id: last.id }),
            'utf8',
          ).toString('base64url')
        : null;

    return { items, nextCursor };
  }

  async getTenantInvitationById(
    ctx: VerifiedTenantContext,
    invitationId: string,
  ): Promise<TenantInvitationDetailPayload> {
    if (!isValidUuid(invitationId)) {
      throw new BadRequestException({
        code: 'INVALID_INVITATION_ID',
        message: 'Invitation ID must be a valid UUID.',
      });
    }

    const found = await this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
      this.repo.getTenantInvitationById(tx, ctx.tenantId, invitationId.trim().toLowerCase()),
    );
    if (!found) {
      throw new NotFoundException({
        code: 'INVITATION_NOT_FOUND',
        message: 'Workspace invitation not found.',
      });
    }
    return {
      ...found.invitation,
      outboxDelivery: found.outboxDelivery,
    };
  }

  async issueInvitationInTransaction(
    tx: QueryExecutor,
    ctx: VerifiedTenantContext,
    dto: CreateInvitationDto,
    clientMeta: { ipAddress: string | null; userAgent: string | null },
  ): Promise<{
    invitation: TenantInvitationSummary;
    auditLogId: string;
    outboxId: string;
    rawToken: string;
  }> {
    if (this.usageMeteringService) {
      await this.usageMeteringService.assertSeatAvailableInTx(tx, ctx.tenantId, 1);
    }
    const secret = this.tokenService.generateOpaqueSecret();
    const normalizedEmail = dto.email.trim().toLowerCase();
    const sealedToken = this.mailOutbox.sealInvitationToken(secret.rawToken, normalizedEmail);

    try {
      const issued = await this.repo.issueOrResendInvitation(tx, {
        tenantId: ctx.tenantId,
        email: normalizedEmail,
        membershipType: dto.membershipType ?? 'INTERNAL',
        targetRoleId: dto.targetRoleId.trim().toLowerCase(),
        jobTitle: dto.jobTitle?.trim() || null,
        tokenHashHex: secret.tokenHashHex,
        correlationId: ctx.correlationId,
        ipAddress: clientMeta.ipAddress,
        userAgent: clientMeta.userAgent,
      });

      const outboxId = await this.repo.enqueueInvitationEmailOutbox(tx, {
        tenantId: ctx.tenantId,
        invitationId: issued.invitation.id,
        recipientEmail: issued.invitation.invitedEmail,
        recipientDisplayName: issued.invitation.invitedEmail,
        encryptedActionToken: sealedToken,
        maxAttempts: this.config.auth.mail.maxAttempts,
        correlationId: ctx.correlationId,
      });

      return {
        invitation: issued.invitation,
        auditLogId: issued.auditLogId,
        outboxId,
        rawToken: secret.rawToken,
      };
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  async dispatchPreparedInvitation(
    ctx: VerifiedTenantContext,
    prepared: {
      invitation: TenantInvitationSummary;
      auditLogId: string;
      outboxId: string;
      rawToken: string;
    },
  ): Promise<IssueInvitationResponsePayload> {
    const dispatched = await this.mailOutbox.dispatchEnqueuedInvitation({
      outboxId: prepared.outboxId,
      recipientEmail: prepared.invitation.invitedEmail,
      rawToken: prepared.rawToken,
      expiresAtIso: prepared.invitation.expiresAt,
      correlationId: ctx.correlationId,
    });

    return {
      invitation: prepared.invitation,
      outboxId: dispatched.outboxId,
      queuedToWorker: dispatched.queuedToWorker,
      auditLogId: prepared.auditLogId,
    };
  }

  async createInvitation(
    ctx: VerifiedTenantContext,
    dto: CreateInvitationDto,
    req: RequestWithAuthSession,
  ): Promise<IssueInvitationResponsePayload> {
    const ipAddress = extractClientIp(req);
    const userAgent = extractUserAgent(req);

    const prepared = await this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
      this.issueInvitationInTransaction(tx, ctx, dto, { ipAddress, userAgent }),
    );

    return this.dispatchPreparedInvitation(ctx, prepared);
  }

  async resendInvitation(
    ctx: VerifiedTenantContext,
    invitationId: string,
    req: RequestWithAuthSession,
  ): Promise<IssueInvitationResponsePayload> {
    if (!isValidUuid(invitationId)) {
      throw new BadRequestException({
        code: 'INVALID_INVITATION_ID',
        message: 'Invitation ID must be a valid UUID.',
      });
    }

    const secret = this.tokenService.generateOpaqueSecret();
    const ip = extractClientIp(req);
    const ua = extractUserAgent(req);

    let result: { invitation: TenantInvitationSummary; auditLogId: string; outboxId: string };
    try {
      result = await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
        const existing = await this.repo.getTenantInvitationById(
          tx,
          ctx.tenantId,
          invitationId.trim().toLowerCase(),
        );
        if (!existing) {
          throw new NotFoundException({
            code: 'INVITATION_NOT_FOUND',
            message: 'Workspace invitation not found.',
          });
        }

        const issued = await this.repo.issueOrResendInvitation(tx, {
          tenantId: ctx.tenantId,
          email: existing.invitation.invitedEmail,
          membershipType: existing.invitation.membershipType,
          targetRoleId: existing.invitation.targetRoleId,
          jobTitle: existing.invitation.jobTitle,
          tokenHashHex: secret.tokenHashHex,
          resendInvitationId: existing.invitation.id,
          resendCooldownSeconds: 60,
          correlationId: ctx.correlationId,
          ipAddress: ip,
          userAgent: ua,
        });

        const sealedToken = this.mailOutbox.sealInvitationToken(
          secret.rawToken,
          issued.invitation.invitedEmail,
        );

        const outboxId = await this.repo.enqueueInvitationEmailOutbox(tx, {
          tenantId: ctx.tenantId,
          invitationId: issued.invitation.id,
          recipientEmail: issued.invitation.invitedEmail,
          recipientDisplayName: issued.invitation.invitedEmail,
          encryptedActionToken: sealedToken,
          maxAttempts: this.config.auth.mail.maxAttempts,
          correlationId: ctx.correlationId,
        });

        return {
          invitation: issued.invitation,
          auditLogId: issued.auditLogId,
          outboxId,
        };
      });
    } catch (err) {
      this.rethrowMappedPgError(err);
    }

    const dispatched = await this.mailOutbox.dispatchEnqueuedInvitation({
      outboxId: result.outboxId,
      recipientEmail: result.invitation.invitedEmail,
      rawToken: secret.rawToken,
      expiresAtIso: result.invitation.expiresAt,
      correlationId: ctx.correlationId,
    });

    return {
      invitation: result.invitation,
      outboxId: dispatched.outboxId,
      queuedToWorker: dispatched.queuedToWorker,
      auditLogId: result.auditLogId,
    };
  }

  async revokeInvitation(
    ctx: VerifiedTenantContext,
    invitationId: string,
    dto: RevokeInvitationDto,
    req: RequestWithAuthSession,
  ): Promise<RevokeInvitationResponsePayload> {
    if (!isValidUuid(invitationId)) {
      throw new BadRequestException({
        code: 'INVALID_INVITATION_ID',
        message: 'Invitation ID must be a valid UUID.',
      });
    }

    try {
      return await this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
        this.repo.revokeInvitation(tx, {
          tenantId: ctx.tenantId,
          invitationId: invitationId.trim().toLowerCase(),
          reason: dto.reason?.trim() || null,
          correlationId: ctx.correlationId,
          ipAddress: extractClientIp(req),
          userAgent: extractUserAgent(req),
        }),
      );
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  async expireStaleInvitations(
    ctx: VerifiedTenantContext,
    dto: ExpireStaleInvitationsDto,
  ): Promise<ExpireStaleInvitationsResponsePayload> {
    try {
      const expiredCount = await this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
        this.repo.expireStaleInvitations(tx, ctx.tenantId, dto.batchSize ?? 100),
      );
      return { expiredCount };
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  async previewInvitation(rawToken: string): Promise<InvitationPreviewPayload> {
    const tokenHashHex = this.tokenService.sha256Hex(rawToken.trim());
    try {
      return await this.repo.previewInvitationByTokenHash(tokenHashHex);
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  async listPendingForUser(
    req: RequestWithAuthSession,
  ): Promise<AuthenticatedPendingInvitationItem[]> {
    const session = req.authSession;
    if (!session?.userId) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Authenticated user session is required.',
      });
    }

    try {
      return await this.txManager.withAuthenticatedUserTransaction(session.userId, (tx) =>
        this.repo.listPendingInvitationsForUser(tx),
      );
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  async acceptExistingUser(
    dto: AcceptExistingInvitationDto,
    req: RequestWithAuthSession,
    res: Response,
  ): Promise<AcceptExistingInvitationResponsePayload> {
    const session = req.authSession;
    if (!session?.userId || !session.sessionId) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Authenticated user session is required.',
      });
    }

    const tokenHashHex = this.tokenService.sha256Hex(dto.token.trim());
    const correlationId =
      req.correlationId && isValidUuid(req.correlationId)
        ? req.correlationId
        : randomUUID();

    let accepted: AcceptExistingInvitationResponsePayload;
    try {
      accepted = await this.txManager.withAuthenticatedUserTransaction(session.userId, (tx) =>
        this.repo.acceptExistingUserInvitation(tx, {
          tokenHashHex,
          sessionId: session.sessionId!,
          correlationId,
          ipAddress: extractClientIp(req),
          userAgent: extractUserAgent(req),
        }),
      );
    } catch (err) {
      this.rethrowMappedPgError(err);
    }

    await this.sessionCache.evictSessionCache(session.sessionId).catch(() => undefined);

    const accessToken = this.tokenService.signAccessToken({
      userId: session.userId,
      sessionId: session.sessionId,
      activeTenantId: accepted.tenantId,
      activeMembershipId: accepted.membershipId,
      isPlatformSuperAdmin: false,
    });
    this.tokenService.setSessionCookies(res, { accessToken });

    return accepted;
  }

  async acceptNewUser(
    dto: AcceptNewUserInvitationDto,
    req: RequestWithAuthSession,
    res: Response,
  ): Promise<AcceptNewUserInvitationResponsePayload> {
    const tokenHashHex = this.tokenService.sha256Hex(dto.token.trim());
    const passwordHash = await this.passwordHashService.hashPassword(dto.password);
    const refreshSecret = this.tokenService.generateOpaqueSecret();
    const csrfSecret = this.tokenService.generateOpaqueSecret();
    const correlationId =
      req.correlationId && isValidUuid(req.correlationId)
        ? req.correlationId
        : randomUUID();

    let accepted: Awaited<ReturnType<TenantInvitationsRepository['acceptNewUserInvitation']>>;
    try {
      accepted = await this.repo.acceptNewUserInvitation({
        tokenHashHex,
        passwordHash,
        fullName: dto.fullName.trim(),
        phoneE164: dto.phoneE164 ?? null,
        refreshTokenHashHex: refreshSecret.tokenHashHex,
        csrfSecretHashHex: csrfSecret.tokenHashHex,
        idleTtlSeconds: this.config.auth.refreshIdleTtlSeconds,
        absoluteTtlSeconds: this.config.auth.sessionAbsoluteTtlSeconds,
        correlationId,
        ipAddress: extractClientIp(req),
        userAgent: extractUserAgent(req),
      });
    } catch (err) {
      this.rethrowMappedPgError(err);
    }

    const nowMs = Date.now();
    await this.sessionCache
      .cacheActiveSession({
        sessionId: accepted.sessionId,
        familyId: accepted.familyId,
        userId: accepted.userId,
        activeTenantId: accepted.tenantId,
        activeMembershipId: accepted.membershipId,
        isPlatformSuperAdmin: false,
        idleExpiresAtEpochMs: nowMs + this.config.auth.refreshIdleTtlSeconds * 1000,
        expiresAtEpochMs: nowMs + this.config.auth.sessionAbsoluteTtlSeconds * 1000,
      })
      .catch(() => undefined);

    const accessToken = this.tokenService.signAccessToken({
      userId: accepted.userId,
      sessionId: accepted.sessionId,
      activeTenantId: accepted.tenantId,
      activeMembershipId: accepted.membershipId,
      isPlatformSuperAdmin: false,
    });

    this.tokenService.setSessionCookies(res, {
      accessToken,
      refreshToken: refreshSecret.rawToken,
      csrfToken: csrfSecret.rawToken,
    });

    return {
      user: {
        id: accepted.userId,
        email: accepted.email,
        fullName: accepted.fullName,
      },
      invitationId: accepted.invitationId,
      tenantId: accepted.tenantId,
      tenantSlug: accepted.tenantSlug,
      tenantDisplayName: accepted.tenantDisplayName,
      membershipId: accepted.membershipId,
      membershipType: accepted.membershipType,
      targetRoleId: accepted.targetRoleId,
      sessionId: accepted.sessionId,
      tenantAuditLogId: accepted.tenantAuditLogId,
      authAuditLogId: accepted.authAuditLogId,
    };
  }

  async declineInvitation(
    dto: DeclineInvitationDto,
    req: RequestWithAuthSession,
  ): Promise<DeclineInvitationResponsePayload> {
    const session = req.authSession;
    if (!session?.userId) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Authenticated user session is required to decline an invitation.',
      });
    }

    const tokenHashHex = this.tokenService.sha256Hex(dto.token.trim());
    const correlationId =
      req.correlationId && isValidUuid(req.correlationId)
        ? req.correlationId
        : randomUUID();

    try {
      return await this.txManager.withAuthenticatedUserTransaction(session.userId, (tx) =>
        this.repo.declineInvitation(tx, {
          tokenHashHex,
          reason: dto.reason?.trim() || null,
          correlationId,
          ipAddress: extractClientIp(req),
          userAgent: extractUserAgent(req),
        }),
      );
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  private decodeCursor(rawCursor: string): CursorPayload {
    try {
      const json = Buffer.from(rawCursor.trim(), 'base64url').toString('utf8');
      const parsed = JSON.parse(json) as Partial<CursorPayload>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.createdAt !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(
          parsed.createdAt,
        ) ||
        Number.isNaN(Date.parse(parsed.createdAt)) ||
        !isValidUuid(parsed.id)
      ) {
        throw new Error('Invalid cursor structure');
      }
      const parsedDate = new Date(parsed.createdAt);
      if (
        parsed.createdAt.endsWith('Z') &&
        parsedDate.toISOString().slice(0, 10) !== parsed.createdAt.slice(0, 10)
      ) {
        throw new Error('Invalid calendar date');
      }
      return {
        createdAt: parsed.createdAt,
        id: parsed.id.trim().toLowerCase(),
      };
    } catch {
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'Invalid invitation pagination cursor.',
      });
    }
  }

  private rethrowMappedPgError(err: unknown): never {
    const pgErr = err as PgErrorShape | undefined;
    const msg = pgErr?.message ?? '';
    const code = pgErr?.code;

    if (code === '22007' || code === '22008') {
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'Invalid invitation pagination cursor.',
      });
    }

    if (msg.includes('RESEND_COOLDOWN_ACTIVE')) {
      throw new HttpException(
        {
          code: 'RESEND_COOLDOWN_ACTIVE',
          message: 'Please wait before resending this invitation.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (msg.includes('INVITATION_INVALID_OR_EXPIRED')) {
      throw new BadRequestException({
        code: 'INVITATION_INVALID_OR_EXPIRED',
        message: 'Invitation token is invalid or has expired.',
      });
    }

    if (msg.includes('CANNOT_INVITE_SELF')) {
      throw new UnprocessableEntityException({
        code: 'CANNOT_INVITE_SELF',
        message: 'Administrator cannot invite their own email address.',
      });
    }

    if (
      msg.includes('INVALID_ROLE_FOR_MEMBERSHIP_TYPE') ||
      msg.includes('INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN')
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_ROLE_FOR_MEMBERSHIP_TYPE',
        message: 'External memberships cannot be assigned administrative roles.',
      });
    }

    if (code === 'P0002') {
      if (msg.includes('ROLE_NOT_FOUND')) {
        throw new NotFoundException({
          code: 'ROLE_NOT_FOUND',
          message: 'Target role does not exist in the active organization.',
        });
      }
      throw new NotFoundException({
        code: 'INVITATION_NOT_FOUND',
        message: 'Workspace invitation not found.',
      });
    }

    if (code === '23505') {
      if (msg.includes('USER_ALREADY_REGISTERED_SIGN_IN_TO_ACCEPT')) {
        throw new ConflictException({
          code: 'USER_ALREADY_REGISTERED_SIGN_IN_TO_ACCEPT',
          message: 'An account with this email already exists. Sign in to accept the invitation.',
        });
      }
      if (msg.includes('MEMBER_ALREADY_EXISTS_IN_TENANT')) {
        throw new ConflictException({
          code: 'MEMBER_ALREADY_EXISTS_IN_TENANT',
          message: 'Recipient already holds a membership in this organization.',
        });
      }
      throw new ConflictException({
        code: 'INVITATION_ALREADY_PENDING',
        message: 'An active pending invitation already exists for this email address.',
      });
    }

    if (code === '23514') {
      if (msg.includes('RESEND_LIMIT_EXCEEDED')) {
        throw new UnprocessableEntityException({
          code: 'RESEND_LIMIT_EXCEEDED',
          message: 'Maximum invitation resend limit (10) reached.',
        });
      }
      throw new ConflictException({
        code: 'INVITATION_NOT_PENDING',
        message: 'Only PENDING invitations can be modified.',
      });
    }

    if (code === '42501') {
      const knownCodes = [
        'INSUFFICIENT_TENANT_PERMISSIONS',
        'GRANT_SUBSET_VIOLATION',
        'TENANT_SUSPENDED_OR_INACTIVE',
        'TENANT_MEMBERSHIP_DENIED',
        'TENANT_CONTEXT_FORBIDDEN',
        'INVITATION_EMAIL_MISMATCH',
        'EMAIL_NOT_VERIFIED',
        'CANNOT_ACCEPT_OWN_INVITATION',
        'PLATFORM_ADMIN_CANNOT_JOIN_TENANT',
        'USER_ACCOUNT_INACTIVE',
        'AUTHENTICATION_REQUIRED',
      ];
      for (const errCode of knownCodes) {
        if (msg.includes(errCode)) {
          throw new ForbiddenException({
            code: errCode,
            message: msg.replace(/^[^:]+:\s*/, '') || 'Invitation operation forbidden.',
          });
        }
      }
    }

    if (code === '22023') {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: msg.replace(/^[^:]+:\s*/, '') || 'Invalid invitation input.',
      });
    }

    throw err;
  }
}
