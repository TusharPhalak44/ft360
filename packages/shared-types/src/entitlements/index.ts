export type ModuleLifecycleStatus = 'DRAFT' | 'ACTIVE' | 'DEPRECATED' | 'RETIRED';
export type FeatureValueType = 'BOOLEAN' | 'LIMIT';
export type PlanKind = 'SINGLE_MODULE' | 'BUNDLE' | 'ALL_ACCESS' | 'CUSTOM';
export type BillingInterval = 'MONTHLY' | 'ANNUAL' | 'CUSTOM';
export type TrialScope = 'WORKSPACE' | 'MODULE';
export type SeatScope = 'WORKSPACE' | 'MODULE';
export type AddonKind = 'FEATURE' | 'SEATS' | 'QUOTA';
export type SubscriptionStatus =
  | 'TRIALING'
  | 'ACTIVE'
  | 'PAST_DUE'
  | 'SUSPENDED'
  | 'CANCELLED'
  | 'EXPIRED';
export type OverrideKind =
  | 'ENABLE_MODULE'
  | 'DISABLE_MODULE'
  | 'SET_FEATURE'
  | 'SET_SEAT_LIMIT'
  | 'SET_QUOTA';

export interface ModuleCatalogItem {
  readonly id: string;
  readonly moduleKey: string;
  readonly displayName: string;
  readonly description: string;
  readonly lifecycleStatus: ModuleLifecycleStatus;
  readonly isCore: boolean;
  readonly sortOrder: number;
}

export interface FeatureCatalogItem {
  readonly id: string;
  readonly moduleId: string;
  readonly featureKey: string;
  readonly displayName: string;
  readonly description: string;
  readonly valueType: FeatureValueType;
  readonly defaultLimit: number | null;
  readonly isActive: boolean;
}

export interface PlanDefinition {
  readonly id: string;
  readonly planCode: string;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  readonly planKind: PlanKind;
  readonly billingInterval: BillingInterval;
  readonly priceCents: number;
  readonly currency: string;
  readonly trialScope: TrialScope;
  readonly trialDays: number;
  readonly graceDays: number;
  readonly seatScope: SeatScope;
  readonly defaultSeatLimit: number | null;
  readonly isAllAccess: boolean;
  readonly tenantId: string | null;
  readonly isActive: boolean;
}

export interface EffectiveModuleEntitlement {
  readonly enabled: boolean;
  readonly status: SubscriptionStatus | 'CORE';
  readonly seatLimit: number | null;
  readonly source: 'CORE' | 'PLAN' | 'ALL_ACCESS' | 'SUBSCRIPTION_ITEM' | 'OVERRIDE';
}

export interface EffectiveFeatureEntitlement {
  readonly enabled: boolean;
  readonly limitValue: number | null;
  readonly source: 'PLAN' | 'ADDON' | 'OVERRIDE';
}

export interface EffectiveQuotaEntitlement {
  readonly limit: number | null;
  readonly period: 'MONTHLY' | 'DAILY' | 'LIFETIME';
  readonly source: 'PLAN' | 'ADDON' | 'OVERRIDE';
}

export interface EffectiveEntitlementsSnapshot {
  readonly tenantId: string;
  readonly entitlementVersion: number;
  readonly subscriptionStatus: SubscriptionStatus | 'NONE';
  readonly modules: Record<string, EffectiveModuleEntitlement>;
  readonly features: Record<string, EffectiveFeatureEntitlement>;
  readonly quotas: Record<string, EffectiveQuotaEntitlement>;
  readonly computedAt: string;
}
