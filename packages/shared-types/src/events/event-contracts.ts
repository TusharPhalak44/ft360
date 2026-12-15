import {
  type DomainEventEnvelope,
  isIsoTimestamp,
  isNonEmptyString,
  isPlainObject,
  isUuidString,
  parseEventTypeVersion,
} from './domain-event';

export const DOMAIN_EVENT_TYPES = {
  TENANT_MEMBERSHIP_INVITED_V1: 'tenant.membership.invited.v1',
  TENANT_MEMBERSHIP_ACTIVATED_V1: 'tenant.membership.activated.v1',
  TENANT_MEMBERSHIP_STATUS_CHANGED_V1: 'tenant.membership.status_changed.v1',
  TENANT_MEMBERSHIP_LEFT_V1: 'tenant.membership.left.v1',
  TENANT_OWNERSHIP_TRANSFERRED_V1: 'tenant.ownership.transferred.v1',
  TENANT_INVITATION_EXPIRED_V1: 'tenant.invitation.expired.v1',
  TENANT_ROLE_ASSIGNED_V1: 'tenant.role.assigned.v1',
  PLATFORM_SYSTEM_PING_V1: 'platform.system.ping.v1',
  PLATFORM_SUBSCRIPTION_CREATED_V1: 'platform.subscription.created.v1',
  PLATFORM_SUBSCRIPTION_ACTIVATED_V1: 'platform.subscription.activated.v1',
  PLATFORM_SUBSCRIPTION_RENEWED_V1: 'platform.subscription.renewed.v1',
  PLATFORM_SUBSCRIPTION_UPGRADED_V1: 'platform.subscription.upgraded.v1',
  PLATFORM_SUBSCRIPTION_DOWNGRADED_V1: 'platform.subscription.downgraded.v1',
  PLATFORM_SUBSCRIPTION_CANCELLED_V1: 'platform.subscription.cancelled.v1',
  PLATFORM_SUBSCRIPTION_ITEM_CANCELLED_V1: 'platform.subscription.item_cancelled.v1',
  PLATFORM_SUBSCRIPTION_SUSPENDED_V1: 'platform.subscription.suspended.v1',
  PLATFORM_SUBSCRIPTION_REACTIVATED_V1: 'platform.subscription.reactivated.v1',
  PLATFORM_SUBSCRIPTION_EXPIRED_V1: 'platform.subscription.expired.v1',
  PLATFORM_ENTITLEMENT_OVERRIDE_CREATED_V1: 'platform.entitlement.override_created.v1',
  PLATFORM_ENTITLEMENT_OVERRIDE_REVOKED_V1: 'platform.entitlement.override_revoked.v1',
  PLATFORM_USAGE_THRESHOLD_CROSSED_V1: 'platform.usage.threshold_crossed.v1',
} as const;

export type KnownDomainEventType =
  (typeof DOMAIN_EVENT_TYPES)[keyof typeof DOMAIN_EVENT_TYPES];

export interface TenantMembershipInvitedPayload extends Record<string, unknown> {
  invitationId: string;
  invitedEmail: string;
  membershipType: string;
  invitedByUserId: string;
  expiresAt: string;
}

export interface TenantMembershipActivatedPayload extends Record<string, unknown> {
  membershipId: string;
  userId: string;
  activatedByUserId: string;
  viaInvitationId?: string | null;
}

export interface TenantMembershipStatusChangedPayload extends Record<string, unknown> {
  membershipId: string;
  previousStatus: string;
  currentStatus: string;
  reason: string;
  changedByUserId: string;
}

export interface TenantMembershipLeftPayload extends Record<string, unknown> {
  membershipId: string;
  userId: string;
  reason?: string | null;
}

export interface TenantOwnershipTransferredPayload extends Record<string, unknown> {
  previousOwnerMembershipId: string;
  newOwnerMembershipId: string;
  transferredByUserId: string;
  reason: string;
}

export interface TenantInvitationExpiredPayload extends Record<string, unknown> {
  expiredCount: number;
  sweepTimestamp: string;
}

export interface TenantRoleAssignedPayload extends Record<string, unknown> {
  membershipId: string;
  roleIds: string[];
  assignedByUserId: string;
}

export interface PlatformSystemPingPayload extends Record<string, unknown> {
  probeId: string;
  message: string;
}

export interface PlatformSubscriptionLifecyclePayload extends Record<string, unknown> {
  subscriptionId: string;
  planId: string;
  previousStatus: string | null;
  currentStatus: string;
  entitlementVersion: number;
  actorUserId?: string | null;
  reason?: string | null;
  moduleKeys?: string[];
  itemId?: string | null;
  moduleKey?: string | null;
}

export interface DomainEventPayloadMap {
  [DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_INVITED_V1]: TenantMembershipInvitedPayload;
  [DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_ACTIVATED_V1]: TenantMembershipActivatedPayload;
  [DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_STATUS_CHANGED_V1]: TenantMembershipStatusChangedPayload;
  [DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_LEFT_V1]: TenantMembershipLeftPayload;
  [DOMAIN_EVENT_TYPES.TENANT_OWNERSHIP_TRANSFERRED_V1]: TenantOwnershipTransferredPayload;
  [DOMAIN_EVENT_TYPES.TENANT_INVITATION_EXPIRED_V1]: TenantInvitationExpiredPayload;
  [DOMAIN_EVENT_TYPES.TENANT_ROLE_ASSIGNED_V1]: TenantRoleAssignedPayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1]: PlatformSystemPingPayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_CREATED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_ACTIVATED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_RENEWED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_UPGRADED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_DOWNGRADED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_CANCELLED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_ITEM_CANCELLED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_SUSPENDED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_REACTIVATED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_EXPIRED_V1]: PlatformSubscriptionLifecyclePayload;
  [DOMAIN_EVENT_TYPES.PLATFORM_ENTITLEMENT_OVERRIDE_CREATED_V1]: Record<string, unknown>;
  [DOMAIN_EVENT_TYPES.PLATFORM_ENTITLEMENT_OVERRIDE_REVOKED_V1]: Record<string, unknown>;
  [DOMAIN_EVENT_TYPES.PLATFORM_USAGE_THRESHOLD_CROSSED_V1]: Record<string, unknown>;
}

export type TypedDomainEventEnvelope<TEventType extends KnownDomainEventType> =
  DomainEventEnvelope<DomainEventPayloadMap[TEventType], TEventType>;

export type PayloadValidator<TPayload extends Record<string, unknown> = Record<string, unknown>> = (
  payload: Record<string, unknown>,
) => string[];

export interface EventContractDefinition<
  TEventType extends KnownDomainEventType = KnownDomainEventType,
> {
  readonly eventType: TEventType;
  readonly eventVersion: number;
  readonly producerModule: string;
  readonly aggregateType: string;
  readonly description: string;
  readonly validatePayload: PayloadValidator<DomainEventPayloadMap[TEventType]>;
}

function validateRequiredUuid(
  payload: Record<string, unknown>,
  field: string,
  errors: string[],
): void {
  if (!isUuidString(payload[field])) {
    errors.push(`payload.${field} must be a valid UUID`);
  }
}

function validateRequiredString(
  payload: Record<string, unknown>,
  field: string,
  errors: string[],
): void {
  if (!isNonEmptyString(payload[field])) {
    errors.push(`payload.${field} must be a non-empty string`);
  }
}

function validateSubscriptionLifecyclePayload(payload: Record<string, unknown>): string[] {
  const errors: string[] = [];
  validateRequiredUuid(payload, 'subscriptionId', errors);
  validateRequiredUuid(payload, 'planId', errors);
  validateRequiredString(payload, 'currentStatus', errors);
  if (typeof payload.entitlementVersion !== 'number' || !Number.isInteger(payload.entitlementVersion) || payload.entitlementVersion < 1) {
    errors.push('payload.entitlementVersion must be a positive integer');
  }
  return errors;
}

function makeSubscriptionEventContract<T extends KnownDomainEventType>(
  eventType: T,
  description: string,
): EventContractDefinition<T> {
  return {
    eventType,
    eventVersion: 1,
    producerModule: 'platform-entitlements',
    aggregateType: 'subscription',
    description,
    validatePayload: validateSubscriptionLifecyclePayload,
  };
}

export const EVENT_CONTRACT_REGISTRY: Record<
  KnownDomainEventType,
  EventContractDefinition
> = {
  [DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_INVITED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_INVITED_V1,
    eventVersion: 1,
    producerModule: 'tenant-invitations',
    aggregateType: 'tenant_invitation',
    description: 'Emitted when a workspace invitation is issued or re-issued.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredUuid(payload, 'invitationId', errors);
      validateRequiredString(payload, 'invitedEmail', errors);
      validateRequiredString(payload, 'membershipType', errors);
      validateRequiredUuid(payload, 'invitedByUserId', errors);
      if (!isIsoTimestamp(payload.expiresAt)) {
        errors.push('payload.expiresAt must be a valid ISO timestamp');
      }
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_ACTIVATED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_ACTIVATED_V1,
    eventVersion: 1,
    producerModule: 'tenant-invitations',
    aggregateType: 'tenant_membership',
    description: 'Emitted when an invited or pending tenant membership becomes active.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredUuid(payload, 'membershipId', errors);
      validateRequiredUuid(payload, 'userId', errors);
      validateRequiredUuid(payload, 'activatedByUserId', errors);
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_STATUS_CHANGED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_STATUS_CHANGED_V1,
    eventVersion: 1,
    producerModule: 'tenant-memberships',
    aggregateType: 'tenant_membership',
    description: 'Emitted when a tenant membership transitions status (suspend, reactivate, revoke).',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredUuid(payload, 'membershipId', errors);
      validateRequiredString(payload, 'previousStatus', errors);
      validateRequiredString(payload, 'currentStatus', errors);
      validateRequiredString(payload, 'reason', errors);
      validateRequiredUuid(payload, 'changedByUserId', errors);
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_LEFT_V1]: {
    eventType: DOMAIN_EVENT_TYPES.TENANT_MEMBERSHIP_LEFT_V1,
    eventVersion: 1,
    producerModule: 'tenant-memberships',
    aggregateType: 'tenant_membership',
    description: 'Emitted when a member voluntarily leaves a workspace.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredUuid(payload, 'membershipId', errors);
      validateRequiredUuid(payload, 'userId', errors);
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.TENANT_OWNERSHIP_TRANSFERRED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.TENANT_OWNERSHIP_TRANSFERRED_V1,
    eventVersion: 1,
    producerModule: 'tenant-memberships',
    aggregateType: 'tenant',
    description: 'Emitted when workspace primary ownership is transferred.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredUuid(payload, 'previousOwnerMembershipId', errors);
      validateRequiredUuid(payload, 'newOwnerMembershipId', errors);
      validateRequiredUuid(payload, 'transferredByUserId', errors);
      validateRequiredString(payload, 'reason', errors);
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.TENANT_INVITATION_EXPIRED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.TENANT_INVITATION_EXPIRED_V1,
    eventVersion: 1,
    producerModule: 'tenant-invitations',
    aggregateType: 'tenant_invitation',
    description: 'Emitted when scheduled maintenance sweeps expired workspace invitations.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      if (typeof payload.expiredCount !== 'number' || payload.expiredCount < 0) {
        errors.push('payload.expiredCount must be a non-negative number');
      }
      if (!isIsoTimestamp(payload.sweepTimestamp)) {
        errors.push('payload.sweepTimestamp must be a valid ISO timestamp');
      }
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.TENANT_ROLE_ASSIGNED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.TENANT_ROLE_ASSIGNED_V1,
    eventVersion: 1,
    producerModule: 'roles',
    aggregateType: 'tenant_membership',
    description: 'Emitted when role assignments for a tenant membership are replaced.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredUuid(payload, 'membershipId', errors);
      validateRequiredUuid(payload, 'assignedByUserId', errors);
      if (!Array.isArray(payload.roleIds) || payload.roleIds.some((id) => !isUuidString(id))) {
        errors.push('payload.roleIds must be an array of valid UUIDs');
      }
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1]: {
    eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
    eventVersion: 1,
    producerModule: 'platform-events',
    aggregateType: 'platform_probe',
    description: 'Internal platform diagnostic event for verifying outbox and worker delivery.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredString(payload, 'probeId', errors);
      validateRequiredString(payload, 'message', errors);
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_CREATED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_CREATED_V1,
    'Emitted when a workspace subscription is created.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_ACTIVATED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_ACTIVATED_V1,
    'Emitted when a trialing or past-due subscription is activated.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_RENEWED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_RENEWED_V1,
    'Emitted when a workspace subscription renews for the next billing period.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_UPGRADED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_UPGRADED_V1,
    'Emitted when a workspace subscription is upgraded (plan, modules, limits, or add-ons).',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_DOWNGRADED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_DOWNGRADED_V1,
    'Emitted when a workspace subscription is downgraded or scheduled for downgrade.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_CANCELLED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_CANCELLED_V1,
    'Emitted when a workspace subscription is cancelled.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_ITEM_CANCELLED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_ITEM_CANCELLED_V1,
    'Emitted when an individual module item on a subscription is cancelled.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_SUSPENDED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_SUSPENDED_V1,
    'Emitted when a workspace subscription is suspended.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_REACTIVATED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_REACTIVATED_V1,
    'Emitted when a suspended or pending-cancel subscription is reactivated.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_EXPIRED_V1]: makeSubscriptionEventContract(
    DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_EXPIRED_V1,
    'Emitted when a subscription or trial expires.',
  ),
  [DOMAIN_EVENT_TYPES.PLATFORM_ENTITLEMENT_OVERRIDE_CREATED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.PLATFORM_ENTITLEMENT_OVERRIDE_CREATED_V1,
    eventVersion: 1,
    producerModule: 'platform-entitlements',
    aggregateType: 'entitlement_override',
    description: 'Emitted when an administrative entitlement override is created.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredUuid(payload, 'overrideId', errors);
      validateRequiredString(payload, 'targetKey', errors);
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.PLATFORM_ENTITLEMENT_OVERRIDE_REVOKED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.PLATFORM_ENTITLEMENT_OVERRIDE_REVOKED_V1,
    eventVersion: 1,
    producerModule: 'platform-entitlements',
    aggregateType: 'entitlement_override',
    description: 'Emitted when an administrative entitlement override is revoked.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredUuid(payload, 'overrideId', errors);
      return errors;
    },
  },
  [DOMAIN_EVENT_TYPES.PLATFORM_USAGE_THRESHOLD_CROSSED_V1]: {
    eventType: DOMAIN_EVENT_TYPES.PLATFORM_USAGE_THRESHOLD_CROSSED_V1,
    eventVersion: 1,
    producerModule: 'platform-entitlements',
    aggregateType: 'usage_meter',
    description: 'Emitted when tenant usage crosses a configured threshold.',
    validatePayload: (payload) => {
      const errors: string[] = [];
      validateRequiredString(payload, 'meterKey', errors);
      return errors;
    },
  },
};

export function isKnownDomainEventType(eventType: string): eventType is KnownDomainEventType {
  return Object.prototype.hasOwnProperty.call(EVENT_CONTRACT_REGISTRY, eventType);
}

export function getEventContract(
  eventType: string,
): EventContractDefinition | undefined {
  if (!isKnownDomainEventType(eventType)) {
    return undefined;
  }
  return EVENT_CONTRACT_REGISTRY[eventType];
}

export type DomainEventValidationResult =
  | { valid: true; envelope: DomainEventEnvelope }
  | { valid: false; errors: string[] };

export interface ValidateEnvelopeOptions {
  readonly requireKnownContract?: boolean;
}

export function validateDomainEventEnvelope(
  input: unknown,
  options: ValidateEnvelopeOptions = { requireKnownContract: true },
): DomainEventValidationResult {
  if (!isPlainObject(input)) {
    return { valid: false, errors: ['Event envelope must be a plain object'] };
  }

  const errors: string[] = [];

  if (!isUuidString(input.eventId)) {
    errors.push('eventId must be a valid UUID');
  }

  const eventType = input.eventType;
  if (!isNonEmptyString(eventType)) {
    errors.push('eventType must be a non-empty string');
  } else {
    const parsedVersion = parseEventTypeVersion(eventType);
    if (parsedVersion === null) {
      errors.push(
        'eventType must follow <domain>.<aggregate>.<action>.v<version> naming convention',
      );
    } else if (input.eventVersion !== parsedVersion) {
      errors.push(
        `eventVersion (${String(input.eventVersion)}) must match eventType version suffix v${parsedVersion}`,
      );
    }
  }

  if (
    typeof input.eventVersion !== 'number' ||
    !Number.isInteger(input.eventVersion) ||
    input.eventVersion < 1
  ) {
    errors.push('eventVersion must be a positive integer');
  }

  if (!isUuidString(input.tenantId)) {
    errors.push('tenantId must be a valid UUID');
  }

  if (
    input.organizationId !== undefined &&
    input.organizationId !== null &&
    !isUuidString(input.organizationId)
  ) {
    errors.push('organizationId must be a valid UUID when provided');
  }

  if (!isNonEmptyString(input.aggregateType)) {
    errors.push('aggregateType must be a non-empty string');
  }

  if (!isNonEmptyString(input.aggregateId)) {
    errors.push('aggregateId must be a non-empty string');
  }

  if (!isIsoTimestamp(input.occurredAt)) {
    errors.push('occurredAt must be a valid ISO-8601 timestamp');
  }

  if (!isNonEmptyString(input.producerModule)) {
    errors.push('producerModule must be a non-empty string');
  }

  if (!isNonEmptyString(input.correlationId)) {
    errors.push('correlationId must be a non-empty string');
  }

  if (
    input.causationId !== undefined &&
    input.causationId !== null &&
    !isNonEmptyString(input.causationId)
  ) {
    errors.push('causationId must be a non-empty string when provided');
  }

  if (!isPlainObject(input.payload)) {
    errors.push('payload must be a plain object');
  }

  if (
    input.metadata !== undefined &&
    input.metadata !== null &&
    !isPlainObject(input.metadata)
  ) {
    errors.push('metadata must be a plain object when provided');
  }

  if (isNonEmptyString(eventType)) {
    const contract = getEventContract(eventType);
    if (!contract) {
      if (options.requireKnownContract !== false) {
        errors.push(`Unknown domain event contract: ${eventType}`);
      }
    } else if (isPlainObject(input.payload)) {
      if (contract.eventVersion !== input.eventVersion) {
        errors.push(
          `Contract ${eventType} requires eventVersion=${contract.eventVersion}`,
        );
      }
      errors.push(...contract.validatePayload(input.payload));
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    envelope: input as unknown as DomainEventEnvelope,
  };
}
