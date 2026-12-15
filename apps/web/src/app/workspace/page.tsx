'use client';

import { useRouter } from 'next/navigation';
import React, { useCallback, useEffect, useState } from 'react';
import { EnterpriseShell, type NavItem } from '@/components/EnterpriseShell';
import { ApiClientError, authApi } from '@/lib/api/client';
import { platformTestingApi } from '@/lib/api/platform-client';

const MODULE_LABELS: Record<string, string> = {
  hrms: 'HRMS',
  crm: 'CRM',
  sales: 'Sales',
  operations: 'Operations',
  projects: 'Projects',
  tasks: 'Tasks',
  finance: 'Finance',
  marketing: 'Marketing',
  support: 'Customer Support',
  inventory: 'Inventory',
  workflows: 'Workflow Automation',
  analytics: 'Analytics',
  jarvis: 'Jarvis AI',
};

export default function TenantBusinessWorkspacePage() {
  const router = useRouter();
  const [activeKey, setActiveKey] = useState('home');
  const [userEmail, setUserEmail] = useState('');
  const [orgId, setOrgId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [entitledModules, setEntitledModules] = useState<string[]>([]);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const meRes = await authApi.getMe();
      setUserEmail(meRes.data.user.email);
      if (!meRes.data.activeOrganization) {
        if (meRes.data.user.isPlatformSuperAdmin) {
          router.replace('/platform');
          return;
        }
        setOrgId('');
        setEntitledModules([]);
        setLoading(false);
        return;
      }
      setOrgId(meRes.data.activeOrganization.tenantId);

      const entRes = await platformTestingApi.getEffectiveEntitlements().catch(() => null);
      const mods = (entRes?.data?.modules as Record<string, { enabled?: boolean }>) ?? {};
      setEntitledModules(
        Object.entries(mods)
          .filter(([, v]) => v?.enabled)
          .map(([k]) => k),
      );
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        router.replace('/login');
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load workspace.');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  const navItems: NavItem[] = [
    { key: 'home', label: 'Home' },
    ...entitledModules.map((m) => ({ key: m, label: MODULE_LABELS[m] ?? m.toUpperCase() })),
    { key: 'admin', label: 'Organization Admin', href: '/workspace/admin' },
  ];

  return (
    <EnterpriseShell
      brandTitle="FunnelTrack360"
      brandSubtitle="Business Workspace"
      navItems={navItems}
      activeKey={activeKey}
      onSelectNav={setActiveKey}
      pageTitle={activeKey === 'home' ? 'Workspace Home' : `${MODULE_LABELS[activeKey] ?? activeKey.toUpperCase()} Module`}
      pageDescription={
        activeKey === 'home'
          ? 'Your subscribed business modules and organization workspace.'
          : 'Subscribed module landing page.'
      }
      breadcrumbs={['Workspace', activeKey === 'home' ? 'Home' : MODULE_LABELS[activeKey] ?? activeKey.toUpperCase()]}
      userEmail={userEmail}
      orgLabel={orgId ? `Org: ${orgId.slice(0, 8)}…` : undefined}
      onLogout={() => void authApi.logout().finally(() => router.replace('/login'))}
    >
      {loading && <p className="text-sm text-slate-500">Loading workspace...</p>}
      {error && (
        <div role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-900">
          {error}
        </div>
      )}

      {!loading && !orgId && (
        <div
          data-testid="unscoped-workspace-notice"
          className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900"
        >
          <p>
            Signed in as <strong data-testid="workspace-user-email">{userEmail}</strong> with no active organization selected.
          </p>
        </div>
      )}

      {!loading && orgId && activeKey === 'home' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <h2 className="text-base font-semibold text-slate-900">Subscribed Modules</h2>
            {entitledModules.length === 0 ? (
              <p className="mt-2 text-sm text-slate-500">
                No active module entitlements found for this organization. Contact your administrator to activate a plan.
              </p>
            ) : (
              <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {entitledModules.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setActiveKey(m)}
                    className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-left transition hover:border-indigo-300 hover:bg-indigo-50"
                  >
                    <div className="text-sm font-semibold text-slate-900">
                      {MODULE_LABELS[m] ?? m.toUpperCase()}
                    </div>
                    <div className="mt-1 text-xs text-slate-500">Active entitlement</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {!loading && activeKey !== 'home' && (
        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">
            {MODULE_LABELS[activeKey] ?? activeKey.toUpperCase()}
          </h2>
          <p className="mt-2 text-sm text-slate-600">
            Your organization holds an active entitlement for this module. Operational module workflows are not yet available in this release.
          </p>
        </div>
      )}
    </EnterpriseShell>
  );
}
