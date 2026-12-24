/**
 * AuthForm — full authentication flow orchestrator.
 *
 * Manages view state and renders the appropriate sub-component.
 * Combines SignIn, SignUp, SocialButtons, MFAChallenge, ForgotPassword,
 * MagicLink, EmailOTP, and PhoneOTP into a single cohesive flow.
 *
 * Usage:
 * ```tsx
 * <AuthProvider client={client} config={{ providers: ['google', 'github'] }}>
 *   <AuthForm onSuccess={() => navigate('/dashboard')} />
 * </AuthProvider>
 * ```
 */
import React, { useState, useCallback, useEffect, useRef, type FormEvent } from 'react';
import { useAuthContext } from '../context.js';
import { getErrorMessage } from './error-message.js';
import type { AuthView } from '../context.js';
import { useAuth } from '../hooks/useAuth.js';
import { SignIn } from './SignIn.js';
import { SignUp } from './SignUp.js';
import { SocialButtons } from './SocialButtons.js';
import { MFAChallenge } from './MFAChallenge.js';
import { ForgotPassword } from './ForgotPassword.js';
import { MagicLink } from './MagicLink.js';
import { EmailOTP } from './EmailOTP.js';
import { PhoneOTP } from './PhoneOTP.js';

function getInitialTokenFromUrl(): string {
  if (typeof window === 'undefined') return '';
  try {
    return new URLSearchParams(window.location.search).get('token') ?? '';
  } catch {
    return '';
  }
}

function scrubTokenFromUrl(): void {
  if (typeof window === 'undefined') return;
  try {
    const parsed = new URL(window.location.href);
    if (!parsed.searchParams.has('token')) return;
    parsed.searchParams.delete('token');
    const nextUrl = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    window.history?.replaceState?.(window.history.state, document.title, nextUrl);
  } catch {
    // Ignore restricted History API environments.
  }
}

function ResetPasswordView({
  onViewChange,
}: {
  onViewChange: (view: AuthView) => void;
}) {
  const { client, config, labels } = useAuthContext();
  const cx = config.classPrefix;
  const [token, setToken] = useState(getInitialTokenFromUrl);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    scrubTokenFromUrl();
  }, []);

  const handleSubmit = useCallback(async (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    if (password !== confirmPassword) {
      setError(labels.passwordsDoNotMatch);
      return;
    }
    submittingRef.current = true;
    setLoading(true);
    try {
      await client.auth.resetPassword(token.trim(), password);
      setSuccess(true);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to reset password'));
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  }, [client, token, password, confirmPassword, labels.passwordsDoNotMatch]);

  if (success) {
    return (
      <div className={`${cx}-form ${cx}-reset-password ${cx}-success`} role="status" aria-live="polite">
        <h2 className={`${cx}-title`}>{labels.resetPassword}</h2>
        <p className={`${cx}-description`}>Your password has been updated. You can now sign in.</p>
        <button type="button" className={`${cx}-link`} onClick={() => onViewChange('sign_in')}>
          {labels.backToSignIn}
        </button>
      </div>
    );
  }

  return (
    <form className={`${cx}-form ${cx}-reset-password`} onSubmit={handleSubmit} aria-busy={loading}>
      <h2 className={`${cx}-title`}>{labels.resetPassword}</h2>
      {error && <div className={`${cx}-error`} role="alert" aria-live="assertive">{error}</div>}
      <div className={`${cx}-field`}>
        <label className={`${cx}-label`} htmlFor={`${cx}-reset-token`}>
          {labels.code}
        </label>
        <input
          id={`${cx}-reset-token`}
          className={`${cx}-input`}
          type="text"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          required
          disabled={loading}
        />
      </div>
      <div className={`${cx}-field`}>
        <label className={`${cx}-label`} htmlFor={`${cx}-reset-new-password`}>
          {labels.password}
        </label>
        <input
          id={`${cx}-reset-new-password`}
          className={`${cx}-input`}
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          autoComplete="new-password"
          disabled={loading}
        />
      </div>
      <div className={`${cx}-field`}>
        <label className={`${cx}-label`} htmlFor={`${cx}-reset-confirm-password`}>
          {labels.confirmPassword}
        </label>
        <input
          id={`${cx}-reset-confirm-password`}
          className={`${cx}-input`}
          type="password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          required
          autoComplete="new-password"
          disabled={loading}
        />
      </div>
      <button type="submit" className={`${cx}-button ${cx}-button-primary`} disabled={loading}>
        {loading ? labels.loading : labels.resetPassword}
      </button>
      <button type="button" className={`${cx}-link`} onClick={() => onViewChange('sign_in')}>
        {labels.backToSignIn}
      </button>
    </form>
  );
}

function VerifyEmailView({
  onViewChange,
}: {
  onViewChange: (view: AuthView) => void;
}) {
  const { client, config, labels } = useAuthContext();
  const cx = config.classPrefix;
  const [token, setToken] = useState(getInitialTokenFromUrl);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    scrubTokenFromUrl();
  }, []);

  const handleSubmit = useCallback(async (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    submittingRef.current = true;
    setLoading(true);
    try {
      await client.auth.verifyEmail(token.trim());
      setSuccess(true);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Verification failed'));
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  }, [client, token]);

  if (success) {
    return (
      <div className={`${cx}-form ${cx}-verify-email ${cx}-success`} role="status" aria-live="polite">
        <h2 className={`${cx}-title`}>{labels.verifyCode}</h2>
        <p className={`${cx}-description`}>Your email has been verified.</p>
        <button type="button" className={`${cx}-link`} onClick={() => onViewChange('sign_in')}>
          {labels.backToSignIn}
        </button>
      </div>
    );
  }

  return (
    <form className={`${cx}-form ${cx}-verify-email`} onSubmit={handleSubmit} aria-busy={loading}>
      <h2 className={`${cx}-title`}>{labels.verifyCode}</h2>
      {error && <div className={`${cx}-error`} role="alert" aria-live="assertive">{error}</div>}
      <div className={`${cx}-field`}>
        <label className={`${cx}-label`} htmlFor={`${cx}-verify-email-token`}>
          {labels.code}
        </label>
        <input
          id={`${cx}-verify-email-token`}
          className={`${cx}-input`}
          type="text"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          required
          disabled={loading}
        />
      </div>
      <button type="submit" className={`${cx}-button ${cx}-button-primary`} disabled={loading}>
        {loading ? labels.loading : labels.verifyCode}
      </button>
      <button type="button" className={`${cx}-link`} onClick={() => onViewChange('sign_in')}>
        {labels.backToSignIn}
      </button>
    </form>
  );
}

export interface AuthFormProps {
  /** Called after successful authentication */
  onSuccess?: () => void;
  /** Override initial view (default uses config.defaultView or 'sign_in') */
  defaultView?: AuthView;
  /** Additional CSS class */
  className?: string;
}

export function AuthForm({ onSuccess, defaultView, className }: AuthFormProps) {
  const { config, labels } = useAuthContext();
  const { user, loading } = useAuth();
  const cx = config.classPrefix;
  const resetTargetView: AuthView = defaultView || config.defaultView || 'sign_in';

  const [view, setView] = useState<AuthView>(resetTargetView);
  const [mfaTicket, setMfaTicket] = useState<string | null>(null);
  const [mfaFactors, setMfaFactors] = useState<Array<{ id: string; type: string }>>([]);

  useEffect(() => {
    if (user) {
      setMfaTicket(null);
      setMfaFactors([]);
      setView(resetTargetView);
    }
  }, [user, resetTargetView]);

  const handleViewChange = useCallback((newView: AuthView) => {
    if (newView !== 'mfa_challenge') {
      setMfaTicket(null);
      setMfaFactors([]);
    }
    setView(newView);
  }, []);

  const handleSuccess = useCallback(() => {
    setMfaTicket(null);
    setMfaFactors([]);
    setView(resetTargetView);
    onSuccess?.();
  }, [onSuccess, resetTargetView]);

  const handleMfaRequired = useCallback((ticket: string, factors: Array<{ id: string; type: string }>) => {
    setMfaTicket(ticket);
    setMfaFactors(factors);
    setView('mfa_challenge');
  }, []);

  const handleMfaCancel = useCallback(() => {
    setMfaTicket(null);
    setMfaFactors([]);
    setView('sign_in');
  }, []);

  // Loading state
  if (loading) {
    return (
      <div className={`${cx}-container ${cx}-loading ${className || ''}`.trim()} role="status" aria-live="polite">
        <p>{labels.loading}</p>
      </div>
    );
  }

  // Already authenticated
  if (user) {
    return null;
  }

  // Build alternative sign-in methods links
  const altMethods: Array<{ view: AuthView; label: string }> = [];
  if (config.magicLinkEnabled && view !== 'magic_link') {
    altMethods.push({ view: 'magic_link', label: labels.signInWithMagicLink });
  }
  if (config.emailOtpEnabled && view !== 'email_otp') {
    altMethods.push({ view: 'email_otp', label: labels.signInWithEmailOtp });
  }
  if (config.phoneOtpEnabled && view !== 'phone_otp') {
    altMethods.push({ view: 'phone_otp', label: labels.signInWithPhone });
  }

  return (
    <div className={`${cx}-container ${className || ''}`.trim()}>
      {/* Main view */}
      {view === 'sign_in' && (
        <SignIn
          onSuccess={handleSuccess}
          onMfaRequired={handleMfaRequired}
          onViewChange={handleViewChange}
        />
      )}

      {view === 'sign_up' && (
        <SignUp
          onSuccess={handleSuccess}
          onViewChange={handleViewChange}
        />
      )}

      {view === 'forgot_password' && (
        <ForgotPassword onViewChange={handleViewChange} />
      )}

      {view === 'reset_password' && (
        <ResetPasswordView onViewChange={handleViewChange} />
      )}

      {view === 'verify_email' && (
        <VerifyEmailView onViewChange={handleViewChange} />
      )}

      {view === 'magic_link' && (
        <MagicLink onViewChange={handleViewChange} />
      )}

      {view === 'email_otp' && (
        <EmailOTP
          onSuccess={handleSuccess}
          onMfaRequired={handleMfaRequired}
          onViewChange={handleViewChange}
        />
      )}

      {view === 'phone_otp' && (
        <PhoneOTP
          onSuccess={handleSuccess}
          onMfaRequired={handleMfaRequired}
          onViewChange={handleViewChange}
        />
      )}

      {view === 'mfa_challenge' && (mfaTicket ? (
        <MFAChallenge
          mfaTicket={mfaTicket}
          factors={mfaFactors}
          onSuccess={handleSuccess}
          onCancel={handleMfaCancel}
        />
      ) : (
        <div className={`${cx}-form ${cx}-mfa`} role="alert" aria-live="assertive">
          <p className={`${cx}-description`}>{labels.noActiveMfaChallenge}</p>
          <button type="button" className={`${cx}-link`} onClick={handleMfaCancel}>
            {labels.backToSignIn}
          </button>
        </div>
      ))}

      {/* Social buttons (shown on sign_in and sign_up views) */}
      {(view === 'sign_in' || view === 'sign_up') && (
        <SocialButtons />
      )}

      {/* Alternative sign-in methods */}
      {(view === 'sign_in' || view === 'sign_up') && altMethods.length > 0 && (
        <div className={`${cx}-alt-methods`}>
          {altMethods.map(({ view: altView, label }) => (
            <button
              key={altView}
              type="button"
              className={`${cx}-link ${cx}-alt-method`}
              onClick={() => handleViewChange(altView)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
