/**
 * SocialButtons — OAuth provider buttons.
 *
 * Renders a button for each configured provider.
 * Uses signInWithOAuth which redirects the browser.
 */
import React, { useState, useCallback, useRef } from 'react';
import { useAuthContext } from '../context.js';
import { getErrorMessage } from './error-message.js';

/** Display labels for well-known OAuth providers */
const PROVIDER_LABELS: Record<string, string> = {
  google: 'Google',
  github: 'GitHub',
  apple: 'Apple',
  discord: 'Discord',
  twitter: 'Twitter',
  facebook: 'Facebook',
  microsoft: 'Microsoft',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
  linkedin: 'LinkedIn',
  slack: 'Slack',
  spotify: 'Spotify',
  twitch: 'Twitch',
};

export interface SocialButtonsProps {
  /** Additional CSS class */
  className?: string;
}

export function SocialButtons({ className }: SocialButtonsProps) {
  const { client, config, labels } = useAuthContext();
  const cx = config.classPrefix;
  const providers = config.providers;
  const [error, setError] = useState<string | null>(null);
  const [loadingProvider, setLoadingProvider] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const handleOAuth = useCallback((provider: string) => {
    if (submittingRef.current) return;
    setError(null);
    submittingRef.current = true;
    setLoadingProvider(provider);
    const finish = () => {
      submittingRef.current = false;
      setLoadingProvider(null);
    };
    try {
      const result = client.auth.signInWithOAuth(provider, {
        redirectUrl: config.oauthRedirectUrl,
      }) as unknown;
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        return Promise.resolve(result).then(
          finish,
          (err: unknown) => {
            setError(getErrorMessage(err, 'OAuth sign-in failed'));
            finish();
          },
        );
      }
      finish();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'OAuth sign-in failed'));
      finish();
    }
  }, [client, config.oauthRedirectUrl]);

  if (!providers || providers.length === 0) return null;

  return (
    <div className={`${cx}-social ${className || ''}`.trim()}>
      <div className={`${cx}-divider`}>
        <span>{labels.orContinueWith}</span>
      </div>

      {error && <div className={`${cx}-error`} role="alert" aria-live="assertive">{error}</div>}

      <div className={`${cx}-social-buttons`}>
        {providers.map((provider) => (
          <button
            key={provider}
            type="button"
            className={`${cx}-button ${cx}-button-social ${cx}-button-${provider}`}
            onClick={() => handleOAuth(provider)}
            disabled={loadingProvider !== null}
          >
            {Object.hasOwn(PROVIDER_LABELS, provider) ? PROVIDER_LABELS[provider] : provider}
          </button>
        ))}
      </div>
    </div>
  );
}
