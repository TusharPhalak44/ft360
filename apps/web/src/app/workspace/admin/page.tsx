'use client';

import { useRouter } from 'next/navigation';
import React, { useCallback, useEffect, useState } from 'react';
import { EnterpriseShell, type NavItem } from '@/components/EnterpriseShell';
import { ApiClientError, authApi } from '@/lib/api/client';
import { platformTestingApi } from '@/lib/api/platform-client';

const ADMIN_NAV: NavItem[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'members', label: 'Members' },
  { key: 'invitations', label: 'Invitations' },
  { key: 'roles', label: 'Roles & Permissions' },
  { key: 'subscription', label: 'Subscription' },
  { key: 'modules', label: 'Modules & Features' },
  { key: 'usage', label: 'Usage & Seats' },
  { key: 'workspace', label: '← Business Workspace', href: '/workspace' },
];

export default function TenantAdminConsolePage() {
  const router = useRouter();
  const [nav, setNav] = useState('overview');
  const [userEmail, setUserEmail] = useState('');
  const [orgId, setOrgId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [members, setMembers] = useState<Record<string, unknown>[]>([]);
  const [invitations, setInvitations] = useState<Record<string, unknown>[]>([]);
  const [roles, setRoles] = useState<Record<string, unknown>[]>([]);
  const [permissions, setPermissions] = useState<Record<string, unknown>[]>([]);
  const [subscription, setSubscription] = useState<Record<string, unknown> | null>(null);
  const [entitlements, setEntitlements] = useState<Record<string, unknown> | null>(null);
  const [seats, setSeats] = useState<Record<string, unknown> | null>(null);
  const [usage, setUsage] = useState<Record<string, unknown>[]>([]);

  const [inviteEmail, setInviteEmail] = useState('');
  const [roleName, setRoleName] = useState('');
  const [roleSlug, setRoleSlug] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const meRes = await authApi.getMe();
      setUserEmail(meRes.data.user.email);
      if (!meRes.data.activeOrganization) {
        router.replace('/select-organization');
        return;
      }
      setOrgId(meRes.data.activeOrganization.tenantId);

      const results = await Promise.allSettled([
        platformTestingApi.listMemberships(),
        platformTestingApi.listInvitations(),
        platformTestingApi.listRoles(),
        platformTestingApi.listPermissions(),
        platformTestingApi.getCurrentSubscription(),
        platformTestingApi.getEffectiveEntitlements(),
        platformTestingApi.getSeats(),
        platformTestingApi.getUsage(),
      ]);

      const toArray = (v: unknown): Record<string, unknown>[] => {
        if (Array.isArray(v)) return v as Record<string, unknown>[];
        if (v && typeof v === 'object') {
          const obj = v as Record<string, unknown>;
          for (const k of ['items', 'roles', 'permissions', 'memberships', 'invitations']) {
            if (Array.isArray(obj[k])) return obj[k] as Record<string, unknown>[];
          }
        }
        return [];
      };
      if (results[0].status === 'fulfilled') setMembers(toArray(results[0].value.data));
      if (results[1].status === 'fulfilled') setInvitations(toArray(results[1].value.data));
      if (results[2].status === 'fulfilled') setRoles(toArray(results[2].value.data));
      if (results[3].status === 'fulfilled') setPermissions(toArray(results[3].value.data));
      if (results[4].status === 'fulfilled') setSubscription(results[4].value.data);
      if (results[5].status === 'fulfilled') setEntitlements(results[5].value.data);
      if (results[6].status === 'fulfilled') setSeats(results[6].value.data);
      if (results[7].status === 'fulfilled') setUsage(results[7].value.data);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        router.replace('/login');
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load tenant admin console.');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const targetRoleId = roles[0]?.id ? String(roles[0].id) : '';
      await platformTestingApi.createInvitation({ email: inviteEmail, targetRoleId });
      setNotice(`Invitation sent to ${inviteEmail}.`);
      setInviteEmail('');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to send invitation.');
    }
  };

  const handleCreateRole = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await platformTestingApi.createRole({ name: roleName, slug: roleSlug, description: 'Custom role' });
      setNotice(`Role "${roleName}" created.`);
      setRoleName('');
      setRoleSlug('');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to create role.');
    }
  };

  const activeModules = Object.entries(
    (entitlements?.modules as Record<string, { enabled?: boolean }>) ?? {},
  ).filter(([, v]) => v?.enabled);

  return (
    <EnterpriseShell
      brandTitle="FunnelTrack360"
      brandSubtitle="Tenant Administration"
      navItems={ADMIN_NAV}
      activeKey={nav}
      onSelectNav={setNav}
      pageTitle="Organization Admin Console"
      pageDescription="Manage organization members, invitations, roles, subscription, and seat usage."
      breadcrumbs={['Workspace', 'Admin', ADMIN_NAV.find((i) => i.key === nav)?.label ?? 'Overview']}
      userEmail={userEmail}
      orgLabel={orgId ? `Org: ${orgId.slice(0, 8)}…` : undefined}
      onLogout={() => void authApi.logout().finally(() => router.replace('/login'))}
    >
      {loading && <p className="text-sm text-slate-500">Loading organization administration...</p>}
      {error && (
        <div role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-900">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
          {notice}
        </div>
      )}

      {!loading && nav === 'overview' && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Active Members</div>
            <div className="mt-1 text-2xl font-bold text-slate-900">{members.length}</div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Pending Invitations</div>
            <div className="mt-1 text-2xl font-bold text-slate-900">
              {invitations.filter((i) => i.status === 'PENDING').length}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Seat Usage</div>
            <div className="mt-1 text-2xl font-bold text-slate-900">
              {String(seats?.usedSeats ?? 0)} / {String(seats?.seatLimit ?? '∞')}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-medium text-slate-500">Active Modules</div>
            <div className="mt-1 text-2xl font-bold text-indigo-700">{activeModules.length}</div>
          </div>
        </div>
      )}

      {!loading && nav === 'members' && (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <tr>
                <th className="px-4 py-3 font-semibold">Member</th>
                <th className="px-4 py-3 font-semibold">Email</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold">Primary Owner</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {members.map((m) => (
                <tr key={String(m.id)}>
                  <td className="px-4 py-3 font-medium">{String(m.fullName ?? m.userId)}</td>
                  <td className="px-4 py-3 text-slate-600">{String(m.email ?? '—')}</td>
                  <td className="px-4 py-3">{String(m.status)}</td>
                  <td className="px-4 py-3">{m.isPrimaryOwner ? 'Yes' : 'No'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && nav === 'invitations' && (
        <div className="space-y-4">
          <form onSubmit={(e) => void handleInvite(e)} className="flex flex-wrap gap-2">
            <input
              type="email"
              required
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="colleague@company.com"
              className="w-72 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            />
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              Send Invitation
            </button>
          </form>
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">Email</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold">Expires</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {invitations.map((inv) => (
                  <tr key={String(inv.id)}>
                    <td className="px-4 py-3 font-medium">{String(inv.email)}</td>
                    <td className="px-4 py-3">{String(inv.status)}</td>
                    <td className="px-4 py-3 text-slate-600">{String(inv.expiresAt ?? '—')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {!loading && nav === 'roles' && (
        <div className="space-y-4">
          <form onSubmit={(e) => void handleCreateRole(e)} className="flex flex-wrap gap-2">
            <input
              type="text"
              required
              value={roleName}
              onChange={(e) => setRoleName(e.target.value)}
              placeholder="Role Name"
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            />
            <input
              type="text"
              required
              value={roleSlug}
              onChange={(e) => setRoleSlug(e.target.value)}
              placeholder="role-slug"
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            />
            <button
              type="submit"
              className="rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white"
            >
              Create Custom Role
            </button>
          </form>
          <div className="grid gap-3 sm:grid-cols-2">
            {roles.map((r) => (
              <div key={String(r.id)} className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="text-sm font-semibold">{String(r.name)}</div>
                <div className="text-xs text-slate-500">{String(r.slug)} · {String(r.description ?? '')}</div>
              </div>
            ))}
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-semibold text-slate-700">Available Tenant Permissions ({permissions.length})</div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {permissions.map((p) => (
                <span key={String(p.id)} className="rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">
                  {String(p.code)}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}

      {!loading && (nav === 'subscription' || nav === 'modules' || nav === 'usage') && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-sm font-semibold text-slate-900">
              Subscription Status: {String(subscription?.status ?? 'NONE')}
            </div>
            <div className="mt-1 text-xs text-slate-600">
              Active Modules: {activeModules.map(([k]) => k.toUpperCase()).join(', ') || 'None'}
            </div>
            <div className="mt-1 text-xs text-slate-600">
              Seats: {String(seats?.usedSeats ?? 0)} / {String(seats?.seatLimit ?? 'Unlimited')}
            </div>
            <div className="mt-1 text-xs text-slate-600">
              Usage Meters Tracked: {usage.length}
            </div>
          </div>
        </div>
      )}
    </EnterpriseShell>
  );
}
