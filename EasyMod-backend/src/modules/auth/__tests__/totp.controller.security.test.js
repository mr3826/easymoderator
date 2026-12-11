'use strict';

const mockUser = {
  id: 'user-1',
  email: 'merchant@example.com',
  token_version: 4,
  last_logged_shop_id: 'stale-shop',
  shops: [{ id: 'active-shop', UserShop: { role: 'owner', is_active: true } }],
  update: jest.fn().mockResolvedValue(),
};

jest.mock('../totp.service', () => ({
  consumeTempTokenDetails: jest.fn(),
  verifyTotpToken: jest.fn(),
  disableTotp: jest.fn(),
}));
jest.mock('../auth.service', () => ({
  getTemporaryPasswordAuthData: jest.fn(() => null),
  hasActiveGrowthOsRole: jest.fn(),
  getActiveGrowthOsRole: jest.fn(),
  isInitialGrowthBootstrapUser: jest.fn(() => false),
  // ADR-0016: 2FA completion now issues through the shared web credential path.
  issueWebTokenPair: jest.fn(async (user, shopId, options = {}) => ({
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    sid: options.req ? 'sid-web-1' : null,
  })),
}));
jest.mock('../../entities', () => ({
  User: { findByPk: jest.fn() },
  Shop: {},
  UserShop: { findOne: jest.fn() },
}));
jest.mock('../../../utils/jwt.util', () => ({
  generateAccessToken: jest.fn(() => 'access-token'),
  generateRefreshToken: jest.fn(() => 'refresh-token'),
}));
jest.mock('../../../utils/auth-cookies', () => ({ setAuthCookies: jest.fn() }));

const totpService = require('../totp.service');
const authService = require('../auth.service');
const { User, UserShop } = require('../../entities');
const { generateAccessToken } = require('../../../utils/jwt.util');
const controller = require('../totp.controller');

describe('TOTP shop-context security', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    totpService.consumeTempTokenDetails.mockResolvedValue({ userId: mockUser.id, tokenVersion: mockUser.token_version });
    totpService.verifyTotpToken.mockResolvedValue(true);
    authService.getActiveGrowthOsRole.mockResolvedValue(null);
    User.findByPk.mockResolvedValue(mockUser);
    UserShop.findOne.mockResolvedValue({
      user_id: mockUser.id,
      shop_id: 'active-shop',
      is_active: true,
      shop: { id: 'active-shop', is_active: true },
    });
  });

  it('resolves an active shop instead of trusting a stale merchant shop id', async () => {
    const req = { body: { tempToken: 'temp-token', token: '123456' }, get: jest.fn() };
    const res = {
      set: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await controller.verify(req, res, next);

    expect(authService.issueWebTokenPair).toHaveBeenCalledWith(
      mockUser,
      'active-shop',
      expect.objectContaining({ mfaVerified: true }),
    );
    expect(mockUser.update).toHaveBeenCalledWith({ last_logged_shop_id: 'active-shop' });
    expect(next).not.toHaveBeenCalled();
  });

  it('M01 AUTH-10: refuses a disable request that omits the password', async () => {
    const req = { user: { userId: mockUser.id }, body: { token: '123456' }, get: jest.fn() };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await controller.disable(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 400 }));
    expect(totpService.disableTotp).not.toHaveBeenCalled();
  });

  it('M01 AUTH-10: forwards the password for re-auth to the service', async () => {
    totpService.disableTotp.mockResolvedValue({ disabled: true });
    const req = { user: { userId: mockUser.id }, body: { token: '123456', password: 'hunter2!' }, get: jest.fn() };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await controller.disable(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(totpService.disableTotp).toHaveBeenCalledWith(mockUser.id, '123456', 'hunter2!');
  });

  it('M01 AUTH-10: refuses TOTP completion for an account suspended mid-challenge', async () => {
    User.findByPk.mockResolvedValue({ ...mockUser, is_active: false });
    const req = { body: { tempToken: 'temp-token', token: '123456' }, get: jest.fn() };
    const res = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await controller.verify(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 401, code: 'ACCOUNT_SUSPENDED' }));
  });

  it('keeps a Growth OS user out of merchant sessions even with an old membership', async () => {
    authService.getActiveGrowthOsRole.mockResolvedValue({ id: 'growth-role' });
    const req = { body: { tempToken: 'temp-token', token: '123456' }, get: jest.fn() };
    const res = {
      set: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await controller.verify(req, res, next);

    expect(authService.issueWebTokenPair).toHaveBeenCalledWith(
      mockUser,
      null,
      expect.objectContaining({ mfaVerified: true }),
    );
    expect(mockUser.update).toHaveBeenCalledWith({ last_logged_shop_id: null });
    expect(next).not.toHaveBeenCalled();
  });
});
