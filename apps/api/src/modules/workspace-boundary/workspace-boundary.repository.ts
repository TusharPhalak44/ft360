import { Injectable } from '@nestjs/common';
import type {
  MembershipStatus,
  MembershipType,
  TenantStatus,
} from '@ft360/shared-types';
import type { QueryExecutor } from '../../database/database.types';

export interface WorkspaceOrganizationContextRow {
  tenant_id: string;
  tenant_slug: string;
  tenant_display_name: string;
  tenant_status: TenantStatus;
  membership_type: MembershipType;
  membership_status: MembershipStatus;
}

@Injectable()
export class WorkspaceBoundaryRepository {
  async getWorkspaceOrganizationContext(
    tx: QueryExecutor,
    tenantId: string,
    verifiedMembershipId: string,
  ): Promise<WorkspaceOrganizationContextRow | null> {
    const res = await tx.query<WorkspaceOrganizationContextRow>(
      `SELECT
         t.id AS tenant_id,
         t.slug::text AS tenant_slug,
         t.display_name AS tenant_display_name,
         t.status AS tenant_status,
         tm.membership_type,
         tm.status AS membership_status
       FROM public.tenants t
       INNER JOIN public.tenant_memberships tm
         ON tm.tenant_id = t.id AND tm.id = $2::uuid
       WHERE t.id = $1::uuid`,
      [tenantId, verifiedMembershipId],
    );

    return res.rows[0] ?? null;
  }
}
