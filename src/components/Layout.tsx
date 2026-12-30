import React, { Suspense, useEffect, useRef, useState } from 'react';
import { Outlet, NavLink, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { strings } from '../strings';
import { setLang, useLang, type Lang } from '../i18n';
import { PageSkeleton } from './AppSkeleton';
import { isDemoData, useRepository } from '../data';
import {
  LayoutDashboard,
  Boxes,
  PackageSearch,
  Truck,
  Users,
  LogOut,
  Sun,
  Moon,
  X,
  FileText,
  UserCheck,
  MoreHorizontal,
  RotateCcw,
} from 'lucide-react';

const N = strings.nav;

type NavItem = { to: string; icon: React.ComponentType<{ className?: string }>; label: string };

const ADMIN_NAV: NavItem[] = [
  { to: '/admin/dashboard', icon: LayoutDashboard, get label() { return N.dashboard; } },
  { to: '/parcels', icon: PackageSearch, get label() { return N.parcels; } },
  { to: '/repacking', icon: Boxes, get label() { return N.repacking; } },
  { to: '/couriers', icon: Truck, get label() { return N.couriers; } },
  { to: '/customers', icon: Users, get label() { return N.customers; } },
  { to: '/admin/logs', icon: FileText, get label() { return N.logs; } },
  { to: '/admin/staff', icon: UserCheck, get label() { return N.staff; } },
];

const STAFF_NAV: NavItem[] = [
  { to: '/parcels', icon: PackageSearch, get label() { return N.parcels; } },
  { to: '/repacking', icon: Boxes, get label() { return N.repacking; } },
  { to: '/couriers', icon: Truck, get label() { return N.couriers; } },
  { to: '/customers', icon: Users, get label() { return N.customers; } },
];

/** Admin phone tabs: the four most used, the rest live under "More" */
const ADMIN_TABS = ADMIN_NAV.slice(0, 4);

const Logo: React.FC<{ size?: string }> = ({ size = 'h-8 w-8' }) => (
  <span className={`${size} rounded-md bg-white ring-1 ring-slate-200 dark:ring-slate-700 flex items-center justify-center overflow-hidden shrink-0`}>
    <img
      src="/sk-logo.jpg"
      alt=""
      className="w-full h-full object-contain"
      onError={(e) => {
        (e.target as HTMLElement).style.display = 'none';
      }}
    />
  </span>
);

/** EN | မြန်မာ switch. Always visible: sidebar header on desktop, top bar on phones. */
const LangSwitch: React.FC<{ lang: Lang }> = ({ lang }) => {
  const opt = (value: Lang, label: string) => {
    const on = lang === value;
    return (
      <button
        type="button"
        role="radio"
        aria-checked={on}
        lang={value}
        onClick={() => setLang(value)}
        className={`h-7 px-2 rounded-[5px] text-xs whitespace-nowrap transition-colors ${
          on
            ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white font-semibold shadow-sm'
            : 'text-slate-500 dark:text-slate-400 font-medium hover:text-slate-900 dark:hover:text-white'
        }`}
      >
        {label}
      </button>
    );
  };
  return (
    <div role="radiogroup" aria-label={strings.ui.langLabel} className="flex shrink-0 p-0.5 rounded-md bg-slate-100 dark:bg-slate-800">
      {opt('en', 'EN')}
      {opt('my', 'မြန်မာ')}
    </div>
  );
};

const initialsOf = (name?: string) =>
  (name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('') || '?';

export const Layout: React.FC = () => {
  const { user, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const lang = useLang();
  const navigate = useNavigate();
  const location = useLocation();

  const [isMoreOpen, setIsMoreOpen] = useState(false);
  const [isAccountOpen, setIsAccountOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);

  const isAdmin = user?.role === 'admin';
  const isOwner = Boolean(user?.is_owner);
  const roleLabel = isOwner ? N.roleOwner : isAdmin ? N.roleAdmin : N.roleStaff;
  const navItems = isAdmin ? ADMIN_NAV : STAFF_NAV;
  const tabs = isAdmin ? ADMIN_TABS : STAFF_NAV;
  const isActive = (to: string) => location.pathname.startsWith(to);
  const moreIsActive = isAdmin && !ADMIN_TABS.some((t) => isActive(t.to));

  // Close menus on route change, outside click and Esc
  useEffect(() => {
    setIsMoreOpen(false);
    setIsAccountOpen(false);
  }, [location.pathname]);
  useEffect(() => {
    if (!isAccountOpen && !isMoreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (accountRef.current && !accountRef.current.contains(e.target as Node)) setIsAccountOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsAccountOpen(false);
        setIsMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [isAccountOpen, isMoreOpen]);

  const repository = useRepository();
  const [resetting, setResetting] = useState(false);
  // LOCAL DEMO ONLY: put the demo data back to how it started
  const handleResetDemo = async () => {
    if (!window.confirm(N.resetDemoConfirm)) return;
    setResetting(true);
    try {
      await repository.resetDatabase();
    } finally {
      window.location.reload();
    }
  };

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const roleTag = (
    <span
      className={`inline-flex items-center h-[18px] px-1.5 rounded whitespace-nowrap text-[10px] font-semibold uppercase tracking-[0.05em] [text-box:trim-both_cap_alphabetic] ${
        isOwner || isAdmin
          ? 'bg-[#ED7D24]/10 text-[#C96213] dark:bg-[#ED7D24]/20 dark:text-[#F5A462]'
          : 'bg-[#1E75BB]/10 text-[#155A92] dark:bg-[#1E75BB]/25 dark:text-[#8CC4F0]'
      }`}
    >
      {roleLabel}
    </span>
  );

  const avatar = (sizeCls = 'w-8 h-8 text-xs') => (
    <span className={`${sizeCls} rounded-full bg-[#1E75BB] text-white font-semibold flex items-center justify-center shrink-0`} aria-hidden>
      {initialsOf(user?.name)}
    </span>
  );

  const ThemeIcon = theme === 'dark' ? Sun : Moon;
  const themeLabel = theme === 'dark' ? N.lightMode : N.darkMode;

  return (
    <div className="h-screen h-[100dvh] flex flex-col lg:flex-row overflow-hidden bg-[#FAF9F6] dark:bg-slate-950 text-slate-800 dark:text-slate-100 w-full">
      {/* ---------------- Desktop sidebar ---------------- */}
      <aside className="hidden lg:flex flex-col w-60 shrink-0 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 select-none z-30 font-ui">
        <div className="h-14 px-3 flex items-center gap-2 border-b border-slate-100 dark:border-slate-800">
          <Logo />
          <div className="min-w-0 flex-1 flex flex-col items-start gap-1">
            <span className="text-[15px] leading-none font-semibold text-slate-900 dark:text-white whitespace-nowrap">{strings.app.title}</span>
            {roleTag}
          </div>
          <LangSwitch lang={lang} />
        </div>

        <nav aria-label={N.menu} className="flex-1 overflow-y-auto px-2.5 py-3 space-y-0.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = isActive(item.to);
            return (
              <NavLink
                key={item.to}
                to={item.to}
                aria-current={active ? 'page' : undefined}
                className={`relative flex items-center gap-2.5 h-9 px-2.5 rounded-md text-[13px] transition-colors ${
                  active
                    ? 'bg-[#E8F1FA] text-[#155A92] font-semibold dark:bg-[#1E75BB]/15 dark:text-[#8CC4F0]'
                    : 'text-slate-600 dark:text-slate-300 font-medium hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-white'
                }`}
              >
                {active && <span className="absolute -left-2.5 top-2 bottom-2 w-[3px] rounded-r bg-[#1E75BB]" aria-hidden />}
                <Icon className="w-4 h-4 shrink-0" />
                {item.label}
              </NavLink>
            );
          })}
        </nav>

        <div className="p-2.5 border-t border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2.5 px-1.5 py-1.5">
            {avatar()}
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium text-slate-900 dark:text-white truncate">{user?.name || N.roleStaff}</p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">{user?.email || user?.username}</p>
            </div>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={themeLabel}
              title={themeLabel}
              className="w-8 h-8 rounded-md flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
            >
              <ThemeIcon className="w-4 h-4" />
            </button>
          </div>
          {isDemoData && (
            <button
              type="button"
              onClick={handleResetDemo}
              disabled={resetting}
              className="mt-1 w-full h-9 px-2.5 rounded-md flex items-center gap-2.5 text-[13px] font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 hover:bg-slate-100 dark:hover:text-white dark:hover:bg-slate-800 disabled:opacity-50 transition-colors"
            >
              <RotateCcw className={`w-4 h-4 ${resetting ? 'animate-spin' : ''}`} />
              {N.resetDemo}
            </button>
          )}
          <button
            type="button"
            onClick={handleLogout}
            className="mt-1 w-full h-9 px-2.5 rounded-md flex items-center gap-2.5 text-[13px] font-medium text-slate-600 dark:text-slate-300 hover:text-red-600 hover:bg-red-50 dark:hover:text-red-400 dark:hover:bg-red-950/30 transition-colors"
          >
            <LogOut className="w-4 h-4" />
            {N.signOut}
          </button>
        </div>
      </aside>

      {/* ---------------- Phone header ---------------- */}
      <header className="lg:hidden shrink-0 z-40 w-full bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 font-ui safe-top">
        <div className="h-12 pl-3 pr-1.5 flex items-center gap-2">
          <Logo size="h-7 w-7" />
          <span className="text-[15px] font-semibold text-slate-900 dark:text-white [text-box:trim-both_cap_alphabetic]">{strings.app.title}</span>
          {roleTag}
          <span className="flex-1" />
          <LangSwitch lang={lang} />
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={themeLabel}
            className="w-10 h-10 rounded-md flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
          >
            <ThemeIcon className="w-[18px] h-[18px]" />
          </button>

          {/* Account menu (sign out lives here so it can't be tapped by accident) */}
          <div ref={accountRef} className="relative">
            <button
              type="button"
              onClick={() => setIsAccountOpen((v) => !v)}
              aria-label={N.account}
              aria-expanded={isAccountOpen}
              aria-haspopup="menu"
              className="w-10 h-10 rounded-md flex items-center justify-center"
            >
              {avatar('w-7 h-7 text-[11px]')}
            </button>
            {isAccountOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full mt-1 w-60 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg py-1 motion-safe:animate-fade-in"
              >
                <div className="px-3 py-2 border-b border-slate-100 dark:border-slate-800">
                  <p className="text-sm font-medium text-slate-900 dark:text-white truncate">{user?.name}</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{user?.email || user?.username}</p>
                </div>
                {isDemoData && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={handleResetDemo}
                    disabled={resetting}
                    className="w-full h-10 px-3 flex items-center gap-2.5 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    <RotateCcw className={`w-4 h-4 ${resetting ? 'animate-spin' : ''}`} />
                    {N.resetDemo}
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleLogout}
                  className="w-full h-10 px-3 flex items-center gap-2.5 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                >
                  <LogOut className="w-4 h-4" />
                  {N.signOut}
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* ---------------- Admin "More" sheet (phone) ---------------- */}
      {isAdmin && isMoreOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex flex-col justify-end font-ui">
          <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={() => setIsMoreOpen(false)} aria-hidden />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={N.menu}
            className="relative bg-white dark:bg-slate-900 rounded-t-2xl shadow-2xl dark:ring-1 dark:ring-white/10 pb-[max(0.5rem,env(safe-area-inset-bottom))] motion-safe:animate-sheet-up"
          >
            <div className="mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
            <div className="flex items-center pl-4 pr-1.5 h-12">
              <h2 className="flex-1 text-[15px] font-semibold text-slate-900 dark:text-white">{N.menu}</h2>
              <button
                type="button"
                onClick={() => setIsMoreOpen(false)}
                aria-label={strings.common.close}
                className="w-9 h-9 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="px-2 pb-2 space-y-0.5">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = isActive(item.to);
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    aria-current={active ? 'page' : undefined}
                    className={`flex items-center gap-3 h-11 px-3 rounded-md text-sm transition-colors ${
                      active
                        ? 'bg-[#E8F1FA] text-[#155A92] font-semibold dark:bg-[#1E75BB]/15 dark:text-[#8CC4F0]'
                        : 'text-slate-700 dark:text-slate-200 font-medium hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="w-[18px] h-[18px]" />
                    {item.label}
                  </NavLink>
                );
              })}
            </nav>
          </div>
        </div>
      )}

      {/* ---------------- Page ---------------- */}
      <div className="flex-1 flex flex-col h-full overflow-hidden w-full">
        <main className="flex-1 pb-6 overflow-y-auto w-full overscroll-contain">
          <Suspense key={lang} fallback={<PageSkeleton />}>
            <Outlet />
          </Suspense>
        </main>

        {/* ---------------- Phone bottom tabs ---------------- */}
        <nav
          aria-label={N.menu}
          className="lg:hidden shrink-0 nav-safe-bottom bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 z-40 no-print font-ui"
        >
          <div className="max-w-md mx-auto flex">
            {tabs.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.to);
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  aria-current={active ? 'page' : undefined}
                  className={`relative flex-1 h-14 flex flex-col items-center justify-center gap-0.5 transition-colors ${
                    active ? 'text-[#1E75BB] dark:text-[#5BA3DC]' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  {active && <span className="absolute top-0 inset-x-5 h-[2px] rounded-b bg-[#1E75BB] dark:bg-[#5BA3DC]" aria-hidden />}
                  <Icon className="w-5 h-5" />
                  <span className={`text-[11px] leading-tight ${active ? 'font-semibold' : 'font-medium'}`}>{item.label}</span>
                </NavLink>
              );
            })}
            {isAdmin && (
              <button
                type="button"
                onClick={() => setIsMoreOpen(true)}
                aria-haspopup="dialog"
                className={`relative flex-1 h-14 flex flex-col items-center justify-center gap-0.5 transition-colors ${
                  moreIsActive ? 'text-[#1E75BB] dark:text-[#5BA3DC]' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                {moreIsActive && <span className="absolute top-0 inset-x-5 h-[2px] rounded-b bg-[#1E75BB] dark:bg-[#5BA3DC]" aria-hidden />}
                <MoreHorizontal className="w-5 h-5" />
                <span className={`text-[11px] leading-tight ${moreIsActive ? 'font-semibold' : 'font-medium'}`}>{N.more}</span>
              </button>
            )}
          </div>
        </nav>
      </div>
    </div>
  );
};
