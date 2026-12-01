// ServiceNow contact matching for numbers saved in different formats.
// RingCentral always looks a contact up by the E.164 number (e.g. +441664822797), but customers save
// numbers in ServiceNow in their own way: "+44 1664 822 797", "01664 822797", "+44 (0)1664 822797"...
// A fake ServiceNow evaluates the encoded queries the connector sends (LIKE / ENDSWITH / ISNOTEMPTY on
// phone and mobile_phone), decoding them the way a real server does (a raw "+" becomes a space).

const CONTACTS = [
  { sys_id: 'paul', name: 'Paul Frost', phone: '+44 1664 822 797', mobile_phone: '+44 7825 637841' },
  { sys_id: 'national', name: 'Nora National', phone: '01664 812345', mobile_phone: '' },
  { sys_id: 'zero', name: 'Zed Bracket', phone: '+44 (0)1664 813456', mobile_phone: '' },
  { sys_id: 'e164', name: 'Eve Plain', phone: '+441664814789', mobile_phone: '' },
  { sys_id: 'us', name: 'Sam States', phone: '(623) 201-1860', mobile_phone: '' },
  // same last digits as Paul's business number, different number: must never be matched for Paul
  { sys_id: 'decoy', name: 'Decoy Person', phone: '+44 1777 333 797', mobile_phone: '+44 7000 822797' }
];

function evaluate(contact, clause) {
  const m = /^(phone|mobile_phone)(LIKE|ENDSWITH|ISNOTEMPTY)(.*)$/.exec(clause);
  if (!m) return false;
  const value = String(contact[m[1]] || '');
  if (m[2] === 'ISNOTEMPTY') return value !== '';
  if (m[2] === 'LIKE') return value.includes(m[3]);
  return value.endsWith(m[3]);
}

function fakeServiceNow(contacts = CONTACTS) {
  const queries: string[] = [];
  const get = jest.fn(async (url) => {
    const parsed = new URL(url);
    if (/sys_choice/.test(parsed.pathname)) return { data: { result: [] } };
    const query = parsed.searchParams.get('sysparm_query') || '';
    queries.push(query);
    const limit = Number(parsed.searchParams.get('sysparm_limit') || 10000);
    const clauses = query.split('^OR');
    const result = contacts.filter(c => clauses.some(clause => evaluate(c, clause))).slice(0, limit);
    return { data: { result } };
  });
  return { get, queries };
}

function loadServiceNow(contacts?) {
  jest.resetModules();
  const fake = fakeServiceNow(contacts);
  const client = {
    get: fake.get, post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn(),
    interceptors: { response: { use: jest.fn() }, request: { use: jest.fn() } }
  };
  jest.doMock('axios', () => ({ create: () => client }));
  jest.doMock('../../src/connectors/servicenow-models/sequelize', () => ({ sequelize: null }));
  jest.doMock('../../src/connectors/shared/license', () => ({
    validateLicenseOrFail: jest.fn().mockResolvedValue(null),
    getLicenseStatus: jest.fn()
  }));
  jest.doMock('../../src/connectors/shared/analytics', () => ({ trackAnalytics: jest.fn().mockResolvedValue(undefined) }));
  jest.doMock('../../src/connectors/servicenow-core/interaction', () => ({
    ...jest.requireActual('../../src/connectors/servicenow-core/interaction'),
    getAllAccounts: jest.fn().mockResolvedValue([])
  }));
  const connector = require('../../src/connectors/servicenow');
  const { UserModel } = require('@app-connect/core/models/userModel');
  jest.spyOn(UserModel, 'findOne').mockResolvedValue({ id: 'u1', hostname: 'kerridgecs.service-now.com' });
  return { connector, queries: fake.queries };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.dontMock('axios');
  jest.dontMock('../../src/connectors/servicenow-models/sequelize');
  jest.dontMock('../../src/connectors/shared/license');
  jest.dontMock('../../src/connectors/shared/analytics');
  jest.dontMock('../../src/connectors/servicenow-core/interaction');
});

const user = (settings = {}) => ({ dataValues: { hostname: 'kerridgecs.service-now.com' }, rcAccountId: 'acc1', userSettings: settings });

async function match(phoneNumber, settings = {}, contacts?, overridingFormat?) {
  const { connector, queries } = loadServiceNow(contacts);
  const res = await connector.findContact({ user: user(settings), authHeader: 'Bearer t', phoneNumber, overridingFormat, isExtension: 'false' });
  const ids = res.matchedContactInfo.filter(c => !c.isNewContact).map(c => c.id);
  return { res, ids, queries };
}

describe('ServiceNow findContact - numbers saved in other formats', () => {
  jest.setTimeout(60000);

  test('a UK number saved with spaces ("+44 1664 822 797") is matched (the Klipboard case)', async () => {
    const { ids } = await match('+441664822797');
    expect(ids).toEqual(['paul']);
  });

  test('the same contact is matched on its mobile number saved as "+44 7825 637841"', async () => {
    const { ids } = await match('+447825637841');
    expect(ids).toEqual(['paul']);
  });

  test('a number saved in national form with the trunk 0 ("01664 812345") is matched', async () => {
    const { ids } = await match('+441664812345');
    expect(ids).toEqual(['national']);
  });

  test('a number saved with "(0)" ("+44 (0)1664 813456") is matched', async () => {
    const { ids } = await match('+441664813456');
    expect(ids).toEqual(['zero']);
  });

  test('a number saved in E.164 is still matched on the first lookup, without the fallbacks', async () => {
    const { ids, queries } = await match('+441664814789');
    expect(ids).toEqual(['e164']);
    expect(queries.some(q => q.includes('ENDSWITH'))).toBe(false);
  });

  test('US formats still match as before ("(623) 201-1860")', async () => {
    const { ids } = await match('+16232011860');
    expect(ids).toEqual(['us']);
  });

  test('a spaced number is matched in a large instance, where the old 1000-contact scan never reaches it', async () => {
    const filler = Array.from({ length: 1500 }, (_, i) => ({
      sys_id: `f${i}`, name: `Filler ${i}`, phone: `+44 1700 000 ${String(i).padStart(4, '0')}`, mobile_phone: ''
    }));
    const paul = CONTACTS.find(c => c.sys_id === 'paul');
    const { ids } = await match('+441664822797', {}, [...filler, paul]);
    expect(ids).toEqual(['paul']);
  });

  test('a short saved value ("860") is never matched by the last-digits search in a large instance', async () => {
    const filler = Array.from({ length: 1500 }, (_, i) => ({
      sys_id: `f${i}`, name: `Filler ${i}`, phone: `+44 1700 000 ${String(i).padStart(4, '0')}`, mobile_phone: ''
    }));
    const short = { sys_id: 'short', name: 'Short Value', phone: '860', mobile_phone: '' };
    const { ids } = await match('+16232011860', {}, [...filler, short]);
    expect(ids).toEqual([]);
  });

  test('an unknown caller searches on the last 4 and 3 digits only, never the last 2', async () => {
    const { ids, queries } = await match('+441999000111');
    expect(ids).toEqual([]);
    const tails = queries.filter(q => q.startsWith('phoneENDSWITH')).map(q => /^phoneENDSWITH(\d+)/.exec(q)[1]);
    expect(tails).toEqual(['0111', '111']);
  });

  test('a different number that only shares the last digits is never matched', async () => {
    const { ids } = await match('+441664822797', {}, CONTACTS.filter(c => c.sys_id === 'decoy'));
    expect(ids).toEqual([]);
  });

  test('the success log counts only real contacts, not the "Create new contact" option', async () => {
    const logSpy = jest.spyOn(console, 'log');
    const countLogged = () => logSpy.mock.calls
      .filter(call => call[0] === '[ServiceNow][findContact] success')
      .map(call => call[1].matchedCount);

    await match('+441999000111');
    expect(countLogged()).toEqual([0]);

    logSpy.mockClear();
    await match('+441664822797');
    expect(countLogged()).toEqual([1]);
  });

  test('the ServiceNow authorization header is never written to the logs', async () => {
    const logSpy = jest.spyOn(console, 'log');
    await match('+441664822797');
    const logged = JSON.stringify(logSpy.mock.calls);
    expect(logged).not.toContain('Bearer t');
    expect(logSpy.mock.calls.some(call => call[0] === 'authHeader')).toBe(false);
  });

  test('no match still returns only the "Create new contact" option', async () => {
    const { res } = await match('+441999000111');
    expect(res.successful).toBe(true);
    expect(res.matchedContactInfo.map(c => c.id)).toEqual(['createNewContact']);
  });

  // QA (RCI-92): two contacts with the same number in different formats.
  test('a plain and a spaced contact with the same number: only the plain one is returned, without the fallbacks', async () => {
    const contacts = [
      { sys_id: 'plain', name: 'Plain Saved', phone: '+16232011860', mobile_phone: '' },
      { sys_id: 'spaced', name: 'Spaced Saved', phone: '+1 623 201 18 60', mobile_phone: '' }
    ];
    const { ids, queries } = await match('+16232011860', {}, contacts);
    expect(ids).toEqual(['plain']);
    expect(queries.some(q => q.includes('ENDSWITH') || q.includes('ISNOTEMPTY'))).toBe(false);
  });

  // RCI-93: one contact is found by the token search, the other only by the last-digits search.
  test('"+44 (0)1664 822797" and "+44 1664 822 797" on two contacts: both are returned', async () => {
    const contacts = [
      { sys_id: 'klipboard', name: 'Klipboard Test', phone: '+44 (0)1664 822797', mobile_phone: '' },
      { sys_id: 'nocase', name: 'QA No Case', phone: '+44 1664 822 797', mobile_phone: '' }
    ];
    const { ids, queries } = await match('+441664822797', {}, contacts);
    expect(ids.sort()).toEqual(['klipboard', 'nocase']);
    expect(queries.some(q => q.includes('ISNOTEMPTY'))).toBe(false);
    // The token search already found Klipboard Test, so only the 3-digit step runs.
    const tails = queries.filter(q => q.startsWith('phoneENDSWITH')).map(q => /^phoneENDSWITH(\d+)/.exec(q)[1]);
    expect(tails).toEqual(['797']);
  });

  test('two contacts with the same number in standard formats are both returned', async () => {
    const contacts = [
      { sys_id: 'plain', name: 'Plain Saved', phone: '+16232011860', mobile_phone: '' },
      { sys_id: 'brackets', name: 'Bracket Saved', phone: '(623) 201-1860', mobile_phone: '' }
    ];
    const { ids } = await match('+16232011860', {}, contacts);
    expect(ids.sort()).toEqual(['brackets', 'plain']);
  });

  // QA could not save these in the ServiceNow UI (it reformats them to "(623) 201-1816"),
  // but they can still arrive through imports or the API.
  test.each(['623-201-1816', '1 623 201 1816'])('a US number stored as "%s" is matched', async (saved) => {
    const { ids } = await match('+16232011816', {}, [{ sys_id: 'us2', name: 'US Two', phone: saved, mobile_phone: '' }]);
    expect(ids).toEqual(['us2']);
  });

  // QA: the last-digits search runs only when the exact-format search finds nobody, and stops at
  // the first step that finds a new contact.
  test('the last-digits search stops once it finds the contact, so the broad scan never runs', async () => {
    // "+44 1664 822 797": the space splits the last 4 digits, so the 3-digit step finds it.
    const { ids, queries } = await match('+441664822797');
    expect(ids).toEqual(['paul']);
    const tails = queries.filter(q => q.startsWith('phoneENDSWITH')).map(q => /^phoneENDSWITH(\d+)/.exec(q)[1]);
    expect(tails).toEqual(['2797', '797']);
    expect(queries.some(q => q.includes('ISNOTEMPTY'))).toBe(false);
  });

  test('an extension (internal user) lookup never runs the fallback searches', async () => {
    const { connector, queries } = loadServiceNow();
    const res = await connector.findContact({ user: user(), authHeader: 'Bearer t', phoneNumber: '+441999000111', isExtension: 'true' });
    expect(res.successful).toBe(true);
    expect(queries.some(q => q.includes('ENDSWITH') || q.includes('ISNOTEMPTY'))).toBe(false);
  });

  test('a format from the extension setting "Phone number format alternatives" matches on the first lookup ("+" is sent encoded)', async () => {
    const { ids, queries } = await match('+441664822797', {}, undefined, '+44 **** *** ***');
    expect(ids).toEqual(['paul']);
    expect(queries).toContain('phoneLIKE+44 1664 822 797^ORmobile_phoneLIKE+44 1664 822 797');
    expect(queries.some(q => q.includes('ENDSWITH'))).toBe(false);
  });
});

describe('ServiceNow phone helpers', () => {
  test('generateFormatsFromE164 adds the international and national forms for non-US numbers', () => {
    const { connector } = loadServiceNow();
    expect(connector.generateFormatsFromE164('+441664822797')).toEqual(['+441664822797', '441664822797', '+44 1664 822797', '01664 822797']);
  });

  test('generateFormatsFromE164 keeps the US list as it was', () => {
    const { connector } = loadServiceNow();
    expect(connector.generateFormatsFromE164('+16232011860')).toContain('(623) 201-1860');
    expect(connector.generateFormatsFromE164('+16232011860')).not.toContain('06232011860');
  });

  test('isSameDialledNumber accepts any separators, the trunk 0 and "(0)", and rejects other numbers', () => {
    const { connector } = loadServiceNow();
    const same = c => connector.isSameDialledNumber(c, '441664822797', '1664822797');
    expect(same('+44 1664 822 797')).toBe(true);
    expect(same('01664 822797')).toBe(true);
    expect(same('+44 (0)1664-822-797')).toBe(true);
    expect(same('+44 1777 333 797')).toBe(false);
    expect(same('')).toBe(false);
  });

  test('buildOverridingFormatNumbers fills the format with the national digits', () => {
    const { connector } = loadServiceNow();
    expect(connector.buildOverridingFormatNumbers('+441664822797', '+44 **** *** ***,0**** ******')).toEqual(['+44 1664 822 797', '01664 822797']);
  });
});

export {};
