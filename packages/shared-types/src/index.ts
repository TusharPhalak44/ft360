export interface ApiMeta {
  correlationId: string;
  timestamp: string;
}

export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
  meta: ApiMeta;
}

export interface ApiFieldError {
  field?: string;
  issue: string;
}

export interface ApiErrorPayload {
  code: string;
  message: string;
  details?: ApiFieldError[];
}

export interface ApiErrorResponse {
  success: false;
  error: ApiErrorPayload;
  meta: ApiMeta;
}

export interface ProductBrandingConfig {
  productName: string;
  tagline: string;
  supportEmail: string;
  websiteUrl: string;
  logoLightUrl: string | null;
  logoDarkUrl: string | null;
  faviconUrl: string | null;
  primaryColorHex: string;
  accentColorHex: string;
  source: 'TENANT' | 'PLATFORM' | 'BOOTSTRAP_DEFAULT';
}

export interface DatabasePoolHealth {
  connected: boolean;
  latencyMs: number;
  serverVersion: string;
  currentRole: string;
  bypassRls: boolean;
  isSuperuser: boolean;
  appliedMigrations: number;
  pool: {
    totalCount: number;
    idleCount: number;
    waitingCount: number;
  };
}

export interface RedisHealth {
  connected: boolean;
  latencyMs: number;
  mode: string;
}

export interface SystemHealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy';
  service: string;
  environment: string;
  uptimeSeconds: number;
  database: DatabasePoolHealth;
  redis: RedisHealth;
}

/**
 * Server-verified tenant execution context.
 * MUST ONLY be constructed by backend authentication + membership guards,
 * NEVER directly from untrusted client headers, query params, or request bodies.
 */
export interface VerifiedTenantContext {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly membershipId?: string;
  readonly correlationId: string;
}

// =============================================================================
// Phase 2 – Foundational Multi-Tenant Database Domain Types
// =============================================================================

export type UserStatus = 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';

export type TenantStatus =
  | 'PROVISIONING'
  | 'TRIAL'
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'DEACTIVATED'
  | 'CANCELLED';

export type MembershipType = 'INTERNAL' | 'CLIENT_PORTAL' | 'PARTNER';

export type MembershipStatus = 'INVITED' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED';

export type PermissionScopePlane = 'PLATFORM' | 'TENANT' | 'PORTAL';

export type DataAccessScope = 'OWN' | 'TEAM' | 'TENANT';

export interface UserEntity {
  id: string;
  email: string;
  fullName: string;
  phoneE164: string | null;
  status: UserStatus;
  isPlatformSuperAdmin: boolean;
  emailVerified: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TenantEntity {
  id: string;
  slug: string;
  legalName: string;
  displayName: string;
  status: TenantStatus;
  defaultTimezone: string;
  defaultCurrency: string;
  activatedAt: string | null;
  suspendedAt: string | null;
  deactivatedAt?: string | null;
  cancelledAt?: string | null;
  statusReason?: string | null;
  onboardingCompletedAt?: string | null;
  createdByUserId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TenantMembershipEntity {
  id: string;
  tenantId: string;
  userId: string;
  membershipType: MembershipType;
  status: MembershipStatus;
  isPrimaryOwner?: boolean;
  jobTitle: string | null;
  employeeCode: string | null;
  invitedByUserId: string | null;
  joinedAt: string | null;
  suspendedAt?: string | null;
  revokedAt?: string | null;
  statusReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PermissionEntity {
  id: string;
  code: string;
  scopePlane: PermissionScopePlane;
  moduleCode: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface RoleEntity {
  id: string;
  tenantId: string;
  slug: string;
  name: string;
  description: string | null;
  isSystemRole: boolean;
  dataAccessScope: DataAccessScope;
  createdAt: string;
  updatedAt: string;
}

export interface RolePermissionEntity {
  id: string;
  tenantId: string;
  roleId: string;
  permissionId: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserRoleAssignmentEntity {
  id: string;
  tenantId: string;
  membershipId: string;
  roleId: string;
  assignedByMembershipId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveUserTenantSummary {
  membershipId: string;
  tenantId: string;
  tenantSlug: string;
  tenantDisplayName: string;
  tenantStatus: TenantStatus;
  membershipType: MembershipType;
  membershipStatus: MembershipStatus;
}

// =============================================================================
// Phase 3 – Authentication, Session Management & Plane Boundary Contracts
// =============================================================================

export type AuthAuditOutcome = 'SUCCESS' | 'FAILURE' | 'DENIED';

export interface AuthenticatedUserProfile {
  id: string;
  email: string;
  fullName: string;
  phoneE164: string | null;
  status: UserStatus;
  emailVerified: boolean;
  isPlatformSuperAdmin: boolean;
  lastLoginAt: string | null;
}

export interface AuthSessionSummary {
  id: string;
  familyId: string;
  userId: string;
  activeTenantId: string | null;
  activeMembershipId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  lastActiveAt: string;
  idleExpiresAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  isCurrent: boolean;
  createdAt: string;
}

export interface RegisterUserResponsePayload {
  user: AuthenticatedUserProfile;
  verificationRequired: true;
}

export interface LoginResponsePayload {
  user: AuthenticatedUserProfile;
  sessionId: string;
  activeOrganization: ActiveUserTenantSummary | null;
  organizations: ActiveUserTenantSummary[];
  requiresOrganizationSelection: boolean;
}

export interface AuthMeResponsePayload {
  user: AuthenticatedUserProfile;
  sessionId: string;
  activeOrganization: ActiveUserTenantSummary | null;
  organizations: ActiveUserTenantSummary[];
  requiresOrganizationSelection: boolean;
  effectiveTenantPermissions: string[];
}

export interface SelectOrganizationResponsePayload {
  sessionId: string;
  activeOrganization: ActiveUserTenantSummary | null;
  effectiveTenantPermissions: string[];
}

export interface AuthAuditLogEntry {
  id: string;
  eventType: string;
  outcome: AuthAuditOutcome;
  actorUserId: string | null;
  targetUserId: string | null;
  tenantId: string | null;
  sessionId: string | null;
  correlationId: string;
  ipAddress: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface WorkspaceBoundaryContextPayload {
  tenantId: string;
  membershipId: string;
  actorUserId: string;
  organization: ActiveUserTenantSummary;
  effectivePermissions: string[];
  isTenantAdmin: boolean;
}

export interface PlatformAuthOverviewPayload {
  actorUserId: string;
  plane: 'PLATFORM_CONTROL_PLANE';
  metrics: {
    totalUsers: number;
    activeUsers: number;
    pendingUsers: number;
    activeTenants: number;
    activeSessions: number;
  };
}

// =============================================================================
// Phase 4 (Stage 4A) – Tenant Domain Governance & State-Diff Audit Contracts
// =============================================================================

export type TenantAuditOutcome = 'SUCCESS' | 'FAILURE' | 'DENIED';

export type TenantAuditActorPlane = 'TENANT' | 'PLATFORM' | 'USER_ONBOARDING';

export type TenantAuditResourceType =
  | 'TENANT'
  | 'ONBOARDING'
  | 'PROFILE'
  | 'SETTINGS'
  | 'BRANDING'
  | 'INVITATION'
  | 'MEMBERSHIP'
  | 'ROLE_ASSIGNMENT';

export interface TenantAuditLogEntry {
  id: string;
  tenantId: string;
  eventType: string;
  resourceType: TenantAuditResourceType;
  resourceId: string | null;
  outcome: TenantAuditOutcome;
  actorPlane: TenantAuditActorPlane;
  actorUserId: string | null;
  actorMembershipId: string | null;
  reason: string | null;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  metadata: Record<string, unknown>;
  correlationId: string;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
}

export interface TenantAuditLogPagePayload {
  items: TenantAuditLogEntry[];
  nextCursor: string | null;
}

// =============================================================================
// Phase 4 (Stage 4B) – Tenant Registration & Onboarding Contracts
// =============================================================================

export type OrganizationType =
  | 'COMPANY'
  | 'AGENCY'
  | 'ENTERPRISE'
  | 'NONPROFIT'
  | 'GOVERNMENT'
  | 'SOLE_PROPRIETORSHIP'
  | 'PARTNERSHIP'
  | 'OTHER';

export const VALID_ORGANIZATION_TYPES: readonly OrganizationType[] = [
  'COMPANY',
  'AGENCY',
  'ENTERPRISE',
  'NONPROFIT',
  'GOVERNMENT',
  'SOLE_PROPRIETORSHIP',
  'PARTNERSHIP',
  'OTHER',
] as const;

export type IndustryCode =
  | 'SAAS_TECHNOLOGY'
  | 'MARKETING_AGENCY'
  | 'FINANCE_FINTECH'
  | 'HEALTHCARE'
  | 'ECOMMERCE_RETAIL'
  | 'REAL_ESTATE'
  | 'EDUCATION'
  | 'MANUFACTURING'
  | 'CONSULTING'
  | 'LOGISTICS'
  | 'OTHER';

export const VALID_INDUSTRIES: readonly IndustryCode[] = [
  'SAAS_TECHNOLOGY',
  'MARKETING_AGENCY',
  'FINANCE_FINTECH',
  'HEALTHCARE',
  'ECOMMERCE_RETAIL',
  'REAL_ESTATE',
  'EDUCATION',
  'MANUFACTURING',
  'CONSULTING',
  'LOGISTICS',
  'OTHER',
] as const;

export interface CheckSlugAvailabilityQuery {
  slug: string;
}

export interface CheckSlugAvailabilityResponsePayload {
  slug: string;
  available: boolean;
}

export interface TenantRegistrationRequestPayload {
  displayName: string;
  legalName: string;
  slug: string;
  organizationType: OrganizationType;
  industry: IndustryCode;
  countryCode: string;
  defaultTimezone: string;
  defaultCurrency: string;
}

export interface TenantRegistrationResponsePayload {
  tenant: TenantEntity;
  membership: {
    id: string;
    membershipType: MembershipType;
    status: MembershipStatus;
    isPrimaryOwner: boolean;
  };
  onboarding: {
    onboardingStatus: 'IN_PROGRESS' | 'COMPLETED';
    currentStep: string;
  };
  activeSessionBound: true;
  effectiveTenantPermissions: string[];
}

// =============================================================================
// Phase 4 (Stage 4B-API-02) – Onboarding Wizard, Profile & Settings Contracts
// =============================================================================

export type OnboardingStatus = 'IN_PROGRESS' | 'COMPLETED';

export type OnboardingStep =
  | 'ORG_PROFILE'
  | 'ORG_SETTINGS'
  | 'ORG_BRANDING'
  | 'TEAM_INVITES'
  | 'REVIEW_COMPLETE';

export type OnboardingStepId =
  | 'org-profile'
  | 'org-settings'
  | 'org-branding'
  | 'team-invites';

export interface StepState {
  completed: boolean;
  completedAt: string | null;
  skipped?: boolean;
}

export interface TenantOnboardingStatePayload {
  tenantId: string;
  onboardingStatus: OnboardingStatus;
  currentStep: OnboardingStep;
  steps: {
    orgProfile: { completed: boolean; completedAt: string | null };
    orgSettings: { completed: boolean; completedAt: string | null };
    orgBranding: { completed: boolean; completedAt: string | null; skipped: boolean };
    teamInvites: { completed: boolean; completedAt: string | null; skipped: boolean };
  };
  completedAt: string | null;
  completedByMembershipId: string | null;
  version: number;
  emittedInvitations?: IssueInvitationResponsePayload[];
}

export interface UpdateOnboardingStepPayload {
  skipped?: boolean;
  payload?: Record<string, unknown>;
  invitations?: OnboardingTeamInviteInput[];
  expectedVersion: number;
}

export interface OnboardingTeamInviteInput {
  email: string;
  membershipType?: MembershipType;
  targetRoleId: string;
  jobTitle?: string | null;
}

export interface CompleteOnboardingRequest {
  expectedVersion: number;
}

export interface CompleteOnboardingPayload {
  onboardingStatus: 'COMPLETED';
  completedAt: string;
  version: number;
}

export interface OrganizationProfilePayload {
  tenantId: string;
  slug: string;
  displayName: string;
  legalName: string;
  status: TenantStatus;
  organizationType: OrganizationType;
  industry: IndustryCode;
  companySizeBand: string | null;
  registrationNumber: string | null;
  taxId: string | null;
  websiteUrl: string | null;
  primaryContactName: string | null;
  primaryContactEmail: string | null;
  primaryContactPhoneE164: string | null;
  supportEmail: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  stateProvince: string | null;
  postalCode: string | null;
  countryCode: string;
  aboutDescription: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateOrganizationProfileRequest {
  displayName: string;
  legalName: string;
  organizationType: OrganizationType;
  industry: IndustryCode;
  companySizeBand?: string | null;
  registrationNumber?: string | null;
  taxId?: string | null;
  websiteUrl?: string | null;
  primaryContactName?: string | null;
  primaryContactEmail?: string | null;
  primaryContactPhoneE164?: string | null;
  supportEmail?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  stateProvince?: string | null;
  postalCode?: string | null;
  countryCode: string;
  aboutDescription?: string | null;
  expectedVersion: number;
}

export interface TenantSettingsPayload {
  tenantId: string;
  timezone: string;
  locale: string;
  dateFormat: string;
  timeFormat: string;
  defaultCurrency: string;
  weekStartDay: number;
  fiscalYearStartMonth: number;
  invitationExpiryHours: number;
  allowMemberDirectoryView: boolean;
  updatedByMembershipId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateTenantSettingsRequest {
  timezone: string;
  locale: string;
  dateFormat: string;
  timeFormat: string;
  defaultCurrency: string;
  weekStartDay: number;
  fiscalYearStartMonth: number;
  invitationExpiryHours: number;
  allowMemberDirectoryView: boolean;
  expectedVersion: number;
}

// =============================================================================
// Stage 4C — Organization Branding & Asset Management Contracts
// =============================================================================

export type TenantBrandingThemeMode = 'LIGHT' | 'DARK' | 'SYSTEM';

export type TenantBrandingAssetKind = 'LOGO_LIGHT' | 'LOGO_DARK' | 'FAVICON';

export type TenantBrandingAssetStatus = 'ACTIVE' | 'SUPERSEDED' | 'DELETED';

export interface TenantBrandingAssetSummary {
  id: string;
  assetKind: TenantBrandingAssetKind;
  originalFilename: string;
  mimeType: string;
  byteSize: number;
  sha256Checksum: string;
  widthPx: number;
  heightPx: number;
  contentUrl: string;
  createdAt: string;
}

export interface TenantBrandingAssetPayload extends TenantBrandingAssetSummary {
  tenantId: string;
}

export interface TenantBrandingSettingsPayload {
  tenantId: string;
  brandDisplayName: string | null;
  tagline: string | null;
  primaryColorHex: string;
  accentColorHex: string;
  themeMode: TenantBrandingThemeMode;
  logoLight: TenantBrandingAssetSummary | null;
  logoDark: TenantBrandingAssetSummary | null;
  favicon: TenantBrandingAssetSummary | null;
  supportEmail: string | null;
  supportUrl: string | null;
  emailFooterText: string | null;
  version: number;
  createdAt?: string;
  updatedAt: string;
}

export interface UpdateTenantBrandingPayload {
  brandDisplayName?: string | null;
  tagline?: string | null;
  primaryColorHex: string;
  accentColorHex: string;
  themeMode: TenantBrandingThemeMode;
  logoLightAssetId?: string | null;
  logoDarkAssetId?: string | null;
  faviconAssetId?: string | null;
  supportEmail?: string | null;
  supportUrl?: string | null;
  emailFooterText?: string | null;
  expectedVersion: number;
}

export interface DeleteBrandingAssetResponsePayload {
  deleted: true;
  assetId: string;
  assetKind: TenantBrandingAssetKind;
}

// =============================================================================
// Phase 4 (Stage 4D-00) – Membership, Invitation & Role Foundation Contracts
// =============================================================================

export type InvitationStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED' | 'DECLINED';

export type MemberStatusTransitionAction = 'SUSPEND' | 'REACTIVATE' | 'REVOKE';

export interface RoleSummaryRef {
  id: string;
  slug: string;
  name: string;
  isSystemRole: boolean;
}

export interface TenantMemberDirectoryItem {
  membershipId: string;
  tenantId: string;
  userId: string;
  email: string;
  fullName: string;
  membershipType: MembershipType;
  status: MembershipStatus;
  jobTitle: string | null;
  employeeCode: string | null;
  isPrimaryOwner: boolean;
  roles: RoleSummaryRef[];
  joinedAt: string | null;
  suspendedAt?: string | null;
  revokedAt?: string | null;
  statusReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TenantMemberDetailPayload extends TenantMemberDirectoryItem {
  phoneE164: string | null;
  invitedByUserId: string | null;
  effectivePermissions: string[];
}

export interface TenantMemberDirectoryPagePayload {
  items: TenantMemberDirectoryItem[];
  nextCursor: string | null;
}

export interface TenantInvitationSummary {
  id: string;
  tenantId: string;
  invitedEmail: string;
  membershipType: MembershipType;
  targetRoleId: string;
  jobTitle: string | null;
  status: InvitationStatus;
  expiresAt: string;
  resendCount: number;
  lastSentAt: string;
  invitedByUserId: string | null;
  invitedByMembershipId: string | null;
  acceptedAt: string | null;
  acceptedByUserId: string | null;
  acceptedMembershipId: string | null;
  revokedAt: string | null;
  revokedByUserId: string | null;
  revokedReason: string | null;
  declinedAt: string | null;
  declinedByUserId: string | null;
  declinedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InvitationPreviewPayload {
  valid: true;
  tenantDisplayName: string;
  roleName: string;
  membershipType: MembershipType;
  invitedEmailMasked: string;
  expiresAt: string;
  existingAccountDetected: boolean;
}

export interface AuthenticatedPendingInvitationItem {
  invitationId: string;
  tenantId: string;
  tenantSlug: string;
  tenantDisplayName: string;
  membershipType: MembershipType;
  roleName: string;
  invitedByName: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface TenantInvitationPagePayload {
  items: TenantInvitationSummary[];
  nextCursor: string | null;
}

export interface RevokeInvitationResponsePayload {
  invitationId: string;
  status: InvitationStatus;
  revokedAt: string;
  auditLogId: string;
}

export interface ExpireStaleInvitationsResponsePayload {
  expiredCount: number;
}

export interface AcceptExistingInvitationResponsePayload {
  invitationId: string;
  tenantId: string;
  tenantSlug: string;
  tenantDisplayName: string;
  membershipId: string;
  membershipType: MembershipType;
  targetRoleId: string;
  sessionId: string;
  tenantAuditLogId: string;
  authAuditLogId: string;
}

export interface InvitationOutboxDeliverySummary {
  outboxId: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  lastErrorCode: string | null;
  lastErrorRedacted: string | null;
  sentAt: string | null;
}

export interface TenantInvitationDetailPayload extends TenantInvitationSummary {
  outboxDelivery: InvitationOutboxDeliverySummary | null;
}

export interface IssueInvitationResponsePayload {
  invitation: TenantInvitationSummary;
  outboxId: string;
  queuedToWorker: boolean;
  auditLogId: string;
}

export interface AcceptNewUserInvitationResponsePayload {
  user: {
    id: string;
    email: string;
    fullName: string;
  };
  invitationId: string;
  tenantId: string;
  tenantSlug: string;
  tenantDisplayName: string;
  membershipId: string;
  membershipType: MembershipType;
  targetRoleId: string;
  sessionId: string;
  tenantAuditLogId: string;
  authAuditLogId: string;
}

export interface DeclineInvitationResponsePayload {
  invitationId: string;
  tenantId: string;
  status: InvitationStatus;
  declinedAt: string;
  tenantAuditLogId: string;
  authAuditLogId: string;
}

export interface RoleUsageSummary {
  roleId: string;
  assignmentCount: number;
  pendingInvitationCount: number;
  totalInvitationCount: number;
}

// =============================================================================
// Stage 4D-04 — Roles, Custom Permissions & Member Metadata Contracts
// =============================================================================

export interface RoleDetailPayload extends RoleEntity {
  permissions: PermissionEntity[];
  usage: RoleUsageSummary;
}

export interface CreateRoleRequest {
  slug: string;
  name: string;
  description?: string | null;
  dataAccessScope?: DataAccessScope;
  permissionIds?: string[];
}

export interface UpdateRoleRequest {
  name?: string;
  description?: string | null;
  dataAccessScope?: DataAccessScope;
  permissionIds?: string[];
}

export interface DeleteRoleResponsePayload {
  roleId: string;
  deleted: true;
  auditLogId: string;
}

export interface UpdateMemberRolesRequest {
  roleIds: string[];
  reason?: string;
}

export interface UpdateMemberRolesResponsePayload {
  membershipId: string;
  assignedRoleIds: string[];
  auditLogId: string;
}

export interface UpdateMemberMetadataRequest {
  jobTitle?: string | null;
  employeeCode?: string | null;
  membershipType?: MembershipType;
  reason?: string;
}

export interface UpdateMemberMetadataResponsePayload {
  membership: TenantMemberDetailPayload;
  auditLogId: string;
}

// =============================================================================
// Stage 4D-05 — Member Status Lifecycle, Self-Leave & Ownership Transfer Contracts
// =============================================================================

export interface TransitionMemberStatusRequest {
  action: MemberStatusTransitionAction;
  reason: string;
}

export interface TransitionMemberStatusResponsePayload {
  membershipId: string;
  previousStatus: MembershipStatus;
  currentStatus: MembershipStatus;
  evictedSessionIds: string[];
  auditLogId: string;
}

export interface LeaveWorkspaceRequest {
  reason?: string;
}

export interface LeaveWorkspaceResponsePayload {
  membershipId: string;
  tenantId: string;
  status: 'REVOKED';
  evictedSessionIds: string[];
  auditLogId: string;
}

export interface WorkspaceAdminSummary {
  membershipId: string;
  userId: string;
  email: string;
  fullName: string;
  membershipType: MembershipType;
  status: MembershipStatus;
  isPrimaryOwner: boolean;
  eligibleForOwnershipTransfer: boolean;
  roles: RoleSummaryRef[];
  joinedAt: string | null;
}

export interface TransferOwnershipRequest {
  targetMembershipId: string;
  confirmationSlug: string;
  reason: string;
}

export interface TransferOwnershipResponsePayload {
  previousOwnerMembershipId: string;
  newOwnerMembershipId: string;
  tenantId: string;
  correlationId: string;
  notificationQueued: boolean;
}

export * from './events';
export * from './entitlements';




