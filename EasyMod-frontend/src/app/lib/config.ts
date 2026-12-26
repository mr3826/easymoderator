// Environment configuration with validation
const validEnvironments = ['development', 'staging', 'production'] as const;
type Environment = (typeof validEnvironments)[number];

interface Config {
  apiBaseUrl: string;
  appUrl: string;
  marketingUrl: string;
  environment: Environment;
  bkashEnabled: boolean;
}

/**
 * bKash purchasing gate (launch remediation, §6).
 *
 * bKash is a live-money integration that is OFF for the controlled pilot. When
 * it is off, no purchasing surface or live-money claim may be shown to a
 * merchant — the backend also fails closed with 503, but the UI must not offer
 * a button that cannot work. Opt-in only: the flag must be the exact string
 * "true", so an unset/misconfigured build stays safely disabled.
 */
export function isBkashEnabled(): boolean {
  return import.meta.env.VITE_BKASH_ENABLED === 'true';
}

/**
 * Inbox bulk resolve/archive (queue row checkboxes + bulk action bar).
 *
 * OFF for this release: the server has no role check for
 * PATCH /api/conversation/bulk-status, a closed-status batch can stop partway
 * without reporting which rows failed, and undo cannot clear resolved_at.
 * Opt-in only — the exact string "true" enables it. Single-conversation
 * resolve stays available.
 */
export function isInboxBulkActionsEnabled(): boolean {
  return import.meta.env.VITE_INBOX_BULK_ACTIONS === 'true';
}

/**
 * Inbox top-actions queue panel (GET /api/inbox/actions).
 *
 * The server gates that endpoint with the shop pilot flag `action_queue`
 * (default off) and answers 409 FEATURE_DISABLED when off, which the browser
 * logs as a failed resource on every inbox load. No merchant-facing capability
 * exposes that flag yet, so the client must opt in explicitly; unset stays off
 * and the request is not made at all. Enable together with the server flag.
 */
export function isInboxActionsEnabled(): boolean {
  return import.meta.env.VITE_INBOX_ACTIONS_ENABLED === 'true';
}

const productionDefaults = {
  apiBaseUrl: 'https://api.easymod.tech',
  appUrl: 'https://app.easymod.tech',
  marketingUrl: 'https://easymod.tech',
};
const developmentDefaults = {
  apiBaseUrl: '/api',
  appUrl: 'http://localhost:5173',
  marketingUrl: 'http://localhost:5173',
};
const defaults = import.meta.env.PROD ? productionDefaults : developmentDefaults;

function normalizeOrigin(value: string): string {
  const url = new URL(value);
  return url.origin;
}

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_URL || defaults.apiBaseUrl;
const appUrl = normalizeOrigin(import.meta.env.VITE_APP_URL || defaults.appUrl);
const marketingUrl = normalizeOrigin(import.meta.env.VITE_MARKETING_URL || defaults.marketingUrl);
const modeEnvironment = import.meta.env.MODE === 'test' ? 'development' : import.meta.env.MODE;
const environment = import.meta.env.VITE_ENV || modeEnvironment || 'development';

function isEnvironment(value: string): value is Environment {
  return (validEnvironments as readonly string[]).includes(value);
}

if (!isEnvironment(environment)) {
  throw new Error(`Invalid VITE_ENV: ${environment}. Must be one of: ${validEnvironments.join(', ')}`);
}

const config: Config = { apiBaseUrl, appUrl, marketingUrl, environment, bkashEnabled: isBkashEnabled() };

export function buildAppUrl(path = '/'): string {
  return new URL(path, `${config.appUrl}/`).toString();
}

export function buildAppUrlWithLocale(path = '/', locale: string): string {
  const url = new URL(path, `${config.appUrl}/`);
  if (locale === 'en' || locale === 'bn') url.searchParams.set('lang', locale);
  return url.toString();
}

export function buildMarketingUrl(path = '/'): string {
  return new URL(path, `${config.marketingUrl}/`).toString();
}

export function buildMarketingUrlWithLocale(path = '/', locale: string): string {
  const url = new URL(path, `${config.marketingUrl}/`);
  if (locale === 'en' || locale === 'bn') url.searchParams.set('lang', locale);
  return url.toString();
}

function withLeadingSlash(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

/**
 * Translate the internal Express mount (`/api/...`) into the public URL shape.
 * Production's API hostname already provides the namespace, while local
 * development still uses Vite's `/api` proxy.
 */
export function toApiRequestPath(path = '/'): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = withLeadingSlash(path);
  if (config.apiBaseUrl === '/api') {
    return /^\/api(?:\/|$)/.test(normalized)
      ? normalized
      : `/api${normalized === '/' ? '' : normalized}`;
  }

  return normalized.replace(/^\/api(?=\/|$)/, '') || '/';
}

export function buildApiUrl(path = '/'): string {
  const base = config.apiBaseUrl === '/api' ? window.location.origin : config.apiBaseUrl;
  return new URL(toApiRequestPath(path), `${base.replace(/\/$/, '')}/`).toString();
}

export function hasSeparateProductOrigins(): boolean {
  return new URL(config.marketingUrl).origin !== new URL(config.appUrl).origin;
}

export function isMarketingSurface(location: Pick<Location, 'hostname'> = window.location): boolean {
  const marketingHost = new URL(config.marketingUrl).hostname;
  const appHost = new URL(config.appUrl).hostname;
  return marketingHost !== appHost && location.hostname === marketingHost;
}

export default config;
