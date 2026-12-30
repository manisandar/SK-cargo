import { logDevError } from '../../utils/logger';
import { AlertCircle, CheckCircle2, ChevronRight, Eye, EyeOff, Loader2, Lock, Plus, Trash2, Users, X } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useDialog } from '../../context/DialogContext';
import { StaffUser, useRepository } from '../../data';
import { strings } from '../../strings';
import { StatusTag } from '../../components/StatusTag';
import { fieldBorder, fieldInput, fieldLabel, RequiredMark } from '../../components/PackageCard';

const S = strings.staff;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ROW_GRID = 'md:grid md:grid-cols-[minmax(0,1.6fr)_minmax(0,1.6fr)_110px_110px_90px] md:gap-4 md:items-center';

export const StaffManagementScreen: React.FC = () => {
  const repository = useRepository();
  const { user: currentUser } = useAuth();
  const { showConfirm } = useDialog();

  const [staffList, setStaffList] = useState<StaffUser[]>([]);
  const [loading, setLoading] = useState(true);

  // Modal State
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [editingStaff, setEditingStaff] = useState<StaffUser | null>(null);

  // Form State
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<'staff' | 'admin'>('staff');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isActive, setIsActive] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const flash = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 2500);
  };

  const loadStaff = useCallback(async () => {
    setLoading(true);
    try {
      const data = await repository.getStaffUsers();
      setStaffList(data);
    } catch (err) {
      logDevError('Failed to load staff list:', err);
    } finally {
      setLoading(false);
    }
  }, [repository]);

  useEffect(() => {
    loadStaff();
  }, [loadStaff]);

  const handleOpenCreate = () => {
    setEmail('');
    setName('');
    setRole('staff');
    setPassword('');
    setShowPassword(false);
    setIsActive(true);
    setFormError(null);
    setIsCreateModalOpen(true);
  };

  const handleOpenEdit = (staff: StaffUser) => {
    setEditingStaff(staff);
    setEmail(staff.email || '');
    setName(staff.name);
    setRole(staff.role);
    setPassword('');
    setShowPassword(false);
    setIsActive(staff.is_active !== false);
    setFormError(null);
  };

  const closeForm = () => {
    setIsCreateModalOpen(false);
    setEditingStaff(null);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim().toLowerCase();
    const trimmedName = name.trim();
    const trimmedPassword = password.trim();
    if (!trimmedEmail || !trimmedName) {
      setFormError(S.errRequired);
      return;
    }
    if (!EMAIL_RE.test(trimmedEmail)) {
      setFormError(S.errEmail);
      return;
    }
    if (trimmedPassword.length < 8) {
      setFormError(S.errPassword);
      return;
    }
    setIsSubmitting(true);
    setFormError(null);
    try {
      await repository.createStaffUser({
        email: trimmedEmail,
        name: trimmedName,
        role: currentUserIsOwner ? role : 'staff',
        password: trimmedPassword,
      });
      setIsCreateModalOpen(false);
      flash(S.toastCreated);
      await loadStaff();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : S.errCreate);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingStaff) return;
    if (!name.trim()) {
      setFormError(S.errName);
      return;
    }
    if (email.trim() && !EMAIL_RE.test(email.trim())) {
      setFormError(S.errEmail);
      return;
    }
    const trimmedPassword = password.trim();
    if (trimmedPassword.length > 0 && trimmedPassword.length < 8) {
      setFormError(S.errPassword);
      return;
    }
    setIsSubmitting(true);
    setFormError(null);
    try {
      await repository.updateStaffUser(editingStaff.id, {
        email: email.trim().toLowerCase() || undefined,
        name: name.trim(),
        role: currentUserIsOwner ? role : editingStaff.role,
        password: trimmedPassword || undefined,
        is_active: isActive,
      });
      setEditingStaff(null);
      flash(S.toastSaved);
      await loadStaff();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : S.errUpdate);
    } finally {
      setIsSubmitting(false);
    }
  };

  const currentUserIsOwner = Boolean(currentUser?.is_owner);

  // Other admins CANNOT see the owner account in the staff page.
  // Order: owner, admins, staff; inactive accounts last; then by name.
  const visibleStaffList = useMemo(() => {
    const rank = (u: StaffUser) => (u.is_owner ? 0 : u.role === 'admin' ? 1 : 2) + (u.is_active === false ? 10 : 0);
    return staffList
      .filter((staff) => currentUserIsOwner || !staff.is_owner)
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }, [staffList, currentUserIsOwner]);

  const handleDeleteStaff = async (staffId: string, staffName: string) => {
    const confirmed = await showConfirm(S.deleteMsg(staffName), { title: S.deleteTitle, tone: 'danger', confirmText: S.delete });
    if (!confirmed) {
      return;
    }
    setIsSubmitting(true);
    setFormError(null);
    try {
      await repository.deleteStaffUser(staffId);
      setEditingStaff(null);
      flash(S.toastDeleted);
      await loadStaff();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : S.errDelete);
    } finally {
      setIsSubmitting(false);
    }
  };

  const isFormOpen = isCreateModalOpen || Boolean(editingStaff);

  // Esc closes the form (a confirm on top handles its own Esc)
  useEffect(() => {
    if (!isFormOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting && !document.querySelector('dialog[open]')) closeForm();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isFormOpen, isSubmitting]);

  // Permission rules for the open form (unchanged)
  const isEditingOwner = Boolean(editingStaff?.is_owner);
  const isEditingSelf = Boolean(editingStaff && editingStaff.id === currentUser?.id);
  const canEditRole = editingStaff ? currentUserIsOwner && !isEditingSelf && !isEditingOwner : currentUserIsOwner;
  const canToggleActive = Boolean(editingStaff) && !isEditingSelf && !isEditingOwner && (currentUserIsOwner || editingStaff?.role !== 'admin');
  const canDelete = canToggleActive;
  const roleNote = editingStaff
    ? isEditingOwner
      ? S.ownerRoleLocked
      : isEditingSelf
      ? S.ownRoleLocked
      : !currentUserIsOwner
      ? S.ownerOnlyRoles
      : null
    : !currentUserIsOwner
    ? S.ownerOnlyAdmins
    : null;
  const roleValue = editingStaff ? role : currentUserIsOwner ? role : 'staff';
  const showAdminOption = editingStaff ? currentUserIsOwner || editingStaff.role === 'admin' : currentUserIsOwner;

  return (
    <div className="font-ui px-3 sm:px-5 lg:px-8 pt-3 lg:pt-6 pb-6 max-w-7xl mx-auto w-full">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">{S.title}</h1>
          <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
            {loading && staffList.length === 0 ? '\u00A0' : S.countLabel(visibleStaffList.length)}
          </p>
        </div>
        <button
          type="button"
          onClick={handleOpenCreate}
          className="h-9 px-3.5 shrink-0 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white rounded-lg text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
        >
          <Plus className="w-4 h-4" />
          {S.addLong}
        </button>
      </div>

      {/* List */}
      <div className="mt-4 md:mt-5">
        {loading && staffList.length === 0 ? (
          <RowsSkeleton />
        ) : visibleStaffList.length === 0 ? (
          <div className="px-6 py-16 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg">
            <Users className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto" />
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">{S.empty}</p>
          </div>
        ) : (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className={`hidden ${ROW_GRID} px-4 h-9 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400`}>
              <span>{S.colName}</span>
              <span>{S.colEmail}</span>
              <span>{S.colRole}</span>
              <span>{S.colStatus}</span>
              <span />
            </div>
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {visibleStaffList.map((staff) => {
                const isSelf = staff.id === currentUser?.id;
                const isAdmin = staff.role === 'admin';
                const canEditThisStaff = currentUserIsOwner || isSelf || !isAdmin;
                return (
                  <li key={staff.id}>
                    <StaffRow
                      staff={staff}
                      isSelf={isSelf}
                      showOwner={Boolean(staff.is_owner) && currentUserIsOwner}
                      onEdit={canEditThisStaff ? () => handleOpenEdit(staff) : undefined}
                    />
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      {/* Create / edit form */}
      {isFormOpen && (
        <div className="fixed inset-0 z-50 flex flex-col justify-end sm:justify-center sm:items-center sm:p-6 font-ui">
          <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={() => !isSubmitting && closeForm()} aria-hidden />
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="staff-form-title"
            onSubmit={editingStaff ? handleEditSubmit : handleCreateSubmit}
            noValidate
            className="relative z-10 w-full sm:max-w-[440px] max-h-[94dvh] flex flex-col bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up"
          >
            <div className="sm:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
            <div className="shrink-0 flex items-center justify-between h-12 pl-4 pr-1.5 border-b border-slate-200 dark:border-slate-800">
              <h2 id="staff-form-title" className="min-w-0 truncate text-[15px] font-semibold text-slate-900 dark:text-white">
                {editingStaff ? S.editTitle : S.newTitle}
                {editingStaff && <span className="ml-2 text-[13px] font-normal text-slate-500 dark:text-slate-400">{editingStaff.name}</span>}
              </h2>
              <button
                type="button"
                onClick={closeForm}
                disabled={isSubmitting}
                aria-label={S.close}
                className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-4 space-y-3.5">
              {formError && (
                <p role="alert" className="flex items-start gap-1.5 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
                  <AlertCircle className="w-4 h-4 mt-px shrink-0" aria-hidden />
                  {formError}
                </p>
              )}

              <div>
                <label htmlFor="staff-email" className={fieldLabel}>
                  {S.email}
                  {!editingStaff && <RequiredMark />}
                </label>
                <input
                  id="staff-email"
                  type="email"
                  autoComplete="off"
                  placeholder={S.emailHint}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoFocus={!editingStaff}
                  className={`${fieldInput} ${fieldBorder(false)}`}
                />
              </div>

              <div>
                <label htmlFor="staff-name" className={fieldLabel}>
                  {S.name}
                  <RequiredMark />
                </label>
                <input
                  id="staff-name"
                  type="text"
                  autoComplete="off"
                  placeholder={S.nameHint}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className={`${fieldInput} ${fieldBorder(false)}`}
                />
              </div>

              <div>
                <span className={fieldLabel} id="staff-role-label">
                  {S.role}
                </span>
                <div role="radiogroup" aria-labelledby="staff-role-label" className="grid grid-cols-2 p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800">
                  {(['staff', 'admin'] as const).map((r) => {
                    const selected = roleValue === r;
                    const hidden = r === 'admin' && !showAdminOption;
                    return (
                      <button
                        key={r}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={!canEditRole || hidden}
                        onClick={() => setRole(r)}
                        className={`h-9 rounded-md text-[13px] font-semibold transition-colors disabled:cursor-not-allowed ${
                          selected
                            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                            : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white disabled:hover:text-slate-500 disabled:opacity-60'
                        }`}
                      >
                        {r === 'admin' ? S.admin : S.staff}
                      </button>
                    );
                  })}
                </div>
                {roleNote && (
                  <p className="mt-1 flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400">
                    <Lock className="w-3 h-3 shrink-0" aria-hidden />
                    {roleNote}
                  </p>
                )}
              </div>

              <div>
                <label htmlFor="staff-password" className={fieldLabel}>
                  {editingStaff ? S.newPassword : S.password}
                  {!editingStaff && <RequiredMark />}
                </label>
                <div className="relative">
                  <input
                    id="staff-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder={editingStaff ? S.newPasswordHint : S.passwordHint}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className={`${fieldInput} ${fieldBorder(false)} pr-11`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? S.hidePassword : S.showPassword}
                    className="absolute right-0.5 top-1/2 -translate-y-1/2 w-10 h-9 flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {editingStaff && <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{S.passwordHint}</p>}
              </div>

              {canToggleActive && (
                <label className="flex items-start justify-between gap-3 pt-1 cursor-pointer select-none">
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-slate-900 dark:text-white">{S.activeLabel}</span>
                    <span className="block text-xs text-slate-500 dark:text-slate-400">{S.activeHint}</span>
                  </span>
                  <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} className="peer sr-only" />
                  <span
                    aria-hidden
                    className="relative mt-0.5 w-10 h-6 shrink-0 rounded-full bg-slate-300 dark:bg-slate-700 peer-checked:bg-[#1E75BB] peer-focus-visible:ring-2 peer-focus-visible:ring-[#1E75BB]/40 transition-colors after:absolute after:top-0.5 after:left-0.5 after:w-5 after:h-5 after:rounded-full after:bg-white after:shadow after:transition-transform peer-checked:after:translate-x-4"
                  />
                </label>
              )}
            </div>

            <div className="shrink-0 flex items-center gap-2 px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
              {editingStaff && canDelete && (
                <button
                  type="button"
                  onClick={() => handleDeleteStaff(editingStaff.id, editingStaff.name)}
                  disabled={isSubmitting}
                  className="h-10 px-3 rounded-lg text-[13px] font-semibold text-red-600 bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60 dark:text-red-400 flex items-center gap-1.5 transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                  {S.delete}
                </button>
              )}
              <button
                type="button"
                onClick={closeForm}
                disabled={isSubmitting}
                className="ml-auto h-10 px-4 rounded-lg text-[13px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                {S.cancel}
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="h-10 px-5 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:opacity-60 text-white text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
              >
                {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                {editingStaff ? S.save : S.create}
              </button>
            </div>
          </form>
        </div>
      )}

      {toast && (
        <div role="status" aria-live="polite" className="fixed z-[70] left-1/2 -translate-x-1/2 bottom-20 lg:bottom-6 px-3.5 h-9 rounded-full bg-slate-900 dark:bg-slate-800 dark:ring-1 dark:ring-white/10 text-white text-[13px] font-medium shadow-lg flex items-center gap-2 font-ui motion-safe:animate-fade-in">
          <CheckCircle2 className="w-4 h-4 text-green-400" aria-hidden />
          {toast}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  return (parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

const StaffRow: React.FC<{ staff: StaffUser; isSelf: boolean; showOwner: boolean; onEdit?: () => void }> = ({ staff, isSelf, showOwner, onEdit }) => {
  const isAdmin = staff.role === 'admin';
  const active = staff.is_active !== false;
  const roleTag = showOwner ? (
    <StatusTag tone="partial" label={S.owner} className="shrink-0" />
  ) : isAdmin ? (
    <StatusTag tone="stored" label={S.admin} className="shrink-0" />
  ) : (
    <StatusTag tone="neutral" label={S.staff} className="shrink-0" />
  );
  const statusEl = (
    <span className={`inline-flex items-center gap-1.5 text-[13px] ${active ? 'text-slate-700 dark:text-slate-300' : 'text-slate-400 dark:text-slate-500'}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${active ? 'bg-green-500' : 'bg-slate-400'}`} aria-hidden />
      {active ? S.active : S.inactive}
    </span>
  );
  const avatar = (
    <span
      aria-hidden
      className={`w-8 h-8 shrink-0 rounded-full flex items-center justify-center text-xs font-semibold ${
        isAdmin || showOwner ? 'bg-[#E8F1FA] text-[#1E75BB] dark:bg-[#1E75BB]/20 dark:text-[#8CC4F0]' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
      } ${active ? '' : 'opacity-50'}`}
    >
      {initials(staff.name)}
    </span>
  );
  const nameEl = (
    <span className="flex items-center gap-1.5 min-w-0">
      <span className={`truncate text-sm font-semibold ${active ? 'text-slate-900 dark:text-white' : 'text-slate-500 dark:text-slate-400'}`} title={staff.name}>
        {staff.name}
      </span>
      {isSelf && (
        <span className="shrink-0 inline-flex items-center h-5 px-1.5 rounded bg-slate-100 dark:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300">{S.you}</span>
      )}
    </span>
  );
  const emailText = staff.email || staff.username;

  const body = (
    <>
      {/* Phone */}
      <span className="md:hidden flex items-center gap-3 min-w-0">
        {avatar}
        <span className="min-w-0 flex-1">
          {nameEl}
          <span className="block truncate text-xs text-slate-500 dark:text-slate-400">{emailText}</span>
        </span>
        <span className="shrink-0 flex flex-col items-end gap-1">
          {roleTag}
          {!active && <span className="text-[11px] text-slate-400 dark:text-slate-500">{S.inactive}</span>}
        </span>
        {onEdit ? <ChevronRight className="w-4 h-4 text-slate-300 dark:text-slate-600 shrink-0" aria-hidden /> : <Lock className="w-3.5 h-3.5 text-slate-300 dark:text-slate-600 shrink-0" aria-label={S.ownerManaged} />}
      </span>

      {/* Desktop */}
      <span className="hidden md:flex items-center gap-3 min-w-0">
        {avatar}
        {nameEl}
      </span>
      <span className="hidden md:block truncate text-[13px] text-slate-600 dark:text-slate-400" title={emailText}>
        {emailText}
      </span>
      <span className="hidden md:block">{roleTag}</span>
      <span className="hidden md:block">{statusEl}</span>
      <span className="hidden md:block text-right text-[13px]">
        {onEdit ? (
          <span className="font-semibold text-[#1E75BB] dark:text-[#5AA7E6]">{S.edit}</span>
        ) : (
          <span className="inline-flex items-center gap-1 text-slate-400 dark:text-slate-500">
            <Lock className="w-3 h-3" aria-hidden />
            {S.ownerManaged}
          </span>
        )}
      </span>
    </>
  );

  const cls = `w-full text-left px-4 py-2.5 ${ROW_GRID}`;
  return onEdit ? (
    <button
      type="button"
      onClick={onEdit}
      aria-label={`${S.edit} ${staff.name}`}
      className={`${cls} hover:bg-slate-50 dark:hover:bg-slate-800/50 active:bg-slate-100 dark:active:bg-slate-800 focus-visible:outline-none focus-visible:bg-slate-50 dark:focus-visible:bg-slate-800/60 transition-colors`}
    >
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  );
};

const RowsSkeleton: React.FC = () => (
  <div aria-label={strings.common.loading} className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
    {Array.from({ length: 5 }, (_, i) => (
      <div key={i} className="flex items-center gap-3 px-4 py-3 animate-pulse">
        <div className="w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800" />
        <div className="flex-1 space-y-2">
          <div className="h-3 w-1/3 rounded bg-slate-100 dark:bg-slate-800" />
          <div className="h-2.5 w-1/2 rounded bg-slate-100 dark:bg-slate-800" />
        </div>
      </div>
    ))}
  </div>
);
