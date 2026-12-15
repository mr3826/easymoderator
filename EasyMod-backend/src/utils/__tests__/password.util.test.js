'use strict';

/**
 * M01 AUTH-13: bcrypt (bcryptjs 3.0.3) silently truncates input at 72 UTF-8
 * bytes — verified by runtime probe (two different Bangla passwords sharing
 * the first 72 bytes compare TRUE against the same hash). New credentials must
 * be refused beyond the budget so distinct passwords can never collapse into
 * one equivalent secret; LEGACY comparison must keep working unchanged.
 */

const { hashPassword, comparePassword } = require('../password.util');

describe('password byte-budget guard (M01 AUTH-13)', () => {
    it('rejects new passwords longer than 72 UTF-8 bytes', async () => {
        await expect(hashPassword('A'.repeat(73)))
            .rejects.toMatchObject({ status: 400, code: 'AUTH_PASSWORD_TOO_LONG' });
    });

    it('rejects multibyte passwords over the budget (Bangla: 25 chars = 75 bytes)', async () => {
        await expect(hashPassword('আ'.repeat(25)))
            .rejects.toMatchObject({ status: 400, code: 'AUTH_PASSWORD_TOO_LONG' });
    });

    it('accepts exactly 72 bytes (23 Bangla chars = 69 bytes + 3 ASCII)', async () => {
        const hash = await hashPassword('আ'.repeat(23) + 'A1!');
        expect(typeof hash).toBe('string');
    });

    it('comparison of legacy over-budget candidates is UNCHANGED (no throw, library truncation applies)', async () => {
        // Simulates a credential stored before this cap existed.
        const legacy = await require('bcryptjs').hash('আ'.repeat(30), 4);
        await expect(comparePassword('আ'.repeat(30), legacy)).resolves.toBe(true);
        await expect(comparePassword('আ'.repeat(30) + 'x', legacy)).resolves.toBe(true); // pre-existing truncation semantics preserved
    });
});
