import { BadRequestException, ConflictException } from '@nestjs/common';
import type { BillingInterval, PlanDefinition, SubscriptionStatus } from '@ft360/shared-types';

const ENTITLED_STATUSES = new Set<SubscriptionStatus>(['TRIALING', 'ACTIVE', 'PAST_DUE']);

export function calculateNextBillingPeriod(
  from: Date,
  interval: BillingInterval,
  customDays = 30,
): { start: Date; end: Date } {
  const start = new Date(from.getTime());
  const end = new Date(from.getTime());

  if (interval === 'ANNUAL') {
    end.setUTCFullYear(end.getUTCFullYear() + 1);
  } else if (interval === 'MONTHLY') {
    end.setUTCMonth(end.getUTCMonth() + 1);
  } else {
    end.setUTCDate(end.getUTCDate() + Math.max(1, customDays));
  }

  return { start, end };
}

export function assertCanActivate(status: SubscriptionStatus): void {
  if (status !== 'TRIALING' && status !== 'PAST_DUE') {
    throw new ConflictException({
      code: 'SUBSCRIPTION_ACTIVATION_INVALID_STATE',
      message: `Cannot activate subscription in status '${status}'. Only TRIALING or PAST_DUE subscriptions can be activated.`,
    });
  }
}

export function assertCanRenew(status: SubscriptionStatus): void {
  if (status !== 'ACTIVE' && status !== 'PAST_DUE') {
    throw new ConflictException({
      code: 'SUBSCRIPTION_RENEWAL_INVALID_STATE',
      message: `Cannot renew subscription in status '${status}'. Only ACTIVE or PAST_DUE subscriptions can be renewed.`,
    });
  }
}

export function assertCanModifyPlanOrModules(status: SubscriptionStatus): void {
  if (status !== 'TRIALING' && status !== 'ACTIVE') {
    throw new ConflictException({
      code: 'SUBSCRIPTION_MODIFICATION_INVALID_STATE',
      message: `Cannot upgrade or downgrade subscription in status '${status}'.`,
    });
  }
}

export function assertCanCancel(status: SubscriptionStatus): void {
  if (!ENTITLED_STATUSES.has(status)) {
    throw new ConflictException({
      code: 'SUBSCRIPTION_CANCELLATION_INVALID_STATE',
      message: `Cannot cancel subscription in status '${status}'.`,
    });
  }
}

export function assertCanSuspend(status: SubscriptionStatus): void {
  if (!ENTITLED_STATUSES.has(status)) {
    throw new ConflictException({
      code: 'SUBSCRIPTION_SUSPENSION_INVALID_STATE',
      message: `Cannot suspend subscription in status '${status}'.`,
    });
  }
}

export function assertCanReactivate(status: SubscriptionStatus): void {
  if (status === 'EXPIRED') {
    throw new ConflictException({
      code: 'SUBSCRIPTION_EXPIRED_CANNOT_REACTIVATE',
      message: 'Expired subscriptions cannot be reactivated; create a new subscription.',
    });
  }
  if (status !== 'SUSPENDED' && status !== 'CANCELLED') {
    throw new ConflictException({
      code: 'SUBSCRIPTION_REACTIVATION_INVALID_STATE',
      message: `Cannot reactivate subscription in status '${status}'.`,
    });
  }
}

export function validatePlanAvailableForTenant(
  plan: PlanDefinition | null,
  tenantId: string,
): asserts plan is PlanDefinition {
  if (!plan || !plan.isActive) {
    throw new BadRequestException({
      code: 'INVALID_OR_INACTIVE_PLAN',
      message: 'Target plan does not exist or is not active.',
    });
  }
  if (plan.tenantId !== null && plan.tenantId !== tenantId) {
    throw new BadRequestException({
      code: 'PLAN_NOT_AVAILABLE_FOR_TENANT',
      message: 'Target plan is not available for this organization.',
    });
  }
}
