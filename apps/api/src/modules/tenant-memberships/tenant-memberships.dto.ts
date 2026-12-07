import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { MembershipStatus, MembershipType } from '@ft360/shared-types';

export const DIRECTORY_MEMBERSHIP_STATUSES: readonly MembershipStatus[] = [
  'INVITED',
  'ACTIVE',
  'SUSPENDED',
  'REVOKED',
] as const;

export const DIRECTORY_MEMBERSHIP_TYPES: readonly MembershipType[] = [
  'INTERNAL',
  'CLIENT_PORTAL',
  'PARTNER',
] as const;

export class ListWorkspaceMembersQueryDto {
  @ApiPropertyOptional({ enum: DIRECTORY_MEMBERSHIP_STATUSES })
  @IsOptional()
  @IsIn(DIRECTORY_MEMBERSHIP_STATUSES)
  status?: MembershipStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  roleId?: string;

  @ApiPropertyOptional({ enum: DIRECTORY_MEMBERSHIP_TYPES })
  @IsOptional()
  @IsIn(DIRECTORY_MEMBERSHIP_TYPES)
  membershipType?: MembershipType;

  @ApiPropertyOptional({
    description: 'Case-insensitive prefix/substring match across name, email, or job title',
    maxLength: 100,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    description: 'Opaque base64url keyset pagination cursor',
    maxLength: 256,
  })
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
