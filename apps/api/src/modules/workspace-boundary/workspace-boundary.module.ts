import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FoundationDbModule } from '../foundation-db/foundation-db.module';
import { WorkspaceBoundaryController } from './workspace-boundary.controller';
import { WorkspaceBoundaryRepository } from './workspace-boundary.repository';
import { WorkspaceBoundaryService } from './workspace-boundary.service';

@Module({
  imports: [AuthModule, FoundationDbModule],
  controllers: [WorkspaceBoundaryController],
  providers: [WorkspaceBoundaryRepository, WorkspaceBoundaryService],
  exports: [WorkspaceBoundaryService],
})
export class WorkspaceBoundaryModule {}
