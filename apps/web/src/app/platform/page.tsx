'use client';

import { useRouter } from 'next/navigation';
import React, { useCallback, useEffect, useState } from 'react';
import { EnterpriseShell, type NavItem } from '@/components/EnterpriseShell';
import { ApiClientError, authApi } from '@/lib/api/client';
import { platformTestingApi } from '@/lib/api/platform-client';

const NAV_ITEMS: NavItem[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'tenants', label: 'Tenants' },
  { key: 'create-tenant', label: 'Create Tenant' },
  { key: 'users', label: 'Users' },
  { key: 'subscriptions', label: 'Subscriptions' },
  { key: 'plans', label: 'Plans' },
  { key: 'modules', label: 'Module Catalog' },
  { key: 'features', label: 'Feature Catalog' },
  { key: 'audit', label: 'Audit Logs' },
];

export default function PlatformSuperAdminPage() {
  const router = useRouter();
  const [nav, setNav] = useState('overview');
  const [userEmail, setUserEmail] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [tenants, setTenants] = useState<Record<string, unknown>[]>([]);
  const [users, setUsers] = useState<Record<string, unknown>[]>([]);
  const [subs, setSubs] = useState<Record<string, unknown>[]>([]);
  const [plans, setPlans] = useState<Record<string, unknown>[]>([]);
  const [modules, setModules] = useState<Record<string, unknown>[]>([]);
  const [features, setFeatures] = useState<Record<string, unknown>[]>([]);
  const [search, setSearch] = useState('');

  // Multi-step Create Tenant wizard
  const [step, setStep] = useState(1);
  const [orgName, setOrgName] = useState('');
  const [orgSlug, setOrgSlug] = useState('');
  const [adminName, setAdminName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [planCode, setPlanCode] = useState('');
  const [selectedModules, setSelectedModules] = useState<string[]>(['hrms']);
  const [trialDays, setTrialDays] = useState('14');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const meRes = await authApi.getMe();
      setUserEmail(meRes.data.user.email);
      if (!meRes.data.user.isPlatformSuperAdmin) {
        setError('PLATFORM_SUPER_ADMIN_REQUIRED: Platform Super Admin privileges are required to access this console.');
        setLoading(false);
        return;
      }
      const [sumRes, tenRes, usrRes, subRes, planRes, modRes, featRes] = await Promise.all([
        platformTestingApi.getPlatformSummary(),
        platformTestingApi.listPlatformTenants(search),
        platformTestingApi.listPlatformUsers(),
        platformTestingApi.listPlatformSubscriptions(),
        platformTestingApi.listPlans(),
        platformTestingApi.listModules(),
        platformTestingApi.listFeatures(),
      ]);
      const toArray = (v: unknown): Record<string, unknown>[] =>
        Array.isArray(v)
          ? (v as Record<string, unknown>[])
          : Array.isArray((v as { items?: unknown })?.items)
            ? ((v as { items: Record<string, unknown>[] }).items)
            : [];
      setSummary(sumRes.data);
      setTenants(toArray(tenRes.data));
      setUsers(toArray(usrRes.data));
      setSubs(toArray(subRes.data));
      setPlans(toArray(planRes.data));
      setModules(toArray(modRes.data));
      setFeatures(toArray(featRes.data));
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        router.replace('/login');
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load platform console.');
    } finally {
      setLoading(false);
    }
  }, [router, search]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleToggleTenantStatus = async (tenantId: string, currentStatus: string) => {
    const next = currentStatus === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
    if (!window.confirm(`Set tenant status to ${next}?`)) return;
    setError(null);
    setNotice(null);
    try {
      await platformTestingApi.updatePlatformTenantStatus(tenantId, next);
      setNotice(`Tenant updated to ${next}.`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to update tenant status.');
    }
  };

  const handleCreateTenant = async () => {
    setError(null);
    setNotice(null);
    try {
      await platformTestingApi.createPlatformTenant({
        name: orgName,
        slug: orgSlug,
        adminName,
        adminEmail,
        planCode: planCode || undefined,
        moduleKeys: selectedModules,
        trialDays: Number(trialDays) || 0,
      });
      setNotice(`Tenant "${orgName}" created successfully.`);
      setStep(1);
      setOrgName('');
      setOrgSlug('');
      setAdminName('');
      setAdminEmail('');
      setNav('tenants');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to create tenant.');
    }
  };

  const tenantStats = (summary?.tenants as { total?: number; active?: number; suspended?: number }) ?? {};
  const subStats = (summary?.subscriptions as { active?: number; trialing?: number }) ?? {};

  return (
    <EnterpriseShell
      brandTitle="FunnelTrack360"
      brandSubtitle="Platform Control Plane"
      navItems={NAV_ITEMS}
      activeKey={nav}
      onSelectNav={setNav}
      pageTitle="Platform Super Admin Console"
      pageDescription="Manage organizations, platform users, subscriptions, plans, and module catalog."
      breadcrumbs={['Platform', NAV_ITEMS.find((i) => i.key === nav)?.label ?? 'Overview']}
      userEmail={userEmail}
      onLogout={() => void authApi.logout().finally(() => router.replace('/login'))}
    >
      {loading && <p className="text-sm text-slate-500">Loading platform data...</p>}
      {error && (
        <div
          role="alert"
          data-testid="platform-denied-banner"
          className="mb-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-900"
        >
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
          {notice}
        </div>
      )}

      {!loading && !error && nav === 'overview' && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Total Tenants</div>
            <div className="mt-1 text-2xl font-bold text-slate-900">{tenantStats.total ?? 0}</div>
            <div className="mt-1 text-xs text-slate-500">
              {tenantStats.active ?? 0} active · {tenantStats.suspended ?? 0} suspended
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Total Users</div>
            <div className="mt-1 text-2xl font-bold text-slate-900">{String(summary?.totalUsers ?? 0)}</div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Active Subscriptions</div>
            <div className="mt-1 text-2xl font-bold text-emerald-700">{subStats.active ?? 0}</div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Trial Subscriptions</div>
            <div className="mt-1 text-2xl font-bold text-indigo-700">{subStats.trialing ?? 0}</div>
          </div>
        </div>
      )}

      {!loading && nav === 'tenants' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search tenants by name or slug..."
              className="w-72 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            />
            <button
              type="button"
              onClick={() => setNav('create-tenant')}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              + Create Tenant
            </button>
          </div>
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">Organization</th>
                  <th className="px-4 py-3 font-semibold">Slug</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold">Members</th>
                  <th className="px-4 py-3 font-semibold">Subscription</th>
                  <th className="px-4 py-3 font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {tenants.map((t) => (
                  <tr key={String(t.id)}>
                    <td className="px-4 py-3 font-medium text-slate-900">{String(t.displayName)}</td>
                    <td className="px-4 py-3 text-slate-600">{String(t.slug)}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                          t.status === 'ACTIVE'
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {String(t.status)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-slate-600">{String(t.memberCount ?? 0)}</td>
                    <td className="px-4 py-3 text-slate-600">{String(t.subscriptionStatus ?? 'NONE')}</td>
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => void handleToggleTenantStatus(String(t.id), String(t.status))}
                        className="rounded border border-slate-300 px-2 py-1 text-[11px] font-medium hover:bg-slate-50"
                      >
                        {t.status === 'ACTIVE' ? 'Suspend' : 'Activate'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {!loading && nav === 'create-tenant' && (
        <div className="max-w-xl rounded-xl border border-slate-200 bg-white p-6">
          <div className="mb-4 text-xs font-semibold uppercase tracking-wide text-indigo-600">
            Step {step} of 4
          </div>
          {step === 1 && (
            <div className="space-y-3">
              <h2 className="text-base font-semibold">Organization Information</h2>
              <input
                type="text"
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                placeholder="Organization Name"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <input
                type="text"
                value={orgSlug}
                onChange={(e) => setOrgSlug(e.target.value)}
                placeholder="organization-slug"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <button
                type="button"
                onClick={() => setStep(2)}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white"
              >
                Next: Primary Administrator
              </button>
            </div>
          )}
          {step === 2 && (
            <div className="space-y-3">
              <h2 className="text-base font-semibold">Primary Tenant Administrator</h2>
              <input
                type="text"
                value={adminName}
                onChange={(e) => setAdminName(e.target.value)}
                placeholder="Administrator Full Name"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <input
                type="email"
                value={adminEmail}
                onChange={(e) => setAdminEmail(e.target.value)}
                placeholder="admin@organization.com"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white"
                >
                  Next: Subscription
                </button>
              </div>
            </div>
          )}
          {step === 3 && (
            <div className="space-y-3">
              <h2 className="text-base font-semibold">Subscription Configuration</h2>
              <select
                value={planCode}
                onChange={(e) => setPlanCode(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              >
                <option value="">No initial plan</option>
                {plans.map((p) => (
                  <option key={String(p.planCode)} value={String(p.planCode)}>
                    {String(p.name)} ({String(p.planCode)})
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={0}
                value={trialDays}
                onChange={(e) => setTrialDays(e.target.value)}
                placeholder="Trial days (e.g. 14)"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <div className="flex flex-wrap gap-2">
                {modules.map((m) => {
                  const key = String(m.moduleKey);
                  const checked = selectedModules.includes(key);
                  return (
                    <label key={key} className="flex items-center gap-1.5 text-xs">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setSelectedModules((prev) =>
                            checked ? prev.filter((x) => x !== key) : [...prev, key],
                          )
                        }
                      />
                      {String(m.displayName)}
                    </label>
                  );
                })}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => setStep(4)}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white"
                >
                  Next: Review
                </button>
              </div>
            </div>
          )}
          {step === 4 && (
            <div className="space-y-3 text-sm">
              <h2 className="text-base font-semibold">Review & Provision</h2>
              <p>Organization: <strong>{orgName}</strong> ({orgSlug})</p>
              <p>Primary Admin: <strong>{adminName}</strong> ({adminEmail})</p>
              <p>Plan: <strong>{planCode || 'None'}</strong> · Trial: {trialDays} days</p>
              <p>Modules: {selectedModules.join(', ') || 'None'}</p>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreateTenant()}
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  Confirm & Create Tenant
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {!loading && nav === 'users' && (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <tr>
                <th className="px-4 py-3 font-semibold">Name</th>
                <th className="px-4 py-3 font-semibold">Email</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold">Super Admin</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {users.map((u) => (
                <tr key={String(u.id)}>
                  <td className="px-4 py-3 font-medium">{String(u.fullName)}</td>
                  <td className="px-4 py-3 text-slate-600">{String(u.email)}</td>
                  <td className="px-4 py-3">{String(u.status)}</td>
                  <td className="px-4 py-3">{u.isPlatformSuperAdmin ? 'Yes' : 'No'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && nav === 'subscriptions' && (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <tr>
                <th className="px-4 py-3 font-semibold">Tenant</th>
                <th className="px-4 py-3 font-semibold">Plan</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold">Period End</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {subs.map((s) => (
                <tr key={String(s.id)}>
                  <td className="px-4 py-3 font-medium">{String(s.tenantName)}</td>
                  <td className="px-4 py-3 text-slate-600">{String(s.planName ?? s.planCode ?? 'Custom')}</td>
                  <td className="px-4 py-3">{String(s.status)}</td>
                  <td className="px-4 py-3 text-slate-600">{String(s.currentPeriodEnd ?? '—')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && (nav === 'plans' || nav === 'modules' || nav === 'features' || nav === 'audit') && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {(nav === 'plans' ? plans : nav === 'modules' ? modules : features).map((item, i) => (
            <div key={i} className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="text-sm font-semibold text-slate-900">
                {String(item.name ?? item.displayName ?? item.featureKey ?? item.moduleKey ?? 'Item')}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                {String(item.description ?? item.planCode ?? item.moduleKey ?? '')}
              </div>
            </div>
          ))}
        </div>
      )}
    </EnterpriseShell>
  );
}
