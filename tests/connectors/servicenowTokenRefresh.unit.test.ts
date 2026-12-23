const nock = require('nock');
const moment = require('moment');

const TOKEN_HOST = 'https://powertest1.service-now.com';
const TOKEN_PATH = '/oauth_token.do';

describe('ServiceNow checkAndRefreshAccessToken', () => {
  let servicenow;
  let UserModel;
  let managedOAuthCore;
  let resolveSpy;

  beforeEach(async () => {
    jest.resetModules();
    jest.doMock('../../src/connectors/servicenow-models/sequelize', () => ({ sequelize: null }));
    ({ UserModel } = require('@app-connect/core/models/userModel'));
    managedOAuthCore = require('@app-connect/core/handlers/managedOAuth');
    resolveSpy = jest.spyOn(managedOAuthCore, 'resolveManagedOAuthInfo').mockResolvedValue({
      source: 'account',
      oauthInfo: {
        clientId: 'own-client',
        clientSecret: 'own-secret',
        accessTokenUri: `${TOKEN_HOST}${TOKEN_PATH}`,
        authorizationUri: `${TOKEN_HOST}/oauth_auth.do`
      }
    });
    servicenow = require('../../src/connectors/servicenow');
    await UserModel.destroy({ where: { id: 'snow-user-1' } });
    // A cold load of the whole connector (aws-sdk, sequelize) can exceed the default timeout.
  }, 120000);

  afterEach(async () => {
    nock.cleanAll();
    resolveSpy.mockRestore();
    jest.dontMock('../../src/connectors/servicenow-models/sequelize');
    await UserModel.destroy({ where: { id: 'snow-user-1' } });
  });

  async function createExpiredUser() {
    return UserModel.create({
      id: 'snow-user-1',
      hostname: 'powertest1.service-now.com',
      platform: 'gate6.servicenowtest',
      rcAccountId: 'rc-acc-1',
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      tokenExpiry: moment().subtract(1, 'minute').toDate()
    });
  }

  // The OAuth app core builds from a hostname-only lookup; must not be used for refresh.
  const wrongApp = {
    createToken: jest.fn(() => ({ refresh: jest.fn().mockRejectedValue(new Error('wrong app used')) }))
  };

  test('returns user unchanged when the token is still valid', async () => {
    const user = await createExpiredUser();
    user.tokenExpiry = moment().add(20, 'minutes').toDate();
    const result = await servicenow.checkAndRefreshAccessToken(wrongApp, user);
    expect(result).toBe(user);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  test('refreshes with the user\'s own platform credentials and shares one refresh across concurrent requests', async () => {
    const user = await createExpiredUser();
    const tokenScope = nock(TOKEN_HOST)
      .post(TOKEN_PATH, body => body.refresh_token === 'old-refresh' && body.grant_type === 'refresh_token')
      .basicAuth({ user: 'own-client', pass: 'own-secret' })
      .once()
      .reply(200, { access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 1800 });

    const otherCopy = await UserModel.findByPk('snow-user-1');
    const [first, second] = await Promise.all([
      servicenow.checkAndRefreshAccessToken(wrongApp, user),
      servicenow.checkAndRefreshAccessToken(wrongApp, otherCopy)
    ]);

    expect(tokenScope.isDone()).toBe(true);
    expect(resolveSpy).toHaveBeenCalledWith({ rcAccountId: 'rc-acc-1', platform: 'gate6.servicenowtest' });
    expect(first.accessToken).toBe('new-access');
    expect(second.accessToken).toBe('new-access');
    const stored = await UserModel.findByPk('snow-user-1');
    expect(stored.refreshToken).toBe('new-refresh');
  });

  test('keeps the session when another instance already refreshed the token', async () => {
    const user = await createExpiredUser();
    // A concurrent server instance has already stored a fresh token, so our refresh is rejected.
    await UserModel.update(
      { accessToken: 'peer-access', tokenExpiry: moment().add(30, 'minutes').toDate() },
      { where: { id: 'snow-user-1' } }
    );
    nock(TOKEN_HOST)
      .post(TOKEN_PATH)
      .reply(401, { error: 'invalid_grant', error_description: 'refresh token already used' });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await servicenow.checkAndRefreshAccessToken(wrongApp, user);
    expect(result).not.toBeNull();
    expect(result.accessToken).toBe('peer-access');
    errorSpy.mockRestore();
  });

  test('returns null when the refresh is genuinely rejected', async () => {
    const user = await createExpiredUser();
    nock(TOKEN_HOST)
      .post(TOKEN_PATH)
      .reply(401, { error: 'invalid_grant' });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await servicenow.checkAndRefreshAccessToken(wrongApp, user);

    expect(result).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith('[ServiceNow][refreshToken] failed', expect.objectContaining({ userId: 'snow-user-1', platform: 'gate6.servicenowtest' }));
    errorSpy.mockRestore();
  });
});
