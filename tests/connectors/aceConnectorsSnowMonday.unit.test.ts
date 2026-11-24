// ACE (AI Conversation Expert) call-log text written by the ServiceNow and monday connectors.
// HTTP is mocked at the axios client so no network or database is needed.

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
    patch: jest.fn(),
    delete: jest.fn(),
    interceptors: { response: { use: jest.fn() }, request: { use: jest.fn() } }
  };
  jest.doMock('axios', () => ({ create: () => client }));
  jest.doMock('../../src/connectors/servicenow-models/sequelize', () => ({ sequelize: null }));
  jest.doMock('../../src/connectors/shared/license', () => ({
    validateLicenseOrFail: jest.fn().mockResolvedValue(null),
    getLicenseStatus: jest.fn()
  }));
  jest.doMock('../../src/connectors/shared/analytics', () => ({ trackAnalytics: jest.fn().mockResolvedValue(undefined) }));
  const connector = require(`../../src/connectors/${name}`);
  return { connector, client };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.dontMock('axios');
  jest.dontMock('../../src/connectors/servicenow-models/sequelize');
  jest.dontMock('../../src/connectors/shared/license');
  jest.dontMock('../../src/connectors/shared/analytics');
});

describe('ServiceNow ACE call log', () => {
  jest.setTimeout(120000);

  const user = (settings = {}) => ({ dataValues: { hostname: 'acme.service-now.com' }, userSettings: settings });

  function loadServiceNow() {
    const { connector, client } = loadConnector('servicenow');
    const { UserModel } = require('@app-connect/core/models/userModel');
    jest.spyOn(UserModel, 'findOne').mockResolvedValue({ id: 'u1', hostname: 'acme.service-now.com' });
    return { connector, client };
  }

  // Runs updateCallLog against an interaction whose latest work note is `oldNote`, and returns the
  // patch body sent to ServiceNow.
  async function update(oldNote, incoming, u: any = user()) {
    const { connector, client } = loadServiceNow();
    client.get.mockImplementation(async url => {
      if (String(url).includes('sys_journal_field')) {
        return { data: { result: oldNote ? [{ value: oldNote, sys_created_on: '2026-11-24 10:00:00' }] : [] } };
      }
      return { data: { result: { short_description: 'Outbound Call to Tim' } } };
    });
    client.patch.mockResolvedValue({ data: { result: { sys_id: 'abc123' } } });
    const res = await connector.updateCallLog({
      user: u,
      existingCallLog: { thirdPartyLogId: 'abc123', sessionId: 'S1', direction: 'Outbound' },
      authHeader: 'Bearer tok',
      ...incoming
    });
    return { res, patch: client.patch.mock.calls[0][1] };
  }

  const BASE_NOTE = '- Note: From auto logging (Pending)\n- Contact Number: +16232011816\n- Result: Call connected\n- Duration: 1 second\n';

  test('updateCallLog writes every ACE field with its proper name', async () => {
    const { res, patch } = await update(BASE_NOTE, { ...ACE, duration: 72, result: 'Call connected' });
    expect(res.returnMessage.messageType).toBe('success');
    const notes = patch.work_notes;
    expect(notes).toContain('- ACE Summary:\nBob asked about the corner.');
    expect(notes).toContain('- ACE Bulleted Summary:\n- Point one\n- Point two');
    expect(notes).toContain('- ACE AI Score: 5');
    expect(notes).toContain('- ACE Transcript:\nGuest: This call is being recorded.\nBob Cody: Thank you.');
    expect(notes).toContain('- ACE Link: https://ace.ringcentral.com/calls/abc');
    expect(notes).toContain('Contact Number: +16232011816');
  });

  test('an ACE-only update does not touch the stored duration or result', async () => {
    const { patch } = await update(BASE_NOTE, { ...ACE });
    expect(patch).not.toHaveProperty('u_call_duration');
    expect(patch).not.toHaveProperty('u_call_result');
    expect(JSON.stringify(patch)).not.toContain('NaN');
    expect(patch.work_notes).toContain('ACE Summary');
  });

  test('a normal update still sets duration and result (existing behaviour)', async () => {
    const { patch } = await update(BASE_NOTE, { duration: 72, result: 'Call connected' });
    expect(patch.u_call_duration).toBeDefined();
    expect(patch.u_call_result).toBe('Call connected');
    expect(patch.work_notes).not.toContain('ACE');
  });

  test('a later update with no ACE data keeps the ACE sections already written', async () => {
    const first = await update(BASE_NOTE, { ...ACE });
    const second = await update(first.patch.work_notes, { recordingLink: 'https://media.ringcentral.com/rec/1/content', duration: 72 });
    const notes = second.patch.work_notes;
    expect(notes).toContain('- ACE Summary:\nBob asked about the corner.');
    expect(notes).toContain('- ACE AI Score: 5');
    expect(notes).toContain('- ACE Link: https://ace.ringcentral.com/calls/abc');
    expect((notes.match(/- ACE Summary:/g) || []).length).toBe(1);
    expect(notes).toContain('https://media.ringcentral.com/rec/1/content');
  });

  test('new ACE values replace the earlier ones instead of repeating them', async () => {
    const first = await update(BASE_NOTE, { ...ACE });
    const second = await update(first.patch.work_notes, {
      ringSenseSummary: 'A newer summary.',
      ringSenseBulletedSummary: '- Only point',
      ringSenseAIScore: 9
    });
    const notes = second.patch.work_notes;
    expect(notes).toContain('- ACE Summary:\nA newer summary.');
    expect(notes).not.toContain('Bob asked about the corner.');
    expect(notes).toContain('- ACE Bulleted Summary:\n- Only point');
    expect(notes).not.toContain('Point two');
    expect(notes).toContain('- ACE AI Score: 9');
    expect((notes.match(/- ACE AI Score:/g) || []).length).toBe(1);
  });

  test('ACE text containing "$" sequences is kept literally', async () => {
    const first = await update(BASE_NOTE, { ringSenseSummary: 'first' });
    const second = await update(first.patch.work_notes, { ringSenseSummary: 'Price is $& and $1 each' });
    expect(second.patch.work_notes).toContain('Price is $& and $1 each');
  });

  test('leaves out an ACE field whose setting is off and keeps the others', async () => {
    const { patch } = await update(BASE_NOTE, { ...ACE }, user({
      addCallLogRingSenseRecordingTranscript: { value: false },
      addCallLogRingSenseRecordingLink: { value: false }
    }));
    expect(patch.work_notes).not.toContain('ACE Transcript');
    expect(patch.work_notes).not.toContain('ACE Link');
    expect(patch.work_notes).toContain('ACE Summary');
    expect(patch.work_notes).toContain('ACE AI Score');
  });

  test('does not add an ACE section when RingCentral sends no value for it (e.g. no bulleted summary)', async () => {
    const { patch } = await update(BASE_NOTE, { ringSenseSummary: 'Only a summary', ringSenseAIScore: 4 });
    expect(patch.work_notes).toContain('ACE Summary');
    expect(patch.work_notes).not.toContain('ACE Bulleted Summary');
    expect(patch.work_notes).not.toContain('ACE Transcript');
  });
});

describe('monday ACE call log', () => {
  jest.setTimeout(120000);

  const user = (settings = {}) => ({ userSettings: settings, platformAdditionalInfo: { boardId: '1' }, accessToken: 'tok' });

  function loadMonday() {
    process.env.MONDAY_API_URL = 'https://api.monday.test/v2';
    return loadConnector('monday');
  }

  async function create(ace: any = ACE, u: any = user()) {
    const { connector, client } = loadMonday();
    client.post.mockResolvedValue({ data: { data: { create_update: { id: '900' } } } });
    const res = await connector.createCallLog({
      user: u,
      contactInfo: { id: 555, name: 'Tim Gate6', boardId: '1' },
      callLog,
      note: 'From auto logging (Pending)',
      ...ace
    });
    const call = client.post.mock.calls.find(c => /create_update/.test(c[1].query));
    return { res, body: call[1].variables.body };
  }

  async function update(oldBody, incoming, u: any = user()) {
    const { connector, client } = loadMonday();
    client.post.mockImplementation(async (url, payload) => {
      if (/updates\(ids/.test(payload.query)) return { data: { data: { updates: [{ id: '900', body: oldBody }] } } };
      if (/edit_update/.test(payload.query)) return { data: { data: { edit_update: { id: '900' } } } };
      return { data: { data: {} } };
    });
    const res = await connector.updateCallLog({
      user: u,
      existingCallLog: { thirdPartyLogId: '900', contactId: 555, direction: 'Outbound' },
      ...incoming
    });
    const edit = client.post.mock.calls.find(c => /edit_update/.test(c[1].query));
    return { res, body: edit[1].variables.body };
  }

  test('createCallLog writes every ACE field with its proper name', async () => {
    const { res, body } = await create();
    expect(res.logId).toBe('900');
    expect(body).toContain('ACE Insights:<br>');
    expect(body).toContain('ACE Summary:<br>Bob asked about the corner.');
    expect(body).toContain('ACE Bulleted Summary:<br>- Point one<br>- Point two');
    expect(body).toContain('ACE AI Score: 5');
    expect(body).toContain('ACE Transcript:<br>Guest: This call is being recorded.<br>Bob Cody: Thank you.');
    expect(body).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
  });

  test('createCallLog without ACE data writes no ACE block (existing behaviour)', async () => {
    const { body } = await create({});
    expect(body).not.toContain('ACE');
    expect(body).toContain('Agent Notes:<br>From auto logging (Pending)');
  });

  test('createCallLog leaves out an ACE field whose setting is off', async () => {
    const { body } = await create(ACE, user({ addCallLogRingSenseRecordingAIScore: { value: false } }));
    expect(body).not.toContain('ACE AI Score');
    expect(body).toContain('ACE Summary');
  });

  test('updateCallLog adds the ACE block to a log that had none and keeps the other fields', async () => {
    const old = (await create({})).body;
    const { res, body } = await update(old, { ...ACE, duration: 72 });
    expect(res.logId).toBe('900');
    expect(body).toContain('ACE Summary:<br>Bob asked about the corner.');
    expect(body).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
    expect(body).toContain('Agent Notes:<br>From auto logging (Pending)');
    expect(body).toContain('Recording:<br>https://media.ringcentral.com/rec/1/content');
    expect(body).toContain('Result: Call connected');
  });

  test('a later update with no ACE data keeps the ACE block already written', async () => {
    const old = (await create()).body;
    const { body } = await update(old, { duration: 72 });
    expect(body).toContain('ACE Summary:<br>Bob asked about the corner.');
    expect(body).toContain('ACE AI Score: 5');
    expect(body).toContain('ACE Transcript:<br>Guest: This call is being recorded.<br>Bob Cody: Thank you.');
    expect((body.match(/ACE Insights:/g) || []).length).toBe(1);
  });

  test('ACE transcript lines are not read back as this log\'s own fields on update', async () => {
    const tricky = { ...ACE, ringSenseTranscript: 'Agent: Hello\nResult: Not a real result\nRecording: fake' };
    const old = (await create(tricky)).body;
    const { body } = await update(old, { duration: 72 });
    const outsideAce = body.replace(/ACE Insights:[\s\S]*End of ACE Insights/, '');
    expect(outsideAce).toContain('Result: Call connected');
    expect(outsideAce).not.toContain('Not a real result');
    expect(outsideAce).toContain('Recording:<br>https://media.ringcentral.com/rec/1/content');
  });

  test('new ACE values replace the earlier ones field by field', async () => {
    const old = (await create()).body;
    const { body } = await update(old, { ringSenseSummary: 'A newer summary.', ringSenseAIScore: 9 });
    expect(body).toContain('ACE Summary:<br>A newer summary.');
    expect(body).not.toContain('Bob asked about the corner.');
    expect(body).toContain('ACE AI Score: 9');
    expect(body).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
  });

  test('update without any ACE data on a log without ACE adds no block (existing behaviour)', async () => {
    const old = (await create({})).body;
    const { body } = await update(old, { duration: 72 });
    expect(body).not.toContain('ACE');
  });
});

export {};
