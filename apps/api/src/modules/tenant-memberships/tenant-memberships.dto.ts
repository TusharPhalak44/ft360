import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type {
  MembershipStatus,
  MembershipType,
  UpdateMemberMetadataRequest,
  UpdateMemberRolesRequest,
} from '@ft360/shared-types';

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

export class UpdateWorkspaceMemberMetadataDto implements UpdateMemberMetadataRequest {
  @ApiPropertyOptional({ example: 'Staff Engineer', maxLength: 120, nullable: true })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(120)
  jobTitle?: string | null;

  @ApiPropertyOptional({ example: 'EMP-1042', maxLength: 64, nullable: true })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(64)
  employeeCode?: string | null;

  @ApiPropertyOptional({ enum: DIRECTORY_MEMBERSHIP_TYPES })
  @IsOptional()
  @IsIn(DIRECTORY_MEMBERSHIP_TYPES)
  membershipType?: MembershipType;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(500)
  reason?: string;
}

export class ReplaceWorkspaceMemberRolesDto implements UpdateMemberRolesRequest {
  @ApiProperty({ type: [String], format: 'uuid' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  roleIds!: string[];

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(500)
  reason?: string;
}
