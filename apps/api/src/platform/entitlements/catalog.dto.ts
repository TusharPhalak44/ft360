import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import type {
  BillingInterval,
  FeatureCatalogItem,
  FeatureValueType,
  ModuleCatalogItem,
  ModuleLifecycleStatus,
  PlanDefinition,
  PlanKind,
  SeatScope,
  TrialScope,
} from '@ft360/shared-types';
import type { PlanFeatureMapping, PlanModuleMapping } from './catalog.repository';

export const MODULE_CODE_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class CatalogPaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 50;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number = 0;
}

export class CatalogFeaturesQueryDto extends CatalogPaginationQueryDto {
  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
  moduleCode?: string;
}

export interface PublicCatalogModuleDto {
  readonly id: string;
  readonly moduleKey: string;
  readonly displayName: string;
  readonly description: string;
  readonly lifecycleStatus: ModuleLifecycleStatus;
  readonly isCore: boolean;
  readonly sortOrder: number;
}

export interface PublicCatalogFeatureDto {
  readonly id: string;
  readonly moduleId: string;
  readonly featureKey: string;
  readonly displayName: string;
  readonly description: string;
  readonly valueType: FeatureValueType;
  readonly defaultLimit: number | null;
}

export interface PublicCatalogPlanDto {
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
}

export interface PaginatedCatalogResponse<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

export interface CatalogModuleDetailDto extends PublicCatalogModuleDto {
  readonly features: readonly PublicCatalogFeatureDto[];
}

export interface CatalogPlanDetailDto extends PublicCatalogPlanDto {
  readonly modules: readonly PlanModuleMapping[];
  readonly features: readonly PlanFeatureMapping[];
}

export function toPublicModuleDto(mod: ModuleCatalogItem): PublicCatalogModuleDto {
  return {
    id: mod.id,
    moduleKey: mod.moduleKey,
    displayName: mod.displayName,
    description: mod.description,
    lifecycleStatus: mod.lifecycleStatus,
    isCore: mod.isCore,
    sortOrder: mod.sortOrder,
  };
}

export function toPublicFeatureDto(feat: FeatureCatalogItem): PublicCatalogFeatureDto {
  return {
    id: feat.id,
    moduleId: feat.moduleId,
    featureKey: feat.featureKey,
    displayName: feat.displayName,
    description: feat.description,
    valueType: feat.valueType,
    defaultLimit: feat.defaultLimit,
  };
}

export function toPublicPlanDto(plan: PlanDefinition): PublicCatalogPlanDto {
  return {
    id: plan.id,
    planCode: plan.planCode,
    version: plan.version,
    name: plan.name,
    description: plan.description,
    planKind: plan.planKind,
    billingInterval: plan.billingInterval,
    priceCents: plan.priceCents,
    currency: plan.currency,
    trialScope: plan.trialScope,
    trialDays: plan.trialDays,
    graceDays: plan.graceDays,
    seatScope: plan.seatScope,
    defaultSeatLimit: plan.defaultSeatLimit,
    isAllAccess: plan.isAllAccess,
  };
}
