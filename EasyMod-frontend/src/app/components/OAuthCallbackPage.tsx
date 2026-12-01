import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2 } from 'lucide-react';
import {
  OAUTH_PENDING_KEY,
  OAUTH_SAMETAB_MARKER_KEY,
} from '@/app/components/channels/oauthKeys';

// Same-origin signalling between the popup and the opener tab.
// Facebook's COOP severs `window.opener` when the popup navigates to
// facebook.com, so a BroadcastChannel that both windows subscribe to
// is the only reliable channel back to the originating tab.
const OAUTH_CHANNEL_NAME = 'easymod_oauth';

export default function OAuthCallbackPage() {
  const [searchParams] = useSearchParams();
  const { t } = useTranslation();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const error = searchParams.get('error');

    const broadcast = (payload: Record<string, unknown>) => {
      try {
        const bc = new BroadcastChannel(OAUTH_CHANNEL_NAME);
        bc.postMessage(payload);
        bc.close();
      } catch { /* BroadcastChannel unsupported — opener path handles it */ }
    };

    const closeOrRedirect = () => {
      window.close();
      // window.close() is a no-op when the browser blocks it; redirect ~120ms
      // later if we're still here so the user lands on the dashboard instead of
      // being stranded on the spinner.
      setTimeout(() => {
        if (!window.closed) {
          window.location.href = '/manage-shop/chat-settings';
        }
      }, 120);
    };

    if (error) {
      broadcast({ type: 'OAUTH_ERROR', error });
      if (window.opener) {
        try {
          window.opener.postMessage({ type: 'OAUTH_ERROR', error }, window.location.origin);
        } catch { /* opener from different origin — broadcast already sent */ }
      }
      try {
        sessionStorage.removeItem('easymod_oauth_channel_type');
        sessionStorage.removeItem('easymod_oauth_nonce');
        if (!window.opener) {
          // Same-tab flow: leave a toast for the SPA; "access_denied" means the
          // merchant cancelled — say so honestly instead of a generic failure.
          sessionStorage.setItem(
            'oauth_error',
            error === 'access_denied'
              ? t('oauthCallback.cancelled', 'Facebook authorization was cancelled. No Page was connected.')
              : t('oauthCallback.providerError', { error }),
          );
        }
      } catch { /* storage unavailable */ }
      setErrorMessage(t('oauthCallback.providerError', { error }));
      closeOrRedirect();
      return;
    }

    if (!code || !state) {
      const message = t('oauthCallback.missingParams');
      setErrorMessage(message);
      broadcast({ type: 'OAUTH_ERROR', error: 'missing_code_or_state' });
      if (window.opener) {
        try {
          window.opener.postMessage({ type: 'OAUTH_ERROR', error: 'missing_code_or_state' }, window.location.origin);
        } catch { /* opener from different origin — broadcast already sent */ }
      }
      return;
    }

    const reconnectChannelId = sessionStorage.getItem('easymod_oauth_channel_id') || undefined;
    const payload = { type: 'OAUTH_SUCCESS', code, state, channelId: reconnectChannelId };

    broadcast(payload);
    if (window.opener) {
      try {
        window.opener.postMessage(payload, window.location.origin);
      } catch { /* opener cross-origin — broadcast already delivered to the main tab */ }
    } else if (sessionStorage.getItem(OAUTH_SAMETAB_MARKER_KEY)) {
      // GENUINE same-tab redirect (the connect flow set the marker only when
      // window.open returned null). Stash the single-use code+state for
      // useMetaChannelConnection to resume when the connector remounts on
      // /manage-shop/channels. The marker is consumed here so a later
      // COOP-severed popup (opener null but NO marker) falls through to the
      // broadcast-only path and can never queue a second exchange.
      try {
        sessionStorage.removeItem(OAUTH_SAMETAB_MARKER_KEY);
        sessionStorage.setItem(
          OAUTH_PENDING_KEY,
          JSON.stringify({ code, state, channelId: reconnectChannelId }),
        );
      } catch { /* storage unavailable — nothing else to do but redirect */ }
    } else {
      // opener-less AND marker-less: a popup whose opener was severed by COOP.
      // The main tab already received the BroadcastChannel message above, so
      // writing pending here would risk a duplicate exchange — deliberately
      // skipped.
      try {
        sessionStorage.removeItem(OAUTH_SAMETAB_MARKER_KEY);
      } catch { /* ignore */ }
    }
    closeOrRedirect();
  }, [searchParams, t]);

  if (errorMessage) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-white px-4">
        <div className="max-w-sm text-center">
          <div className="w-14 h-14 rounded-full bg-red-50 flex items-center justify-center mx-auto mb-4">
            <AlertTriangle className="w-7 h-7 text-red-600" />
          </div>
          <h1 className="text-lg font-semibold text-gray-900">{t('oauthCallback.errorTitle')}</h1>
          <p className="mt-2 text-sm text-gray-600">{errorMessage}</p>
          <Link
            to="/manage-shop/chat-settings"
            className="mt-5 inline-flex items-center justify-center rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700"
          >
            {t('oauthCallback.retry')}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center min-h-screen bg-white">
      <div className="text-center">
        <div className="w-14 h-14 rounded-full bg-blue-50 flex items-center justify-center mx-auto mb-4">
          <Loader2 className="w-7 h-7 text-blue-600 animate-spin" />
        </div>
        <p className="text-gray-600 text-sm">{t('oauthCallback.connecting')}</p>
        <p className="text-gray-400 text-xs mt-1">{t('oauthCallback.connectingToAccount')}</p>
      </div>
    </div>
  );
}
