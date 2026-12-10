import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import type { InvitationStatus, MembershipType } from '@ft360/shared-types';

export const INVITATION_STATUSES: readonly InvitationStatus[] = [
  'PENDING',
  'ACCEPTED',
  'EXPIRED',
  'REVOKED',
  'DECLINED',
] as const;

export const INVITATION_MEMBERSHIP_TYPES: readonly MembershipType[] = [
  'INTERNAL',
  'CLIENT_PORTAL',
  'PARTNER',
] as const;

export class ListWorkspaceInvitationsQueryDto {
  @ApiPropertyOptional({ enum: INVITATION_STATUSES })
  @IsOptional()
  @IsIn(INVITATION_STATUSES)
  status?: InvitationStatus;

  @ApiPropertyOptional({ maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ maxLength: 256 })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class CreateWorkspaceInvitationDto {
  @ApiProperty({ example: 'teammate@acme.example' })
  @IsEmail()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @MaxLength(254)
  email!: string;

  @ApiPropertyOptional({ enum: INVITATION_MEMBERSHIP_TYPES, default: 'INTERNAL' })
  @IsOptional()
  @IsIn(INVITATION_MEMBERSHIP_TYPES)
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

export class RevokeWorkspaceInvitationDto {
  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(500)
  reason?: string;
}

export class ExpireStaleInvitationsDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 500, default: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  batchSize?: number;
}

export class PreviewInvitationQueryDto {
  @ApiProperty({ maxLength: 256 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;
}

export class AcceptExistingInvitationDto {
  @ApiProperty({ maxLength: 256 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;
}

export class AcceptNewUserInvitationDto {
  @ApiProperty({ maxLength: 256 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;

  @ApiProperty({ example: 'Alice Teammate', minLength: 2, maxLength: 160 })
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @Length(2, 160)
  fullName!: string;

  @ApiProperty({ minLength: 12, maxLength: 128 })
  @IsString()
  @IsNotEmpty()
  @MinLength(12)
  @MaxLength(128)
  password!: string;

  @ApiPropertyOptional({ example: '+14155550100' })
  @IsOptional()
  @IsString()
  @Matches(/^\+[1-9]\d{6,14}$/, { message: 'phoneE164 must be a valid E.164 phone number' })
  phoneE164?: string;
}

export class DeclineInvitationDto {
  @ApiProperty({ maxLength: 256 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(500)
  reason?: string;
}

export {
  ListWorkspaceInvitationsQueryDto as ListInvitationsQueryDto,
  CreateWorkspaceInvitationDto as CreateInvitationDto,
  RevokeWorkspaceInvitationDto as RevokeInvitationDto,
};
