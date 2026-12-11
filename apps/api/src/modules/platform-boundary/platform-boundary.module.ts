import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PlatformBoundaryController } from './platform-boundary.controller';
import { PlatformBoundaryRepository } from './platform-boundary.repository';
import { PlatformBoundaryService } from './platform-boundary.service';

@Module({
  imports: [AuthModule],
  controllers: [PlatformBoundaryController],
  providers: [PlatformBoundaryRepository, PlatformBoundaryService],
  exports: [PlatformBoundaryService],
})
export class PlatformBoundaryModule {}
