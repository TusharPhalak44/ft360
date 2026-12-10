import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type {
  CompleteOnboardingRequest,
  MembershipType,
  OnboardingStepId,
  OnboardingTeamInviteInput,
  UpdateOnboardingStepPayload,
} from '@ft360/shared-types';

export const ALLOWED_ONBOARDING_STEPS: readonly OnboardingStepId[] = [
  'org-profile',
  'org-settings',
  'org-branding',
  'team-invites',
] as const;

export class OnboardingStepParamDto {
  @ApiProperty({
    description: 'Onboarding step identifier',
    enum: ALLOWED_ONBOARDING_STEPS,
    example: 'org-profile',
  })
  @IsNotEmpty()
  @IsIn(ALLOWED_ONBOARDING_STEPS, {
    message: 'step must be one of: org-profile, org-settings, org-branding, team-invites',
  })
  step!: OnboardingStepId;
}

export class OnboardingTeamInviteDto implements OnboardingTeamInviteInput {
  @ApiProperty({ example: 'teammate@acme.example' })
  @IsEmail()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @MaxLength(254)
  email!: string;

  @ApiPropertyOptional({ enum: ['INTERNAL', 'CLIENT_PORTAL', 'PARTNER'], default: 'INTERNAL' })
  @IsOptional()
  @IsIn(['INTERNAL', 'CLIENT_PORTAL', 'PARTNER'])
  membershipType?: MembershipType;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  targetRoleId!: string;

  @ApiPropertyOptional({ example: 'Account Executive', maxLength: 120 })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(120)
  jobTitle?: string | null;
}

export class UpdateOnboardingStepDto implements UpdateOnboardingStepPayload {
  @ApiPropertyOptional({
    description: 'Whether to skip this step (allowed for org-branding and team-invites only)',
    example: false,
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  skipped?: boolean;

  @ApiPropertyOptional({
    description: 'Step-specific payload data',
  })
  @IsOptional()
  @IsObject()
  payload?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Team invitations to issue atomically on the team-invites step',
    type: [OnboardingTeamInviteDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => OnboardingTeamInviteDto)
  invitations?: OnboardingTeamInviteDto[];

  @ApiProperty({
    description: 'Expected current version of the onboarding state for optimistic concurrency control',
    example: 1,
    minimum: 1,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion!: number;
}

export class CompleteOnboardingDto implements CompleteOnboardingRequest {
  @ApiProperty({
    description: 'Expected current version of the onboarding state for optimistic concurrency control',
    example: 2,
    minimum: 1,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion!: number;
}
