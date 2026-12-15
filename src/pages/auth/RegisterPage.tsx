import React, { useEffect, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { PasswordChecklist } from '../../components/auth/PasswordChecklist';
import { isStrongPassword } from '../../utils/password-policy';
import { Activity, Lock, Mail, User as UserIcon, Building2, AlertCircle, ArrowRight, CheckCircle2, KeyRound, Send, Loader2 } from 'lucide-react';

export const RegisterPage: React.FC = () => {
  const { register, sendRegisterCode } = useAuth();
  const { t } = useLanguage();
  const navigate = useNavigate();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [department, setDepartment] = useState('Network Infrastructure');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [successRole, setSuccessRole] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // E-mail verification (ทก. 2.3.6.1): a 6-digit code is mailed to the address and has to
  // come back before the account is created. 'notRequired' = first account on a server
  // without mail set up, which the server allows so a fresh install can get its Admin.
  const [verifyState, setVerifyState] = useState<'idle' | 'sending' | 'sent' | 'notRequired'>('idle');
  const [sentTo, setSentTo] = useState('');
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [info, setInfo] = useState('');

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown(c => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  // A code proves one address only; editing the address starts over
  const emailVerifiedFor = email.trim().toLowerCase();
  useEffect(() => {
    if (sentTo && emailVerifiedFor !== sentTo) {
      setVerifyState('idle');
      setCode('');
      setInfo('');
      setCooldown(0);
    }
  }, [emailVerifiedFor, sentTo]);

  const errorText = (res: { error?: string; code?: string }, fallback: string) => {
    const known: Record<string, string> = {
      EMAIL_TAKEN: t('verifyEmailTaken'),
      MAIL_NOT_CONFIGURED: t('verifyMailNotConfigured'),
      MAIL_FAILED: t('verifyMailFailed'),
      RESEND_TOO_SOON: t('verifyResendTooSoon'),
      CODE_REQUIRED: t('verifyCodeRequired'),
      NO_CODE: t('verifyCodeRequired'),
      CODE_EXPIRED: t('verifyCodeExpired'),
      CODE_INVALID: t('verifyCodeInvalid'),
      TOO_MANY_ATTEMPTS: t('verifyTooManyAttempts'),
    };
    return (res.code && known[res.code]) || res.error || fallback;
  };

  const handleSendCode = async () => {
    setError('');
    setInfo('');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError(t('verifyEnterEmail'));
      return;
    }
    setVerifyState('sending');
    const res = await sendRegisterCode(email.trim());
    if (!res.success) {
      setVerifyState(sentTo === emailVerifiedFor && code !== '' ? 'sent' : 'idle');
      setError(errorText(res, 'Could not send the code'));
      return;
    }
    setSentTo(emailVerifiedFor);
    if (res.verificationRequired === false) {
      setVerifyState('notRequired');
      return;
    }
    setVerifyState('sent');
    setCooldown(60);
    setInfo(t('verifyCodeSent').replace('{email}', email.trim()));
  };

  // Which role a new account gets is the server's decision (the first account, or the
  // first one once no active Admin is left, becomes Admin). Nobody is signed in on
  // this page, so the browser cannot know in advance — the banner states the policy
  // and the success message reports the role that was actually assigned.
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (verifyState !== 'sent' && verifyState !== 'notRequired') {
      setError(t('verifyEmailFirst'));
      return;
    }
    if (verifyState === 'sent' && !/^\d{6}$/.test(code.trim())) {
      setError(t('verifyCodeRequired'));
      return;
    }

    // The server enforces the same rules; check here too so the user is told before the round trip
    if (!isStrongPassword(password)) {
      setError(t('passwordWeak'));
      return;
    }

    if (password !== confirmPassword) {
      setError(t('passwordsDoNotMatch'));
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await register(name, email, password, department, verifyState === 'sent' ? code.trim() : undefined);
      if (res.success) {
        setSuccessRole(res.assignedRole || 'Viewer');
        setTimeout(() => {
          navigate('/dashboard');
        }, 1500);
      } else {
        setError(errorText(res, 'Registration failed'));
        // These mean the code is gone on the server; let them ask for a new one now
        if (res.code === 'CODE_EXPIRED' || res.code === 'TOO_MANY_ATTEMPTS' || res.code === 'NO_CODE') {
          setCode('');
          setCooldown(0);
        }
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 flex flex-col justify-between p-4 selection:bg-cyan-500/20 selection:text-cyan-300">
      <div className="max-w-md w-full mx-auto my-auto py-8">
        <div className="bg-white dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700/80 rounded-2xl p-6 sm:p-8 shadow-2xl backdrop-blur-md">
          <div className="text-center mb-6">
            <div className="inline-flex w-12 h-12 rounded-xl bg-cyan-50 dark:bg-cyan-950/60 border border-cyan-200 dark:border-cyan-800 text-cyan-600 dark:text-cyan-400 items-center justify-center mb-3">
              <Activity className="w-6 h-6 animate-pulse" />
            </div>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-white">{t('registerTitle')}</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{t('registerSubtitle')}</p>
          </div>

          {error && (
            <div className="mb-4 p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/60 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          {successRole && (
            <div className="mb-4 p-3 rounded-lg bg-cyan-50 dark:bg-cyan-950/40 border border-cyan-200 dark:border-cyan-800/60 text-cyan-700 dark:text-cyan-300 text-xs flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-cyan-600 dark:text-cyan-400" />
              <span>
                {t('registerSuccessPrefix')} <strong>{successRole}</strong> {t('registerSuccessSuffix')}
              </span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-3.5">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">{t('userName')}</label>
              <div className="relative">
                <UserIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                <input
                  type="text"
                  required
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="e.g. Tanawat Boonme"
                  className="w-full bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700 rounded-lg pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-cyan-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">{t('userEmail')}</label>
              <div className="relative">
                <Mail className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  placeholder="operator@netmonitor.internal"
                  className="w-full bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700 rounded-lg pl-9 pr-28 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-cyan-500 font-mono"
                />
                {verifyState !== 'notRequired' && (
                  <button
                    type="button"
                    onClick={handleSendCode}
                    disabled={verifyState === 'sending' || cooldown > 0 || email.trim() === ''}
                    className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-cyan-600 hover:bg-cyan-500 text-white text-[11px] font-semibold whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {verifyState === 'sending' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />}
                    {cooldown > 0
                      ? t('verifyResendIn').replace('{s}', String(cooldown))
                      : verifyState === 'sent'
                      ? t('verifyResend')
                      : t('verifySendCode')}
                  </button>
                )}
              </div>
              {info && <p className="mt-1.5 text-[11px] text-emerald-600 dark:text-emerald-400">{info}</p>}
              {verifyState === 'idle' && !info && (
                <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">{t('verifyHint')}</p>
              )}
            </div>

            {verifyState === 'sent' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">{t('verifyCodeLabel')}</label>
                <div className="relative">
                  <KeyRound className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    value={code}
                    onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="123456"
                    className="w-full bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700 rounded-lg pl-9 pr-3 py-2 text-sm tracking-[0.4em] text-slate-900 dark:text-white placeholder-slate-300 dark:placeholder-slate-600 focus:outline-none focus:ring-1 focus:ring-cyan-500 font-mono"
                  />
                </div>
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">{t('department')}</label>
              <div className="relative">
                <Building2 className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                <input
                  type="text"
                  required
                  value={department}
                  onChange={e => setDepartment(e.target.value)}
                  placeholder="NOC Operations"
                  className="w-full bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700 rounded-lg pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-cyan-500"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">{t('password')}</label>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                  <input
                    type="password"
                    required
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className="w-full bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700 rounded-lg pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-cyan-500 font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">{t('confirmPassword')}</label>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                  <input
                    type="password"
                    required
                    value={confirmPassword}
                    onChange={e => setConfirmPassword(e.target.value)}
                    placeholder="••••••••"
                    className="w-full bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700 rounded-lg pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-cyan-500 font-mono"
                  />
                </div>
              </div>
            </div>

            <PasswordChecklist password={password} />

            <button
              type="submit"
              className="w-full mt-2 py-2.5 px-4 rounded-lg bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-semibold text-xs tracking-wide shadow-md shadow-cyan-600/30 transition-all flex items-center justify-center gap-2"
            >
              <span>{t('registerButton')}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </form>

          <div className="mt-5 text-center text-xs text-slate-500 dark:text-slate-400">
            {t('haveAccount')}{' '}
            <Link to="/login" className="text-cyan-600 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 font-semibold underline underline-offset-2">
              {t('loginHere')}
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
};
