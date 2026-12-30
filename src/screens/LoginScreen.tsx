import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { strings } from '../strings';
import { Eye, EyeOff, Loader2, AlertCircle } from 'lucide-react';

const A = strings.auth;

// Phone inputs stay at 16px so iOS does not zoom in.
const input =
  'w-full h-11 px-3.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-base sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 shadow-[0_1px_2px_rgba(15,23,42,0.04)] focus:outline-none focus:border-[#1E75BB] focus:ring-[3px] focus:ring-[#1E75BB]/15 aria-[invalid=true]:border-red-400 dark:aria-[invalid=true]:border-red-500/70 transition-[border-color,box-shadow]';
const label = 'block text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-1.5';

/** Faint grid behind the card, fading out towards the edges. */
const gridBg: React.CSSProperties = {
  backgroundImage:
    'linear-gradient(var(--grid) 1px, transparent 1px), linear-gradient(90deg, var(--grid) 1px, transparent 1px)',
  backgroundSize: '40px 40px',
  maskImage: 'radial-gradient(ellipse 60% 55% at 50% 45%, #000 30%, transparent 100%)',
  WebkitMaskImage: 'radial-gradient(ellipse 60% 55% at 50% 45%, #000 30%, transparent 100%)',
};

export const LoginScreen: React.FC = () => {
  const { login, user } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [stayLoggedIn, setStayLoggedIn] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [capsOn, setCapsOn] = useState(false);

  useEffect(() => {
    if (user) {
      if (user.role === 'admin') {
        navigate('/admin/dashboard');
      } else {
        navigate('/parcels');
      }
    }
  }, [user, navigate]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;

    setError(null);
    setIsSubmitting(true);
    try {
      const loggedIn = await login(email.trim(), password, stayLoggedIn);
      if (loggedIn.role === 'admin') {
        navigate('/admin/dashboard');
      } else {
        navigate('/parcels');
      }
    } catch {
      setError(A.wrong);
    } finally {
      setIsSubmitting(false);
    }
  };

  const onPwKey = (e: React.KeyboardEvent<HTMLInputElement>) => setCapsOn(e.getModifierState?.('CapsLock') ?? false);

  return (
    <div className="relative min-h-screen min-h-[100dvh] flex items-center justify-center px-4 py-10 safe-top safe-bottom font-ui bg-[#F5F6F8] dark:bg-slate-950 text-slate-800 dark:text-slate-100 overflow-hidden [--grid:rgba(15,23,42,0.05)] dark:[--grid:rgba(255,255,255,0.04)]">
      <div aria-hidden className="absolute inset-0 pointer-events-none" style={gridBg} />

      <div className="relative w-full max-w-[400px] rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_12px_32px_-12px_rgba(15,23,42,0.18)] dark:shadow-[0_12px_32px_-12px_rgba(0,0,0,0.6)] overflow-hidden">
        {/* SK blue top edge, same accent as the app's cards */}
        <div aria-hidden className="h-[3px] bg-[#1E75BB]" />

        <div className="px-6 pt-8 pb-7 sm:px-8 sm:pt-9 sm:pb-8">
          <div className="flex flex-col items-center text-center">
            <span className="h-14 w-14 rounded-xl bg-white ring-1 ring-slate-200 dark:ring-slate-700 shadow-sm flex items-center justify-center overflow-hidden">
              <img src="/sk-logo.jpg" alt={strings.app.title} className="w-full h-full object-contain" />
            </span>
            <h1 className="mt-5 text-[22px] font-semibold tracking-tight text-slate-900 dark:text-white">{A.signInTitle}</h1>
          </div>

          <form onSubmit={handleSubmit} className="mt-7 space-y-5" noValidate>
            {error && (
              <div role="alert" className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-100 dark:border-red-900/40 text-[13px] text-red-700 dark:text-red-300">
                <AlertCircle className="w-4 h-4 mt-px shrink-0" aria-hidden />
                <span>{error}</span>
              </div>
            )}

            <div>
              <label htmlFor="login-email" className={label}>
                {A.email}
              </label>
              <input
                id="login-email"
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (error) setError(null);
                }}
                placeholder={A.emailPh}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                inputMode="email"
                className={input}
                aria-invalid={!!error}
                required
              />
            </div>

            <div>
              <label htmlFor="login-password" className={label}>
                {A.password}
              </label>
              <div className="relative">
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={onPwKey}
                  onKeyUp={onPwKey}
                  onBlur={() => setCapsOn(false)}
                  placeholder={A.passwordPh}
                  autoComplete="current-password"
                  className={`${input} pr-11`}
                  aria-invalid={!!error}
                  aria-describedby={capsOn ? 'login-caps' : undefined}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute inset-y-0 right-0 w-11 flex items-center justify-center rounded-r-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E75BB]/40"
                  aria-label={showPassword ? A.hidePw : A.showPw}
                  aria-pressed={showPassword}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              {capsOn && (
                <p id="login-caps" className="mt-1.5 text-xs text-amber-700 dark:text-amber-400">
                  {A.capsLock}
                </p>
              )}
            </div>

            <label className="flex items-center gap-2.5 cursor-pointer select-none text-[13px] text-slate-700 dark:text-slate-300 w-fit">
              <input
                type="checkbox"
                checked={stayLoggedIn}
                onChange={(e) => setStayLoggedIn(e.target.checked)}
                className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-[#1E75BB] focus:ring-[#1E75BB] cursor-pointer"
              />
              <span>{A.stay}</span>
            </label>

            <button
              type="submit"
              disabled={isSubmitting || !email.trim() || !password}
              className="w-full h-11 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:bg-[#1E75BB]/45 dark:disabled:bg-[#1E75BB]/30 dark:disabled:text-white/60 disabled:cursor-not-allowed text-white text-sm font-semibold flex items-center justify-center gap-2 shadow-[0_1px_2px_rgba(15,23,42,0.12)] transition-colors"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden />
                  <span>{A.submitting}</span>
                </>
              ) : (
                <span>{A.submit}</span>
              )}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};
