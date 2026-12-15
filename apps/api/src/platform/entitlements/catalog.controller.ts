import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  CatalogFeaturesQueryDto,
  type CatalogModuleDetailDto,
  CatalogPaginationQueryDto,
  type CatalogPlanDetailDto,
  MODULE_CODE_REGEX,
  type PaginatedCatalogResponse,
  type PublicCatalogFeatureDto,
  type PublicCatalogModuleDto,
  type PublicCatalogPlanDto,
  toPublicFeatureDto,
  toPublicModuleDto,
  toPublicPlanDto,
} from './catalog.dto';
import { CatalogRepository } from './catalog.repository';

/**
 * Authenticated read-only Catalog discovery APIs (`/api/v1/catalog/*`).
 *
 * Protected by the global `JwtAuthGuard`; does not require a tenant to
 * already own a module or plan in order to discover catalog offerings.
 */
@ApiTags('Platform Catalog')
@ApiBearerAuth()
@Controller('catalog')
export class CatalogController {
  constructor(private readonly catalogRepo: CatalogRepository) {}

  @Get('modules')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List active platform modules' })
  @ApiOkResponse({ description: 'Active catalog modules retrieved successfully' })
  async listModules(
    @Query() query: CatalogPaginationQueryDto,
  ): Promise<PaginatedCatalogResponse<PublicCatalogModuleDto>> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const { items, total } = await this.catalogRepo.listActiveModulesPaginated(limit, offset);
    return {
      items: items.map(toPublicModuleDto),
      total,
      limit,
      offset,
    };
  }

  @Get('modules/:moduleCode')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get module details and associated active features' })
  @ApiOkResponse({ description: 'Catalog module details retrieved successfully' })
  async getModuleDetail(
    @Param('moduleCode') rawModuleCode: string,
  ): Promise<CatalogModuleDetailDto> {
    const moduleCode = rawModuleCode.trim().toLowerCase();
    if (!MODULE_CODE_REGEX.test(moduleCode)) {
      throw new BadRequestException({
        code: 'INVALID_MODULE_CODE',
        message: 'Module code must be lowercase alphanumeric with optional hyphens or underscores.',
      });
    }

    const mod = await this.catalogRepo.getActiveModuleByKey(moduleCode);
    if (!mod) {
      throw new NotFoundException({
        code: 'CATALOG_MODULE_NOT_FOUND',
        message: `Catalog module '${moduleCode}' was not found.`,
      });
    }

    const features = await this.catalogRepo.listActiveFeaturesByModuleId(mod.id);
    return {
      ...toPublicModuleDto(mod),
      features: features.map(toPublicFeatureDto),
    };
  }

  @Get('features')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List active catalog features' })
  @ApiOkResponse({ description: 'Active catalog features retrieved successfully' })
  async listFeatures(
    @Query() query: CatalogFeaturesQueryDto,
  ): Promise<PaginatedCatalogResponse<PublicCatalogFeatureDto>> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const moduleCode = query.moduleCode?.trim().toLowerCase();
    const { items, total } = await this.catalogRepo.listActiveFeaturesPaginated(
      limit,
      offset,
      moduleCode,
    );
    return {
      items: items.map(toPublicFeatureDto),
      total,
      limit,
      offset,
    };
  }

  @Get('plans')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List active global catalog plans' })
  @ApiOkResponse({ description: 'Active catalog plans retrieved successfully' })
  async listPlans(
    @Query() query: CatalogPaginationQueryDto,
  ): Promise<PaginatedCatalogResponse<PublicCatalogPlanDto>> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const { items, total } = await this.catalogRepo.listActiveCatalogPlansPaginated(limit, offset);
    return {
      items: items.map(toPublicPlanDto),
      total,
      limit,
      offset,
    };
  }

  @Get('plans/:planId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get catalog plan details, included modules, and included features' })
  @ApiOkResponse({ description: 'Catalog plan details retrieved successfully' })
  async getPlanDetail(
    @Param('planId', new ParseUUIDPipe()) planId: string,
  ): Promise<CatalogPlanDetailDto> {
    const plan = await this.catalogRepo.getActiveCatalogPlanById(planId);
    if (!plan) {
      throw new NotFoundException({
        code: 'CATALOG_PLAN_NOT_FOUND',
        message: `Catalog plan '${planId}' was not found.`,
      });
    }

    const [modules, features] = await Promise.all([
      this.catalogRepo.listPlanModules(plan.id),
      this.catalogRepo.listPlanFeatures(plan.id),
    ]);

    return {
      ...toPublicPlanDto(plan),
      modules,
      features,
    };
  }
}
