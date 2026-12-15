/**
 * M01 AUTH-19: the generic webhook secret resolver must never accept a
 * client-supplied `x-webhook-secret` header as the HMAC secret. The module
 * has no production mounters today (git grep, 6b4561ce), so this pins the
 * landmine removal: secret resolution is env-only (or MetaChannel-backed).
 */
const { getWebhookSecret } = require('../webhook-signature.middleware');

describe('getWebhookSecret (AUTH-19)', () => {
  const ENV_KEY = 'INCOMING_WEBHOOK_SECRET';
  const original = process.env[ENV_KEY];

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  it('resolves the env secret and ignores a client-supplied x-webhook-secret header', async () => {
    process.env[ENV_KEY] = 'server-side-secret';
    const req = { headers: { 'x-webhook-secret': 'attacker-supplied-secret' } };
    await expect(getWebhookSecret(req, 'incoming')).resolves.toBe('server-side-secret');
  });

  it('returns null when no env secret is configured, even with a client header', async () => {
    delete process.env[ENV_KEY];
    const req = { headers: { 'x-webhook-secret': 'attacker-supplied-secret' } };
    await expect(getWebhookSecret(req, 'incoming')).resolves.toBeNull();
  });

  it('returns null for an unknown webhook type with no env secret and no header', async () => {
    const req = { headers: {} };
    await expect(getWebhookSecret(req, 'unknown-channel')).resolves.toBeNull();
  });
});
