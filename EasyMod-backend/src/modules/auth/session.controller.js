const sessionService = require('./session.service');
const { AppError } = require('../../utils/AppError');
const { authenticate } = require('../../middleware/auth.middleware');
const auditService = require('../audit/audit.service');
const { setAuthCookies, clearAuthCookies } = require('../../utils/auth-cookies');
const { invalidateUserSessions, issueWebTokenPair } = require('./auth.service');
const config = require('../../config/config');
const { User } = require('../entities');

/**
 * Get all active sessions for the current user.
 * M01 AUTH-02: `isCurrent` now uses the authenticated request's own `sid`
 * claim (the previous session_token cookie/header was never written by any
 * code path, so isCurrent was permanently false). Web sessions are a single
 * shared refresh slot (no per-browser row exists yet), and the response says
 * so honestly instead of pretending browsers are individually listable.
 */
const getSessions = async (req, res, next) => {
    try {
        const sessions = await sessionService.getUserSessions(req.user.userId);

        const sessionsWithCurrent = sessions.map(session => ({
            ...session,
            isCurrent: Boolean(req.user.sid) && String(session.id) === String(req.user.sid)
        }));

        res.status(200).json({
            success: true,
            data: {
                sessions: sessionsWithCurrent,
                maxSessions: req.user.sid ? sessionService.MAX_WEB_SESSIONS : sessionService.MAX_CONCURRENT_SESSIONS,
                maxSessionsByChannel: {
                    native: sessionService.MAX_CONCURRENT_SESSIONS,
                    web: sessionService.MAX_WEB_SESSIONS,
                },
                activeCount: sessions.length,
                webSessionModel: config.webSessionsEnabled ? 'per_session' : 'single_slot'
            }
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Revoke a specific session
 */
const revokeSession = async (req, res, next) => {
    try {
        const { sessionId } = req.params;
        
        await sessionService.revokeSession(req.user.userId, sessionId);

        res.status(200).json({
            success: true,
            message: 'Session revoked successfully'
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Revoke all other sessions (keep the caller) — M01 AUTH-02 honest semantics.
 * Native device rows except the caller's current sid, then the shared
 * invalidateUserSessions kill for everything else (every web browser's
 * access + refresh, all other native credentials), then a fresh web pair for
 * the caller so this tab survives. Strict Redis read-back inside the
 * invalidation means a cache failure returns 503 with NO partial success
 * claim.
 */
const revokeOtherSessions = async (req, res, next) => {
    try {
        // A7 WS-05: a session caller's identity IS its token sid — the body
        // override is ignored so a client cannot shield (or self-evict) rows.
        const currentSessionId = req.user.sid || req.body.currentSessionId || null;

        if (req.user.sid) {
            // ADR-0016: caller has a web session row — deactivate every OTHER
            // session (native devices included) and clear the legacy slot for
            // pre-cutover sid-less credentials. No epoch bump, no reissue:
            // the caller's own lineage is untouched and stays signed in.
            const revokedCount = await sessionService.revokeOtherSessions(req.user.userId, currentSessionId);
            const slotCleared = await User.update({ refresh_token: null }, { where: { id: req.user.userId } });
            try { await auditService.logOperation({
                userId: req.user.userId,
                shopId: req.user.shopId,
                action: 'BULK_SESSION_REVOKE',
                resourceType: 'USER',
                resourceId: req.user.userId,
                metadata: {
                    revoked_count: revokedCount,
                    current_session_id: currentSessionId,
                    legacy_slot_cleared: slotCleared[0] >= 0,
                    session_scoped_caller: true,
                    ip_address: req.ip,
                    user_agent: req.get('User-Agent'),
                    timestamp: new Date().toISOString()
                }
            }); } catch (_) { console.error('Failed to log bulk session revoke audit'); }
            return res.status(200).json({
                success: true,
                message: 'Revoked all other sessions. Other browsers and devices on this account were logged out.',
                data: { revokedCount }
            });
        }

        // Legacy caller (sid-less): historical semantics — epoch kill + a
        // fresh pair so ONLY this browser survives.
        const revokedCount = await sessionService.revokeOtherSessions(req.user.userId, currentSessionId);

        let callerPair = null;
        // Invalidate FIRST, then read the user row: the reissued pair must
        // carry the new token_version or it would die on the next request.
        await invalidateUserSessions(req.user.userId);
        const user = await User.findByPk(req.user.userId);
        if (user) {
            callerPair = await issueWebTokenPair(user, req.user.shopId ?? null, {
                mfaVerified: req.user.mfaVerified === true,
                bootstrapOperator: req.user.bootstrapOperator === true,
                req,
            });
            setAuthCookies(res, callerPair.accessToken, callerPair.refreshToken, req);
        }

        // A6 AUTH-32: revocation has ALREADY succeeded at this point — an
        // audit write failure must never turn a completed revoke into a 500.
        try { await auditService.logOperation({
            userId: req.user.userId,
            shopId: req.user.shopId,
            action: 'BULK_SESSION_REVOKE',
            resourceType: 'USER',
            resourceId: req.user.userId,
            metadata: {
                revoked_count: revokedCount,
                current_session_id: currentSessionId,
                web_credentials_revoked_and_reissued: Boolean(callerPair),
                ip_address: req.ip,
                user_agent: req.get('User-Agent'),
                timestamp: new Date().toISOString()
            }
        }); } catch (_) { console.error('Failed to log bulk session revoke audit'); }

        res.status(200).json({
            success: true,
            message: `Revoked ${revokedCount} other session(s). Other browsers and devices on this account were logged out.`,
            data: { revokedCount }
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Revoke all sessions for the user (force logout everywhere) —
 * M01 AUTH-02 honest semantics: this now really ends EVERY credential.
 * Native rows are marked inactive for the device ledger, and the shared
 * strict invalidation bumps the token epoch + clears the web refresh slot,
 * so all web and native access tokens stop working on the next request
 * (not at expiry). A cache-confirmation failure returns 503 — the caller
 * never sees success unless revocation actually took effect.
 */
const revokeAllSessions = async (req, res, next) => {
    try {
        const sessions = await sessionService.getUserSessions(req.user.userId);

        // Revoke all native device rows
        for (const session of sessions) {
            try {
                await sessionService.revokeSession(req.user.userId, session.id);
            } catch (error) {
                // Continue with other sessions even if one fails
                console.error('Failed to revoke session:', session.id, error);
            }
        }

        // Kill every remaining credential (web browsers + native) atomically,
        // fail-closed, then clear THIS browser's cookies too.
        await invalidateUserSessions(req.user.userId);
        clearAuthCookies(res, req);

        // A6 AUTH-32: same rule — the force-logout already completed.
        try { await auditService.logOperation({
            userId: req.user.userId,
            shopId: req.user.shopId,
            action: 'FORCE_LOGOUT',
            resourceType: 'USER',
            resourceId: req.user.userId,
            metadata: {
                total_sessions: sessions.length,
                web_revoked: true,
                ip_address: req.ip,
                user_agent: req.get('User-Agent'),
                timestamp: new Date().toISOString()
            }
        }); } catch (_) { console.error('Failed to log force logout audit'); }

        res.status(200).json({
            success: true,
            message: 'All sessions revoked — every device and browser is signed out.',
            data: { revokedCount: sessions.length, web_revoked: true }
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    getSessions,
    revokeSession,
    revokeOtherSessions,
    revokeAllSessions
};
