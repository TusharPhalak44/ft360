import { Module } from '@nestjs/common';
import { PlatformBoundaryController } from './platform-boundary.controller';
import { PlatformBoundaryRepository } from './platform-boundary.repository';
import { PlatformBoundaryService } from './platform-boundary.service';

@Module({
  controllers: [PlatformBoundaryController],
  providers: [PlatformBoundaryRepository, PlatformBoundaryService],
  exports: [PlatformBoundaryService],
})
export class PlatformBoundaryModule {}
