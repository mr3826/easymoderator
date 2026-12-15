const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config/config');

/**
 * M01 AUTH-03/AUTH-02 hygiene: both token kinds now carry a random `jti`, so
 * two issuances inside the same second are never byte-identical. Without it
 * the web "rotation" could re-mint the exact same refresh JWT (same claims,
 * same iat), which broke rotation-uniqueness and made access-token blacklist
 * entries over-apply to identical tokens held by other browsers.
 */

/**
 * Generate access token
 * @param {Object} payload - { userId, email, ... }
 * @returns {String} JWT access token
 */
const generateAccessToken = (payload) => {
    return jwt.sign({ ...payload, jti: crypto.randomBytes(12).toString('hex') }, config.jwtAccessSecret, {
        expiresIn: config.jwtAccessExpiresIn
    });
};

/**
 * Generate refresh token (valid 30 days by default; production configures 7d)
 * @param {Object} payload - { userId }
 * @returns {String} JWT refresh token
 */
const generateRefreshToken = (payload) => {
    return jwt.sign({ ...payload, jti: crypto.randomBytes(12).toString('hex') }, config.jwtRefreshSecret, {
        expiresIn: config.jwtRefreshExpiresIn
    });
};

/**
 * Verify access token
 * @param {String} token - JWT access token
 * @returns {Object} Decoded payload
 */
const verifyAccessToken = (token) => {
    try {
        return jwt.verify(token, config.jwtAccessSecret, { algorithms: ['HS256'] });
    } catch (error) {
        throw new Error('Invalid or expired access token');
    }
};

/**
 * Verify refresh token
 * @param {String} token - JWT refresh token
 * @returns {Object} Decoded payload
 */
const verifyRefreshToken = (token) => {
    try {
        return jwt.verify(token, config.jwtRefreshSecret, { algorithms: ['HS256'] });
    } catch (error) {
        throw new Error('Invalid or expired refresh token');
    }
};

module.exports = {
    generateAccessToken,
    generateRefreshToken,
    verifyAccessToken,
    verifyRefreshToken
};
