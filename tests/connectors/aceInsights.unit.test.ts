const ace = require('../../src/connectors/shared/aceInsights');

const ALL = {
  ringSenseSummary: 'Bob asked about the corner.',
  ringSenseBulletedSummary: '- Point one\n- Point two',
  ringSenseAIScore: 5,
  ringSenseTranscript: 'Guest: This call is being recorded.\nAgent: Hello there.',
  ringSenseLink: 'https://ace.ringcentral.com/calls/abc'
};

describe('aceInsights shared module', () => {
  describe('pickAceInsights', () => {
    test('keeps only the ACE fields that have a value', () => {
      expect(ace.pickAceInsights({ ...ALL, note: 'ignored', ringSenseSummary: '   ', ringSenseLink: null }))
        .toEqual({
          ringSenseBulletedSummary: ALL.ringSenseBulletedSummary,
          ringSenseAIScore: 5,
          ringSenseTranscript: ALL.ringSenseTranscript
        });
    });

    test('returns an empty object for no input', () => {
      expect(ace.pickAceInsights()).toEqual({});
      expect(ace.pickAceInsights({})).toEqual({});
    });

    test('treats a score of 0 as present', () => {
      expect(ace.pickAceInsights({ ringSenseAIScore: 0 })).toEqual({ ringSenseAIScore: 0 });
    });
  });

  describe('hasAceInsights', () => {
    test('is true when any ACE field has a value', () => {
      expect(ace.hasAceInsights({ ringSenseAIScore: 3 })).toBe(true);
    });
    test('is false for empty or blank values', () => {
      expect(ace.hasAceInsights({})).toBe(false);
      expect(ace.hasAceInsights({ ringSenseSummary: '  ' })).toBe(false);
      expect(ace.hasAceInsights(undefined)).toBe(false);
    });
  });

  describe('mergeAceInsights', () => {
    test('fresh values win field by field and missing ones keep the earlier value', () => {
      const merged = ace.mergeAceInsights(
        { ringSenseSummary: 'old summary', ringSenseAIScore: '3' },
        { ringSenseSummary: 'new summary', ringSenseTranscript: 'new transcript' }
      );
      expect(merged).toEqual({
        ringSenseSummary: 'new summary',
        ringSenseAIScore: '3',
        ringSenseTranscript: 'new transcript'
      });
    });

    test('an update with no ACE data keeps everything that was already written', () => {
      expect(ace.mergeAceInsights(ALL, {})).toEqual(ALL);
    });

    test('a blank incoming value does not erase the earlier one', () => {
      expect(ace.mergeAceInsights({ ringSenseSummary: 'kept' }, { ringSenseSummary: '' }))
        .toEqual({ ringSenseSummary: 'kept' });
    });

    test('handles missing arguments', () => {
      expect(ace.mergeAceInsights()).toEqual({});
    });
  });

  describe('buildAceBlock', () => {
    test('writes every field with its proper name between the block markers', () => {
      const block = ace.buildAceBlock({ user: {}, insights: ALL });
      expect(block.startsWith('ACE Insights:\n')).toBe(true);
      expect(block.endsWith('\nEnd of ACE Insights')).toBe(true);
      expect(block).toContain('ACE Summary:\nBob asked about the corner.');
      expect(block).toContain('ACE Bulleted Summary:\n- Point one\n- Point two');
      expect(block).toContain('ACE AI Score: 5');
      expect(block).toContain('ACE Transcript:\nGuest: This call is being recorded.\nAgent: Hello there.');
      expect(block).toContain('ACE Link: https://ace.ringcentral.com/calls/abc');
    });

    test('returns an empty string when there is nothing to write', () => {
      expect(ace.buildAceBlock({ user: {}, insights: {} })).toBe('');
      expect(ace.buildAceBlock({ user: {} })).toBe('');
    });

    test('omits a field whose setting is switched off and keeps the others', () => {
      const user = {
        userSettings: {
          addCallLogRingSenseRecordingTranscript: { value: false },
          addCallLogRingSenseRecordingLink: { value: false }
        }
      };
      const block = ace.buildAceBlock({ user, insights: ALL });
      expect(block).not.toContain('ACE Transcript');
      expect(block).not.toContain('ACE Link');
      expect(block).toContain('ACE Summary');
      expect(block).toContain('ACE AI Score: 5');
    });

    test('writes nothing when every ACE setting is off', () => {
      const off = { value: false };
      const user = {
        userSettings: {
          addCallLogRingSenseRecordingSummary: off,
          addCallLogRingSenseRecordingBulletedSummary: off,
          addCallLogRingSenseRecordingAIScore: off,
          addCallLogRingSenseRecordingTranscript: off,
          addCallLogRingSenseRecordingLink: off
        }
      };
      expect(ace.buildAceBlock({ user, insights: ALL })).toBe('');
    });

    test('settings default to on when absent', () => {
      expect(ace.buildAceBlock({ user: { userSettings: {} }, insights: { ringSenseAIScore: 4 } }))
        .toBe('ACE Insights:\nACE AI Score: 4\nEnd of ACE Insights');
    });

    test('default clean-up strips markdown bold markers', () => {
      const block = ace.buildAceBlock({ user: {}, insights: { ringSenseSummary: '**Key** point\n\n' } });
      expect(block).toContain('ACE Summary:\nKey point');
      expect(block).not.toContain('*');
    });

    test('uses a connector-supplied clean function', () => {
      const block = ace.buildAceBlock({
        user: {},
        insights: { ringSenseSummary: 'hello' },
        clean: value => value.toUpperCase()
      });
      expect(block).toContain('ACE Summary:\nHELLO');
    });
  });

  describe('extractAceInsights', () => {
    test('round-trips a block built by buildAceBlock', () => {
      const body = `Subject: Call\nResult: Connected\n\n${ace.buildAceBlock({ user: {}, insights: ALL })}\n\nStart Time: 10:00`;
      const { text, insights } = ace.extractAceInsights(body);
      expect(insights).toEqual({
        ringSenseSummary: ALL.ringSenseSummary,
        ringSenseBulletedSummary: ALL.ringSenseBulletedSummary,
        ringSenseAIScore: '5',
        ringSenseTranscript: ALL.ringSenseTranscript,
        ringSenseLink: ALL.ringSenseLink
      });
      expect(text).toContain('Subject: Call');
      expect(text).toContain('Start Time: 10:00');
      expect(text).not.toContain('ACE');
    });

    test('takes the transcript lines out of the body so they are not read back as fields', () => {
      const body = `Result: Connected\n\n${ace.buildAceBlock({ user: {}, insights: { ringSenseTranscript: 'Agent: Hello\nResult: fake' } })}`;
      const { text } = ace.extractAceInsights(body);
      expect(text).toBe('Result: Connected');
    });

    test('returns a body without a block unchanged', () => {
      const { text, insights } = ace.extractAceInsights('Subject: Call\r\nResult: Connected');
      expect(text).toBe('Subject: Call\nResult: Connected');
      expect(insights).toEqual({});
    });

    test('ignores an "ACE Insights:" line that has no end marker', () => {
      const body = 'Agent Notes:\nACE Insights:\nthe agent typed this\nStart Time: 10:00';
      const { text, insights } = ace.extractAceInsights(body);
      expect(text).toBe(body);
      expect(insights).toEqual({});
    });

    test('handles empty and missing input', () => {
      expect(ace.extractAceInsights('')).toEqual({ text: '', insights: {} });
      expect(ace.extractAceInsights(undefined)).toEqual({ text: '', insights: {} });
    });

    test('a rebuild cycle keeps ACE data when an update carries none', () => {
      const first = ace.buildAceBlock({ user: {}, insights: ALL });
      const { insights: previous } = ace.extractAceInsights(`Subject: Call\n\n${first}`);
      const rebuilt = ace.buildAceBlock({ user: {}, insights: ace.mergeAceInsights(previous, ace.pickAceInsights({})) });
      expect(ace.extractAceInsights(rebuilt).insights.ringSenseSummary).toBe(ALL.ringSenseSummary);
      expect(ace.extractAceInsights(rebuilt).insights.ringSenseLink).toBe(ALL.ringSenseLink);
    });
  });
});
