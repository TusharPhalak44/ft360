'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import React, { useCallback, useEffect, useState } from 'react';
import type { AuthMeResponsePayload } from '@ft360/shared-types';
import { AuthShell } from '@/components/AuthShell';
import { ApiClientError, authApi } from '@/lib/api/client';
import { platformTestingApi } from '@/lib/api/platform-client';

type TabKey =
  | 'overview'
  | 'members'
  | 'roles'
  | 'catalog'
  | 'subscription'
  | 'entitlements'
  | 'usage'
  | 'activity';

const TABS: { key: TabKey; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'members', label: 'Members & Invites' },
  { key: 'roles', label: 'Roles & Permissions' },
  { key: 'catalog', label: 'Module Catalog' },
  { key: 'subscription', label: 'Subscription' },
  { key: 'entitlements', label: 'Entitlements & Overrides' },
  { key: 'usage', label: 'Usage & Seats' },
  { key: 'activity', label: 'Platform Activity' },
];

export default function PlatformTestingPage() {
  const router = useRouter();
  const [tab, setTab] = useState<TabKey>('overview');
  const [me, setMe] = useState<AuthMeResponsePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [entitlements, setEntitlements] = useState<Record<string, unknown> | null>(null);
  const [subscription, setSubscription] = useState<Record<string, unknown> | null>(null);
  const [subHistory, setSubHistory] = useState<unknown[]>([]);
  const [modules, setModules] = useState<unknown[]>([]);
  const [plans, setPlans] = useState<unknown[]>([]);
  const [members, setMembers] = useState<Record<string, unknown> | null>(null);
  const [invitations, setInvitations] = useState<Record<string, unknown> | null>(null);
  const [roles, setRoles] = useState<unknown[]>([]);
  const [permissions, setPermissions] = useState<unknown[]>([]);
  const [overrides, setOverrides] = useState<unknown[]>([]);
  const [usage, setUsage] = useState<unknown[]>([]);
  const [seats, setSeats] = useState<Record<string, unknown> | null>(null);
  const [auditLogs, setAuditLogs] = useState<unknown[]>([]);

  // Form states
  const [inviteEmail, setInviteEmail] = useState('');
  const [overrideTarget, setOverrideTarget] = useState('crm');
  const [overrideReason, setOverrideReason] = useState('P4-01 test override');
  const [usageModule, setUsageModule] = useState('crm');
  const [usageMeter, setUsageMeter] = useState('crm.emails');
  const [usageDelta, setUsageDelta] = useState('10');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const meRes = await authApi.getMe();
      setMe(meRes.data);
      if (!meRes.data.activeOrganization) {
        setLoading(false);
        return;
      }
      const results = await Promise.allSettled([
        platformTestingApi.getEffectiveEntitlements(),
        platformTestingApi.getCurrentSubscription(),
        platformTestingApi.getSubscriptionHistory(),
        platformTestingApi.listModules(),
        platformTestingApi.listPlans(),
        platformTestingApi.listMemberships(),
        platformTestingApi.listInvitations(),
        platformTestingApi.listRoles(),
        platformTestingApi.listPermissions(),
        platformTestingApi.listOverrides(true),
        platformTestingApi.getUsage(),
        platformTestingApi.getSeats(),
        platformTestingApi.getAuditLogs(20),
      ]);
      if (results[0].status === 'fulfilled') setEntitlements(results[0].value.data);
      if (results[1].status === 'fulfilled') setSubscription(results[1].value.data);
      if (results[2].status === 'fulfilled') setSubHistory(results[2].value.data);
      if (results[3].status === 'fulfilled') setModules(results[3].value.data);
      if (results[4].status === 'fulfilled') setPlans(results[4].value.data);
      if (results[5].status === 'fulfilled') setMembers(results[5].value.data);
      if (results[6].status === 'fulfilled') setInvitations(results[6].value.data);
      if (results[7].status === 'fulfilled') setRoles(results[7].value.data);
      if (results[8].status === 'fulfilled') setPermissions(results[8].value.data);
      if (results[9].status === 'fulfilled') setOverrides(results[9].value.data);
      if (results[10].status === 'fulfilled') setUsage(results[10].value.data);
      if (results[11].status === 'fulfilled') setSeats(results[11].value.data);
      if (results[12].status === 'fulfilled') setAuditLogs(results[12].value.data);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        router.replace('/login');
        return;
      }
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load data.');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const runAction = async (label: string, fn: () => Promise<unknown>) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(`${label} succeeded.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code} (${err.status}): ${err.message}` : `${label} failed.`);
    }
  };

  return (
    <AuthShell
      wide
      title="P4-01 Platform Functional Testing Console"
      subtitle="Live backend-authoritative testing interface for Core Platform, Subscriptions, Entitlements, and Usage."
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Platform testing sections">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                tab === t.key
                  ? 'bg-slate-900 text-white'
                  : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void loadAll()}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Refresh
          </button>
          <Link
            href="/workspace"
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Back to Workspace
          </Link>
        </div>
      </div>

      {loading && <p className="text-sm text-slate-500">Loading live platform state...</p>}
      {error && (
        <div role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-900">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
          {notice}
        </div>
      )}

      {!loading && !me?.activeOrganization && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          No active organization selected.{' '}
          <Link href="/select-organization" className="font-semibold underline">
            Select an organization
          </Link>{' '}
          to test tenant-scoped APIs.
        </div>
      )}

      {!loading && me?.activeOrganization && (
        <div className="space-y-4">
          {tab === 'overview' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                <h2 className="text-sm font-semibold text-slate-900">Active Context</h2>
                <p className="mt-1 text-xs text-slate-600">User: {me.user.email} (Super Admin: {String(me.user.isPlatformSuperAdmin)})</p>
                <p className="text-xs text-slate-600">Organization ID: {me.activeOrganization.tenantId}</p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                <h2 className="text-sm font-semibold text-slate-900">Seat Summary</h2>
                <pre className="mt-1 overflow-x-auto text-xs text-slate-700">{JSON.stringify(seats, null, 2)}</pre>
              </div>
            </div>
          )}

          {tab === 'members' && (
            <div className="space-y-4">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void runAction('Create invitation', () =>
                    platformTestingApi.createInvitation({ email: inviteEmail, roleIds: [] }),
                  );
                }}
                className="flex flex-wrap gap-2"
              >
                <input
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="invitee@company.com"
                  aria-label="Invitee email"
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white"
                >
                  Send Invitation
                </button>
              </form>
              <pre className="max-h-64 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
                {JSON.stringify({ members, invitations }, null, 2)}
              </pre>
            </div>
          )}

          {tab === 'roles' && (
            <pre className="max-h-96 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
              {JSON.stringify({ roles, permissions }, null, 2)}
            </pre>
          )}

          {tab === 'catalog' && (
            <pre className="max-h-96 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
              {JSON.stringify({ modules, plans }, null, 2)}
            </pre>
          )}

          {tab === 'subscription' && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void runAction('Renew subscription', () => platformTestingApi.renewSubscription())}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium"
                >
                  Renew
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm('Cancel entire subscription?')) {
                      void runAction('Cancel subscription', () =>
                        platformTestingApi.cancelSubscription({ reason: 'P4-01 test', immediate: false }),
                      );
                    }
                  }}
                  className="rounded-lg border border-red-300 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-900"
                >
                  Cancel Subscription
                </button>
              </div>
              <pre className="max-h-80 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
                {JSON.stringify({ subscription, subHistory }, null, 2)}
              </pre>
            </div>
          )}

          {tab === 'entitlements' && (
            <div className="space-y-3">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void runAction('Create override', () =>
                    platformTestingApi.createOverride({
                      overrideKind: 'ENABLE_MODULE',
                      targetKey: overrideTarget,
                      overrideValue: { seatLimit: 5 },
                      reason: overrideReason,
                    }),
                  );
                }}
                className="flex flex-wrap gap-2"
              >
                <input
                  type="text"
                  value={overrideTarget}
                  onChange={(e) => setOverrideTarget(e.target.value)}
                  aria-label="Override module key"
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                />
                <input
                  type="text"
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                  aria-label="Override reason"
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white"
                >
                  Create Super-Admin Override
                </button>
              </form>
              <pre className="max-h-80 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
                {JSON.stringify({ entitlements, overrides }, null, 2)}
              </pre>
            </div>
          )}

          {tab === 'usage' && (
            <div className="space-y-3">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void runAction('Record usage', () =>
                    platformTestingApi.recordUsage({
                      moduleKey: usageModule,
                      meterKey: usageMeter,
                      idempotencyKey: `p4-01-${Date.now()}`,
                      delta: Number(usageDelta) || 1,
                    }),
                  );
                }}
                className="flex flex-wrap gap-2"
              >
                <input
                  type="text"
                  value={usageModule}
                  onChange={(e) => setUsageModule(e.target.value)}
                  aria-label="Usage module key"
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                />
                <input
                  type="text"
                  value={usageMeter}
                  onChange={(e) => setUsageMeter(e.target.value)}
                  aria-label="Usage meter key"
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                />
                <input
                  type="number"
                  min={1}
                  value={usageDelta}
                  onChange={(e) => setUsageDelta(e.target.value)}
                  aria-label="Usage delta"
                  className="w-20 rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white"
                >
                  Record Usage
                </button>
              </form>
              <pre className="max-h-80 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
                {JSON.stringify({ seats, usage }, null, 2)}
              </pre>
            </div>
          )}

          {tab === 'activity' && (
            <pre className="max-h-96 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
              {JSON.stringify(auditLogs, null, 2)}
            </pre>
          )}
        </div>
      )}
    </AuthShell>
  );
}
