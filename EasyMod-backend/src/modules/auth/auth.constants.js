'use strict';

/**
 * M01 AUTH-16: the terms version stamped into every signup consent record.
 * This is a DOCUMENT REFERENCE, not legal policy: the founder must designate
 * the canonical terms document (decision D-AUTH-16 in the pilot readiness
 * register). Engineering records WHICH version was accepted and WHEN; the
 * retention period is likewise a founder/legal decision, not implied here.
 */
const TERMS_VERSION = '2026-12-11';

// ADR-0016 bounded migration: when WEB_SESSIONS_ENABLED is on, sid-less web
// refresh tokens are accepted ONLY if issued before this moment (flag-ON
// issuance always carries sid, so this exactly covers pre-flip browser
// cookies). Refresh JWT/cookie life is 7 days, so no acceptable legacy token
// can exist after 2027-01-08; the ledgered follow-up PR removes the fallback
// branch then. Move this date only together with an actual flip-window change.
const WEB_SESSIONS_LEGACY_CUTOVER_MS = Date.parse('2027-01-01T00:00:00Z');

module.exports = { TERMS_VERSION, WEB_SESSIONS_LEGACY_CUTOVER_MS };
