const authService = require('./auth.service');
const { AppError } = require('../../utils/AppError');
const { setAuthCookies, clearAuthCookies } = require('../../utils/auth-cookies');

/**
 * M01 AUTH-17: authentication events become durable, redacted audit evidence.
 * Metadata carries only ip/user-agent/timestamp and an ERROR CODE — never
 * credentials, emails beyond the existing user reference, or raw errors.
 * Observability failures never alter the auth outcome.
 */
const auditAuthEvent = async (req, { action, userId = null, shopId = null, code = null }) => {
    try {
        const auditService = require('../audit/audit.service');
        await auditService.logOperation({
            userId,
            shopId: shopId ?? null,
            action,
            resourceType: 'USER',
            resourceId: userId ?? 'unknown',
            metadata: {
                code,
                ip_address: req.ip,
                user_agent: req.get('User-Agent'),
                timestamp: new Date().toISOString(),
            },
        });
    } catch (_) { /* audit is best-effort */ }
};

// ── Controllers ────────────────────────────────────────────────────────

/**
 * Signup controller
 */
const signup = async (req, res, next) => {
    try {
        const result = await authService.createUserWithShop(req.body, req);

        // Prevent session fixation: regenerate session ID after successful authentication
        if (req.session && typeof req.session.regenerate === 'function') {
            await new Promise((resolve, reject) =>
                req.session.regenerate((err) => (err ? reject(err) : resolve()))
            );
        }

        // Set httpOnly cookies
        setAuthCookies(res, result.accessToken, result.refreshToken, req);

        const { accessToken, refreshToken, ...safeResult } = result;

        await auditAuthEvent(req, {
            action: 'SIGNUP_COMPLETED',
            userId: result.user?.id ?? null,
            shopId: result.currentShop?.id ?? null,
        });

        res.set('Cache-Control', 'no-store');
        res.status(201).json({
            success: true,
            message: 'User registered successfully',
            data: safeResult
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Signin controller
 */
const signin = async (req, res, next) => {
    try {
        const { email, password } = req.body;
        const result = await authService.authenticateUser(email, password, req);

        // Prevent session fixation: regenerate session ID after successful authentication
        if (req.session && typeof req.session.regenerate === 'function') {
            await new Promise((resolve, reject) =>
                req.session.regenerate((err) => (err ? reject(err) : resolve()))
            );
        }

        // Set httpOnly cookies — tokens must NOT be returned in the response body
        setAuthCookies(res, result.accessToken, result.refreshToken, req);

        const { accessToken, refreshToken, ...safeResult } = result;

        if (result.user?.id) {
            await auditAuthEvent(req, {
                action: 'SIGNIN_SUCCESS',
                userId: result.user.id,
                shopId: result.currentShop?.id ?? null,
            });
        } else if (result.requires2fa) {
            await auditAuthEvent(req, { action: 'SIGNIN_MFA_CHALLENGE_ISSUED' });
        }

        res.set('Cache-Control', 'no-store');
        res.status(200).json({
            success: true,
            message: 'Login successful',
            data: safeResult
        });
    } catch (error) {
        // M01 AUTH-17: failures are observable by CODE only. The generic 401
        // already avoids user-existence leakage; the audit stays PII-free.
        await auditAuthEvent(req, {
            action: 'SIGNIN_FAILED',
            code: (error?.code && error.code !== 'INTERNAL_ERROR')
                ? error.code
                : `HTTP_${error?.status || 500}`,
        });
        next(error);
    }
};

/**
 * Refresh token controller
 */
const refresh = async (req, res, next) => {
    try {
        // Accept refresh token from httpOnly cookie only (body rejected — prevents CSRF abuse)
        const refreshToken = req.cookies?.refresh_token;
        if (!refreshToken) {
            throw new AppError('Refresh token is required', 400);
        }

        const result = await authService.validateRefreshToken(refreshToken);

        // Rotate both cookies so the old refresh token cannot be replayed.
        setAuthCookies(res, result.accessToken, result.refreshToken, req);

        // Log successful token refresh — non-fatal, never block the response
        try {
            const auditService = require('../audit/audit.service');
            await auditService.logOperation({
                userId: result.userId,
                shopId: result.shopId,
                action: 'TOKEN_REFRESH',
                resourceType: 'USER',
                resourceId: result.userId,
                metadata: {
                    ip_address: req.ip,
                    user_agent: req.get('User-Agent'),
                    timestamp: new Date().toISOString()
                }
            });
        } catch (auditError) {
            console.error('Failed to log token refresh audit:', auditError);
        }

        res.set('Cache-Control', 'no-store');
        res.status(200).json({
            success: true,
            message: 'Access token refreshed successfully',
            data: { refreshed: true }
        });
    } catch (error) {
        // Log failed refresh attempts for security monitoring
        const auditService = require('../audit/audit.service');
        try {
            // M01 AUTH-03: a CAS conflict is benign concurrency, not an
            // attack — record it distinctly so TOKEN_REFRESH_FAILED keeps its
            // signal value and the 409 never reads as a revocation event.
            const action = error?.code === 'AUTH_REFRESH_CONFLICT'
                ? 'TOKEN_REFRESH_CONFLICT'
                : 'TOKEN_REFRESH_FAILED';
            await auditService.logOperation({
                userId: null,
                shopId: null,
                action,
                resourceType: 'USER',
                resourceId: 'unknown',
                metadata: {
                    ip_address: req.ip,
                    user_agent: req.get('User-Agent'),
                    error: error.message,
                    timestamp: new Date().toISOString()
                }
            });
            if (error?.code === 'AUTH_REFRESH_REPLAY_DETECTED') {
                // The service already revoked every credential for the user;
                // this is the operator-facing trail + alert (no token material).
                await auditService.logOperation({
                    userId: error.userId ?? null,
                    shopId: null,
                    action: 'WEB_REFRESH_TOKEN_REUSE_DETECTED',
                    resourceType: error.sessionScoped ? 'USER_SESSION' : 'USER',
                    // Session-scoped replays name the SESSION; a legacy-slot
                    // replay (account-wide invalidation) names the user.
                    resourceId: error.sessionScoped ? (error.sid ?? 'unknown') : (error.userId ?? 'unknown'),
                    metadata: {
                        session_scoped: error.sessionScoped === true,
                        ip_address: req.ip,
                        user_agent: req.get('User-Agent'),
                        timestamp: new Date().toISOString()
                    }
                });
                const { opsAlert } = require('../../utils/ops-alert');
                await opsAlert('Web refresh-token replay revoked a session', {
                    detail: error.sessionScoped
                        ? 'Rotation-replay detected on /api/auth/refresh; only the affected web session was revoked — other sessions and the account epoch are intact.'
                        : 'Rotation-replay detected on the legacy web refresh path; all credentials for the user were invalidated.',
                    context: { ip: req.ip, sid: error.sid ?? null },
                });
            }
        } catch (auditError) {
            // Don't let audit logging failures break the main flow
            console.error('Failed to log token refresh audit:', auditError);
        }

        next(error);
    }
};

/**
 * Get current auth context
 */
const me = async (req, res, next) => {
    try {
        const result = await authService.getAuthContext(req.user.userId, req.user.shopId);

        res.set('Cache-Control', 'no-store');
        res.status(200).json({
            success: true,
            data: result
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Logout controller — blacklists the current access token and clears cookies
 */
const logout = async (req, res, next) => {
    try {
        // req.user is set by authenticate middleware
        const token = req.headers.authorization?.substring(7) || req.cookies?.access_token;
        if (token && req.user) {
            await authService.logoutUser(token, req.user);
        }

        clearAuthCookies(res, req);

        res.status(200).json({
            success: true,
            message: 'Logged out successfully'
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Forgot password controller
 */
const forgotPassword = async (req, res, next) => {
    try {
        const { email } = req.body;
        const outcome = await authService.requestPasswordReset(email);

        // Only real accounts produce an audit trail (no existence leak in the
        // response; the trail itself stores no email, only the ip).
        if (outcome && outcome.userFound) {
            await auditAuthEvent(req, {
                action: 'PASSWORD_RESET_REQUESTED',
                userId: outcome.userId ?? null,
            });
        }

        res.status(200).json({
            success: true,
            message: 'If an account exists for this email, a reset link has been sent.'
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Reset password controller
 */
const resetPassword = async (req, res, next) => {
    try {
        const { token, password } = req.body;
        const outcome = await authService.resetPassword(token, password);

        await auditAuthEvent(req, {
            action: 'PASSWORD_RESET_COMPLETED',
            userId: outcome?.userId ?? null,
        });

        res.status(200).json({
            success: true,
            message: 'Password reset successfully.'
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Complete the forced password change for a temporary invite/reset session.
 */
const changeTemporaryPassword = async (req, res, next) => {
    try {
        const { currentPassword, newPassword } = req.body;
        await authService.changeTemporaryPassword(req.user.userId, currentPassword, newPassword);
        clearAuthCookies(res, req);

        res.status(200).json({
            success: true,
            message: 'Password changed successfully. Please sign in again.',
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    signup,
    signin,
    refresh,
    me,
    logout,
    forgotPassword,
    resetPassword,
    changeTemporaryPassword,
};
