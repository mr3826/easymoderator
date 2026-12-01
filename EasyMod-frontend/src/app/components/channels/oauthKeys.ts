/**
 * Leaf constants for the Facebook OAuth connect flow.
 *
 * Kept import-free so route containers (ChannelsOverview) and the callback
 * page (OAuthCallbackPage) can share the exact sessionStorage key names the
 * resume hook uses WITHOUT pulling the hook's whole module graph (api domain,
 * react-query) into the initial render. Single source of truth for the
 * same-tab resume handoff.
 */

/** Nonce binding the popup/pending state to the initiating tab (CSRF check). */
export const OAUTH_NONCE_KEY = "easymod_oauth_nonce";

/**
 * Same-tab OAuth fallback: written by OAuthCallbackPage when it loads without
 * an opener AND with the same-tab marker set, consumed exactly once by the
 * resume effect in useMetaChannelConnection when ChannelsOverview auto-opens
 * the connector on return.
 */
export const OAUTH_PENDING_KEY = "easymod_oauth_pending";

/**
 * Set by handleConnect/handleReconnect only in the branch where `window.open`
 * returned null (popup blocked → same-tab redirect). Distinguishes a genuine
 * same-tab return from a popup whose opener was severed by browser COOP, so a
 * severed popup can never queue a duplicate callback exchange.
 */
export const OAUTH_SAMETAB_MARKER_KEY = "easymod_oauth_same_tab_return";

/** Window features for the OAuth popup (opened synchronously on click). */
export const OAUTH_POPUP_FEATURES = "width=600,height=700,left=200,top=100";
