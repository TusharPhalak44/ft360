import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class ListSubscriptionsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number = 0;
}

export class SubscriptionModuleInputDto {
  @IsString()
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
  moduleKey!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  seatLimit?: number | null;
}

export class SubscriptionAddonInputDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  addonCode!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  quantity?: number = 1;
}

export class CreateSubscriptionDto {
  @IsUUID()
  planId!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => SubscriptionModuleInputDto)
  modules?: SubscriptionModuleInputDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => SubscriptionAddonInputDto)
  addons?: SubscriptionAddonInputDto[];

  @IsOptional()
  @IsBoolean()
  startTrial?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(90)
  trialDays?: number;

  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(120)
  idempotencyKey?: string;
}

export class VersionedLifecycleActionDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion!: number;

  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(120)
  idempotencyKey?: string;
}

export class UpgradeSubscriptionDto extends VersionedLifecycleActionDto {
  @IsOptional()
  @IsUUID()
  targetPlanId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => SubscriptionModuleInputDto)
  addModules?: SubscriptionModuleInputDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => SubscriptionAddonInputDto)
  addAddons?: SubscriptionAddonInputDto[];
}

export class ModuleSeatLimitUpdateDto {
  @IsString()
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
  moduleKey!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  seatLimit!: number;
}

export class DowngradeSubscriptionDto extends VersionedLifecycleActionDto {
  @IsOptional()
  @IsUUID()
  targetPlanId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  removeModuleKeys?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  removeAddonCodes?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => ModuleSeatLimitUpdateDto)
  moduleSeatLimits?: ModuleSeatLimitUpdateDto[];

  @IsOptional()
  @IsIn(['IMMEDIATE', 'PERIOD_END'])
  effectiveAt?: 'IMMEDIATE' | 'PERIOD_END';
}

export class CancelSubscriptionDto extends VersionedLifecycleActionDto {
  @IsOptional()
  @IsBoolean()
  immediate?: boolean;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class CancelSubscriptionItemDto {
  @IsOptional()
  @IsBoolean()
  immediate?: boolean;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class ReasonedLifecycleActionDto extends VersionedLifecycleActionDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}
