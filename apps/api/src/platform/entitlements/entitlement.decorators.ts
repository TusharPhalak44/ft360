import { SetMetadata } from '@nestjs/common';

export const REQUIRED_MODULE_KEY = 'ft360:requiredModule';
export const REQUIRED_FEATURE_KEY = 'ft360:requiredFeature';

/**
 * Declares that a route or controller requires the specified platform/business module
 * (e.g. `@RequireModule('HRMS')` or `@RequireModule('crm')`) to be entitled for the
 * authenticated workspace. Enforced by `ModuleEntitlementGuard`.
 *
 * Routes without `@RequireModule(...)` are treated as Core Platform / discovery routes
 * and are not gated on a paid business module.
 */
export const RequireModule = (moduleCode: string) =>
  SetMetadata(REQUIRED_MODULE_KEY, moduleCode.trim().toLowerCase());

/**
 * Declares that a route or controller requires the specified catalog feature key
 * (e.g. `@RequireFeature('hrms.employee.directory')`) to be enabled in the workspace's
 * effective entitlements, in addition to its parent module being entitled.
 * Enforced by `FeatureEntitlementGuard`.
 */
export const RequireFeature = (featureKey: string) =>
  SetMetadata(REQUIRED_FEATURE_KEY, featureKey.trim().toLowerCase());
