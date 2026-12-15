const bcrypt = require('bcryptjs');
const { AppError } = require('./AppError');

const SALT_ROUNDS = 12; // P2-8: increased from 10 for stronger hashing
// M01 AUTH-13: bcrypt silently truncates input at 72 UTF-8 bytes (runtime-
// probed against the installed bcryptjs 3.0.3: two distinct 90-byte Bangla
// passwords sharing the first 72 bytes verify against the same hash). New
// credentials must not be able to collapse into unintended equivalents.
const MAX_PASSWORD_BYTES = 72;

/**
 * Hash password using bcrypt
 * @param {String} password - Plain text password (max 72 UTF-8 bytes)
 * @returns {Promise<String>} Hashed password
 */
const hashPassword = async (password) => {
    if (Buffer.byteLength(String(password), 'utf8') > MAX_PASSWORD_BYTES) {
        throw new AppError(
            'Password is too long (max 72 bytes — about 24 Bangla characters). Shorten it slightly.',
            400,
            'AUTH_PASSWORD_TOO_LONG',
        );
    }
    return await bcrypt.hash(password, SALT_ROUNDS);
};

/**
 * Compare plain password with hashed password
 * @param {String} password - Plain text password
 * @param {String} hashedPassword - Hashed password from database
 * @returns {Promise<Boolean>} True if passwords match
 */
const comparePassword = async (password, hashedPassword) => {
    return await bcrypt.compare(password, hashedPassword);
};

module.exports = {
    hashPassword,
    comparePassword
};
