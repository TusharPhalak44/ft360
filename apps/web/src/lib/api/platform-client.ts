import { ApiClientError, getApiBaseUrl, readBrowserCsrfCookie } from './client';
import type { ApiErrorResponse, ApiSuccessResponse } from '@ft360/shared-types';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<ApiSuccessResponse<T>> {
  const baseUrl = getApiBaseUrl();
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (MUTATING.has(method)) {
    const csrf = readBrowserCsrfCookie();
    if (csrf) headers.set('x-csrf-token', csrf);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    method,
    headers,
    credentials: 'include',
    cache: 'no-store',
  });
  const text = await res.text();
  const json = text ? (JSON.parse(text) as ApiSuccessResponse<T> | ApiErrorResponse) : null;
  if (!res.ok || !json || !json.success) {
    const err = json && !json.success ? json.error : null;
    throw new ApiClientError({
      message: err?.message || `Request failed (${res.status})`,
      code: err?.code || `HTTP_${res.status}`,
      status: res.status,
      correlationId: (json && 'meta' in json && json.meta?.correlationId) || 'unknown',
      details: err?.details,
    });
  }
  return json;
}

export const platformTestingApi = {
  // Catalog
  listModules: () => apiRequest<unknown[]>('/catalog/modules'),
  listFeatures: () => apiRequest<unknown[]>('/catalog/features'),
  listPlans: () => apiRequest<unknown[]>('/catalog/plans'),

  // Entitlements
  getEffectiveEntitlements: () => apiRequest<Record<string, unknown>>('/workspace/entitlements'),

  // Subscriptions
  getCurrentSubscription: () => apiRequest<Record<string, unknown>>('/workspace/subscriptions/current'),
  getSubscriptionHistory: () => apiRequest<unknown[]>('/workspace/subscriptions/history'),
  subscribe: (body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/workspace/subscriptions/subscribe', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  upgradeSubscription: (body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/workspace/subscriptions/upgrade', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  downgradeSubscription: (body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/workspace/subscriptions/downgrade', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  cancelSubscription: (body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/workspace/subscriptions/cancel', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  renewSubscription: () =>
    apiRequest<Record<string, unknown>>('/workspace/subscriptions/renew', { method: 'POST', body: '{}' }),
  reactivateSubscription: () =>
    apiRequest<Record<string, unknown>>('/workspace/subscriptions/reactivate', { method: 'POST', body: '{}' }),
  suspendSubscription: (reason: string) =>
    apiRequest<Record<string, unknown>>('/workspace/subscriptions/suspend', {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  // Overrides, Usage & Seats
  listOverrides: (includeRevoked = false) =>
    apiRequest<unknown[]>(`/workspace/entitlements/overrides?includeRevoked=${includeRevoked}`),
  createOverride: (body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/workspace/entitlements/overrides', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  revokeOverride: (overrideId: string) =>
    apiRequest<Record<string, unknown>>(`/workspace/entitlements/overrides/${overrideId}/revoke`, {
      method: 'POST',
      body: '{}',
    }),
  getUsage: () => apiRequest<unknown[]>('/workspace/entitlements/usage'),
  recordUsage: (body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/workspace/entitlements/usage/record', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSeats: () => apiRequest<Record<string, unknown>>('/workspace/entitlements/seats'),

  // Memberships & Invitations
  listMemberships: () => apiRequest<Record<string, unknown>>('/workspace/memberships'),
  updateMembershipStatus: (membershipId: string, body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>(`/workspace/memberships/${membershipId}/status`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listInvitations: () => apiRequest<Record<string, unknown>>('/workspace/invitations'),
  createInvitation: (body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/workspace/invitations', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  resendInvitation: (id: string) =>
    apiRequest<Record<string, unknown>>(`/workspace/invitations/${id}/resend`, {
      method: 'POST',
      body: '{}',
    }),
  revokeInvitation: (id: string) =>
    apiRequest<Record<string, unknown>>(`/workspace/invitations/${id}/revoke`, {
      method: 'POST',
      body: '{}',
    }),

  // Roles & Permissions
  listRoles: () => apiRequest<unknown[]>('/workspace/roles'),
  listPermissions: () => apiRequest<unknown[]>('/workspace/permissions'),
  createRole: (body: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/workspace/roles', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getAuditLogs: (limit = 20) => apiRequest<unknown[]>(`/auth/audit-logs?limit=${limit}`),
};
