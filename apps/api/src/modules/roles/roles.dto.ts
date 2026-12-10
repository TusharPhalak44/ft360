import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';
import type { CreateRoleRequest, DataAccessScope, UpdateRoleRequest } from '@ft360/shared-types';

export const ALLOWED_DATA_ACCESS_SCOPES: readonly DataAccessScope[] = [
  'OWN',
  'TEAM',
  'TENANT',
] as const;

export class CreateRoleDto implements CreateRoleRequest {
  @ApiProperty({ example: 'sales_manager', description: 'Unique lowercase slug within the tenant' })
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @Matches(/^[a-z][a-z0-9_]{1,62}[a-z0-9]$/, {
    message:
      'slug must be 3-64 lowercase alphanumeric/underscore characters starting with a letter and ending with a letter or digit',
  })
  slug!: string;

  @ApiProperty({ example: 'Sales Manager', minLength: 2, maxLength: 120 })
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @Length(2, 120)
  name!: string;

  @ApiPropertyOptional({ example: 'Manages sales pipeline and team deals', maxLength: 500 })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(500)
  description?: string | null;

  @ApiPropertyOptional({ enum: ALLOWED_DATA_ACCESS_SCOPES, default: 'OWN' })
  @IsOptional()
  @IsIn(ALLOWED_DATA_ACCESS_SCOPES)
  dataAccessScope?: DataAccessScope;

  @ApiPropertyOptional({ type: [String], format: 'uuid' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  permissionIds?: string[];
}

export class UpdateRoleDto implements UpdateRoleRequest {
  @ApiPropertyOptional({ example: 'Senior Sales Manager', minLength: 2, maxLength: 120 })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @Length(2, 120)
  name?: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(500)
  description?: string | null;

  @ApiPropertyOptional({ enum: ALLOWED_DATA_ACCESS_SCOPES })
  @IsOptional()
  @IsIn(ALLOWED_DATA_ACCESS_SCOPES)
  dataAccessScope?: DataAccessScope;

  @ApiPropertyOptional({ type: [String], format: 'uuid' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  permissionIds?: string[];
}
