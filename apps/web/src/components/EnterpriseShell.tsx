'use client';

import Link from 'next/link';
import React, { useState } from 'react';

export interface NavItem {
  key: string;
  label: string;
  href?: string;
}

interface EnterpriseShellProps {
  brandTitle: string;
  brandSubtitle: string;
  navItems: NavItem[];
  activeKey: string;
  onSelectNav?: (key: string) => void;
  pageTitle: string;
  pageDescription: string;
  breadcrumbs: string[];
  userEmail?: string;
  orgLabel?: string;
  onLogout?: () => void;
  children: React.ReactNode;
}

export function EnterpriseShell({
  brandTitle,
  brandSubtitle,
  navItems,
  activeKey,
  onSelectNav,
  pageTitle,
  pageDescription,
  breadcrumbs,
  userEmail,
  orgLabel,
  onLogout,
  children,
}: EnterpriseShellProps) {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900">
      <aside
        className={`flex flex-col border-r border-slate-200 bg-slate-900 text-slate-100 transition-all ${
          collapsed ? 'w-16' : 'w-64'
        }`}
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-4">
          {!collapsed && (
            <div>
              <div className="text-sm font-bold tracking-tight text-white">{brandTitle}</div>
              <div className="text-[11px] text-slate-400">{brandSubtitle}</div>
            </div>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800"
          >
            {collapsed ? '→' : '←'}
          </button>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto p-2" aria-label="Primary navigation">
          {navItems.map((item) => {
            const active = item.key === activeKey;
            const cls = `flex w-full items-center rounded-lg px-3 py-2 text-left text-xs font-medium transition ${
              active
                ? 'bg-indigo-600 text-white'
                : 'text-slate-300 hover:bg-slate-800 hover:text-white'
            }`;
            if (item.href) {
              return (
                <Link key={item.key} href={item.href} className={cls}>
                  {collapsed ? item.label.slice(0, 2) : item.label}
                </Link>
              );
            }
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => onSelectNav?.(item.key)}
                className={cls}
              >
                {collapsed ? item.label.slice(0, 2) : item.label}
              </button>
            );
          })}
        </nav>
      </aside>

      <div className="flex flex-1 flex-col">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-6 py-3">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            {breadcrumbs.map((b, idx) => (
              <React.Fragment key={b}>
                {idx > 0 && <span>/</span>}
                <span className={idx === breadcrumbs.length - 1 ? 'font-semibold text-slate-900' : ''}>
                  {b}
                </span>
              </React.Fragment>
            ))}
          </div>

          <div className="flex items-center gap-3">
            {orgLabel && (
              <Link
                href="/select-organization"
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                {orgLabel}
              </Link>
            )}
            {userEmail && <span className="text-xs text-slate-600">{userEmail}</span>}
            {onLogout && (
              <button
                type="button"
                data-testid="logout-btn"
                onClick={onLogout}
                className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                Sign out
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-6">
          <div className="mb-6">
            <h1 className="text-xl font-bold text-slate-900">{pageTitle}</h1>
            <p className="mt-1 text-sm text-slate-500">{pageDescription}</p>
          </div>
          {children}
        </main>
      </div>
    </div>
  );
}
