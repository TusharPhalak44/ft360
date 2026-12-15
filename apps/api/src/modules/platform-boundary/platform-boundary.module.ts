import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PlatformBoundaryController } from './platform-boundary.controller';
import { PlatformBoundaryRepository } from './platform-boundary.repository';
import { PlatformBoundaryService } from './platform-boundary.service';
import { PlatformTenantsController } from './platform-tenants.controller';
import { PlatformTenantsService } from './platform-tenants.service';

@Module({
  imports: [AuthModule],
  controllers: [PlatformBoundaryController, PlatformTenantsController],
  providers: [PlatformBoundaryRepository, PlatformBoundaryService, PlatformTenantsService],
  exports: [PlatformBoundaryService],
})
export class PlatformBoundaryModule {}
