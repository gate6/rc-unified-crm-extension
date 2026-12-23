// ACE (AI Conversation Expert) call-log text written by the AgencyZoom and ServiceTitan connectors.
// HTTP is mocked at the axios client so no network or database is needed; what is checked is the
// note text each connector sends to its CRM on create and on the later ACE update.

const ACE = {
  ringSenseSummary: 'Bob asked about the corner.',
  ringSenseBulletedSummary: '- Point one\n- Point two',
  ringSenseAIScore: 5,
  ringSenseTranscript: 'Guest: This call is being recorded.\nBob Cody: Thank you.',
  ringSenseLink: 'https://ace.ringcentral.com/calls/abc'
};

const callLog = {
  direction: 'Outbound',
  sessionId: 'S1',
  result: 'Call connected',
  duration: 72,
  startTime: '2026-11-24T10:00:00.000Z',
  recording: { link: 'https://media.ringcentral.com/rec/1/content' }
};

function loadConnector(name) {
  jest.resetModules();
  const client = {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    interceptors: { response: { use: jest.fn() }, request: { use: jest.fn() } }
  };
  jest.doMock('axios', () => ({ create: () => client, ...{ default: undefined } }));
  jest.doMock('../../src/connectors/servicenow-models/sequelize', () => ({ sequelize: null }));
  jest.doMock('../../src/connectors/shared/license', () => ({
    validateLicenseOrFail: jest.fn().mockResolvedValue(null),
    getLicenseStatus: jest.fn()
  }));
  jest.doMock('@app-connect/core/models/callLogModel', () => ({ CallLogModel: { findOne: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue([1]) } }));
  jest.doMock('../../src/connectors/shared/analytics', () => ({ trackAnalytics: jest.fn().mockResolvedValue(undefined) }));
  const connector = require(`../../src/connectors/${name}`);
  return { connector, client };
}

afterEach(() => {
  jest.dontMock('axios');
  jest.dontMock('../../src/connectors/servicenow-models/sequelize');
  jest.dontMock('../../src/connectors/shared/license');
  jest.dontMock('../../src/connectors/shared/analytics');
  jest.dontMock('@app-connect/core/models/callLogModel');
});

describe('AgencyZoom ACE call log', () => {
  const baseUser = () => ({ accessToken: 'tok', userSettings: {}, platformAdditionalInfo: {} });
  const noteOf = client => client.post.mock.calls.find(c => String(c[0]).endsWith('/notes'))[1].note;

  async function create(user, ace: any = ACE) {
    const { connector, client } = loadConnector('agencyzoom');
    client.post.mockResolvedValue({ data: {} });
    const res = await connector.createCallLog({
      user,
      contactInfo: { id: 36019201, name: 'Pard O' },
      callLog,
      note: 'From auto logging (Pending)',
      additionalSubmission: {},
      ...ace
    });
    return { res, note: noteOf(client) };
  }

  test('createCallLog writes every ACE field with its proper name', async () => {
    const { res, note } = await create(baseUser());
    expect(res.returnMessage.messageType).toBe('success');
    expect(note).toContain('ACE Insights:');
    expect(note).toContain('ACE Summary:\nBob asked about the corner.');
    expect(note).toContain('ACE Bulleted Summary:\n- Point one\n- Point two');
    expect(note).toContain('ACE AI Score: 5');
    expect(note).toContain('ACE Transcript:\nGuest: This call is being recorded.\nBob Cody: Thank you.');
    expect(note).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
    expect(note).toContain('End of ACE Insights');
  });

  test('createCallLog without ACE data writes no ACE block (existing behaviour)', async () => {
    const { note } = await create(baseUser(), {});
    expect(note).not.toContain('ACE');
    expect(note).toContain('Agent Notes:\nFrom auto logging (Pending)');
    expect(note).toContain('Result: Call connected');
  });

  test('createCallLog leaves out an ACE field whose setting is off, and keeps the rest', async () => {
    const user = baseUser();
    user.userSettings = { addCallLogRingSenseRecordingTranscript: { value: false } };
    const { note } = await create(user);
    expect(note).not.toContain('ACE Transcript');
    expect(note).toContain('ACE Summary');
  });

  test('createCallLog writes no ACE block when all ACE settings are off', async () => {
    const off = { value: false };
    const user = baseUser();
    user.userSettings = {
      addCallLogRingSenseRecordingSummary: off,
      addCallLogRingSenseRecordingBulletedSummary: off,
      addCallLogRingSenseRecordingAIScore: off,
      addCallLogRingSenseRecordingTranscript: off,
      addCallLogRingSenseRecordingLink: off
    };
    const { note } = await create(user);
    expect(note).not.toContain('ACE');
  });

  async function update(oldBody, incoming, user = baseUser()) {
    const { connector, client } = loadConnector('agencyzoom');
    client.get.mockResolvedValue({
      data: { notes: [{ body: oldBody, createDate: '2026-11-24T10:00:00Z' }] }
    });
    client.post.mockResolvedValue({ data: {} });
    await connector.updateCallLog({
      user,
      existingCallLog: { thirdPartyLogId: 'az-log-1', contactId: 36019201, direction: 'Outbound' },
      ...incoming
    });
    return noteOf(client);
  }

  const firstNote = async () => (await create(baseUser(), {})).note;

  test('updateCallLog adds the ACE block to a log that had none and keeps the other fields', async () => {
    const oldBody = (await firstNote()).replace(/RC_LOG_ID:.*\n/, 'RC_LOG_ID: az-log-1\n');
    const note = await update(oldBody, { ...ACE, duration: 72 });
    expect(note).toContain('ACE Summary:\nBob asked about the corner.');
    expect(note).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
    expect(note).toContain('Subject: Outbound Call to Pard O');
    expect(note).toContain('Agent Notes:\nFrom auto logging (Pending)');
    expect(note).toContain('Recording:\nhttps://media.ringcentral.com/rec/1/content');
    expect(note).toContain('RC_LOG_ID: az-log-1');
  });

  test('a later update with no ACE data keeps the ACE block already written', async () => {
    const withAce = (await create(baseUser())).note.replace(/RC_LOG_ID:.*\n/, 'RC_LOG_ID: az-log-1\n');
    const note = await update(withAce, { recordingLink: 'https://media.ringcentral.com/rec/1/content', duration: 72 });
    expect(note).toContain('ACE Summary:\nBob asked about the corner.');
    expect(note).toContain('ACE AI Score: 5');
    expect(note).toContain('ACE Transcript:\nGuest: This call is being recorded.\nBob Cody: Thank you.');
    expect((note.match(/ACE Insights:/g) || []).length).toBe(1);
  });

  test('ACE transcript lines are not read back as this log\'s own fields on update', async () => {
    const tricky = { ...ACE, ringSenseTranscript: 'Agent: Hello\nResult: Not a real result\nRecording: fake' };
    const withAce = (await create(baseUser(), tricky)).note.replace(/RC_LOG_ID:.*\n/, 'RC_LOG_ID: az-log-1\n');
    const note = await update(withAce, { duration: 72 });
    const outsideAce = note.replace(/ACE Insights:[\s\S]*End of ACE Insights/, '');
    expect(outsideAce).toContain('Result: Call connected');
    expect(outsideAce).not.toContain('Not a real result');
    expect(outsideAce).toContain('Recording:\nhttps://media.ringcentral.com/rec/1/content');
  });

  test('new ACE values replace the earlier ones field by field', async () => {
    const withAce = (await create(baseUser())).note.replace(/RC_LOG_ID:.*\n/, 'RC_LOG_ID: az-log-1\n');
    const note = await update(withAce, { ringSenseSummary: 'A newer summary.', ringSenseAIScore: 9 });
    expect(note).toContain('ACE Summary:\nA newer summary.');
    expect(note).not.toContain('Bob asked about the corner.');
    expect(note).toContain('ACE AI Score: 9');
    expect(note).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
  });

  test('update without any ACE data on a log without ACE adds no block (existing behaviour)', async () => {
    const oldBody = (await firstNote()).replace(/RC_LOG_ID:.*\n/, 'RC_LOG_ID: az-log-1\n');
    const note = await update(oldBody, { recordingLink: 'https://media.ringcentral.com/rec/2/content' });
    expect(note).not.toContain('ACE');
    expect(note).toContain('https://media.ringcentral.com/rec/2/content');
  });
});

describe('ServiceTitan ACE call log', () => {
  const user = () => ({
    userSettings: {},
    dataValues: {
      accessToken: 'tok',
      platformAdditionalInfo: { tenant: '12345', st_app_key: 'key', expiresAt: Date.now() + 3600 * 1000, client_id: 'c', client_secret: 's' }
    }
  });

  async function create(ace: any = ACE, u: any = user()) {
    const { connector, client } = loadConnector('servicetitan');
    client.post.mockResolvedValue({ data: { id: 777 } });
    client.get.mockResolvedValue({ data: {} });
    const res = await connector.createCallLog({
      user: u,
      contactInfo: { id: 555, name: 'Tim Gate6' },
      callLog,
      note: 'From auto logging (Pending)',
      additionalSubmission: {},
      ...ace
    });
    const call = client.post.mock.calls.find(c => /\/notes$/.test(String(c[0])));
    return { res, text: call[1].text };
  }

  test('createCallLog writes every ACE field with its proper name', async () => {
    const { res, text } = await create();
    expect(res.logId).toBe('customer/555');
    expect(text).toContain('ACE Insights:');
    expect(text).toContain('ACE Summary:\nBob asked about the corner.');
    expect(text).toContain('ACE Bulleted Summary:\n- Point one\n- Point two');
    expect(text).toContain('ACE AI Score: 5');
    expect(text).toContain('ACE Transcript:\nGuest: This call is being recorded.\nBob Cody: Thank you.');
    expect(text).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
  });

  test('createCallLog without ACE data writes no ACE block (existing behaviour)', async () => {
    const { text } = await create({});
    expect(text).not.toContain('ACE');
    expect(text).toContain('Agent Notes:\nFrom auto logging (Pending)');
    expect(text).toContain('Result: Call connected');
  });

  test('createCallLog leaves out an ACE field whose setting is off', async () => {
    const u = user();
    u.userSettings = { addCallLogRingSenseRecordingLink: { value: false }, addCallLogRingSenseRecordingAIScore: { value: false } };
    const { text } = await create(ACE, u);
    expect(text).not.toContain('ACE Link');
    expect(text).not.toContain('ACE AI Score');
    expect(text).toContain('ACE Summary');
  });

  async function update(oldText, incoming) {
    const { connector, client } = loadConnector('servicetitan');
    client.get.mockResolvedValue({ data: { data: [{ id: 777, text: oldText }] } });
    client.post.mockResolvedValue({ data: { id: 778 } });
    client.delete.mockResolvedValue({});
    const res = await connector.updateCallLog({
      user: user(),
      existingCallLog: { thirdPartyLogId: '777_note', contactId: 555 },
      ...incoming
    });
    const call = client.post.mock.calls.find(c => /\/notes$/.test(String(c[0])));
    return { res, text: call[1].text, client };
  }

  test('updateCallLog adds the ACE block to a log that had none and keeps the other fields', async () => {
    const old = (await create({})).text;
    const { res, text, client } = await update(old, { ...ACE, duration: 72 });
    expect(res.logId).toBe('customer/555');
    expect(text).toContain('ACE Summary:\nBob asked about the corner.');
    expect(text).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
    expect(text).toContain('Agent Notes:\nFrom auto logging (Pending)');
    expect(text).toContain('Recording:\nhttps://media.ringcentral.com/rec/1/content');
    expect(text).toContain('Result: Call connected');
    // The old note is replaced, not left behind as a duplicate.
    expect(client.delete).toHaveBeenCalledTimes(1);
  });

  test('a later update with no ACE data keeps the ACE block already written', async () => {
    const old = (await create()).text;
    const { text } = await update(old, { recordingLink: 'https://media.ringcentral.com/rec/1/content' });
    expect(text).toContain('ACE Summary:\nBob asked about the corner.');
    expect(text).toContain('ACE AI Score: 5');
    expect(text).toContain('ACE Transcript:\nGuest: This call is being recorded.\nBob Cody: Thank you.');
    expect((text.match(/ACE Insights:/g) || []).length).toBe(1);
  });

  test('ACE transcript lines are not read back as this log\'s own fields on update', async () => {
    const tricky = { ...ACE, ringSenseTranscript: 'Agent: Hello\nResult: Not a real result\nRecording: fake' };
    const old = (await create(tricky)).text;
    const { text } = await update(old, { duration: 72 });
    const outsideAce = text.replace(/ACE Insights:[\s\S]*End of ACE Insights/, '');
    expect(outsideAce).toContain('Result: Call connected');
    expect(outsideAce).not.toContain('Not a real result');
    expect(outsideAce).toContain('Recording:\nhttps://media.ringcentral.com/rec/1/content');
  });

  test('new ACE values replace the earlier ones field by field', async () => {
    const old = (await create()).text;
    const { text } = await update(old, { ringSenseSummary: 'A newer summary.', ringSenseAIScore: 9 });
    expect(text).toContain('ACE Summary:\nA newer summary.');
    expect(text).not.toContain('Bob asked about the corner.');
    expect(text).toContain('ACE AI Score: 9');
    expect(text).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
  });

  test('update without any ACE data on a log without ACE adds no block (existing behaviour)', async () => {
    const old = (await create({})).text;
    const { text } = await update(old, { duration: 72 });
    expect(text).not.toContain('ACE');
  });
});

export {};
