import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createVoiceRecognizer,
  extractTranscript,
  getSpeechErrorMessage,
  getSpeechRecognitionCtor,
  isSpeechRecognitionSupported,
  speakAnswer,
} from '../../client/src/utils/voiceAsk.js';

describe('Voice Ask-the-Match helper', () => {
  it('detects SpeechRecognition, webkitSpeechRecognition, and unsupported browsers', () => {
    class MockSR {}
    class MockWebkitSR {}

    assert.equal(getSpeechRecognitionCtor({ SpeechRecognition: MockSR }), MockSR);
    assert.equal(getSpeechRecognitionCtor({ webkitSpeechRecognition: MockWebkitSR }), MockWebkitSR);
    assert.equal(isSpeechRecognitionSupported({ webkitSpeechRecognition: MockWebkitSR }), true);
    assert.equal(getSpeechRecognitionCtor({}), null);
    assert.equal(isSpeechRecognitionSupported({}), false);
  });

  it('extracts trimmed transcripts and handles empty/missing results safely', () => {
    assert.equal(
      extractTranscript({ results: [[{ transcript: '  Who is the top scorer?  ' }]] }),
      'Who is the top scorer?'
    );
    assert.equal(extractTranscript({ results: [[{ transcript: '   ' }]] }), '');
    assert.equal(extractTranscript({}), '');
    assert.equal(extractTranscript(null), '');
  });

  it('returns friendly error messages for permission denied and common speech errors', () => {
    assert.match(getSpeechErrorMessage('not-allowed'), /permission denied/i);
    assert.match(getSpeechErrorMessage('service-not-allowed'), /permission denied/i);
    assert.match(getSpeechErrorMessage('no-speech'), /no speech/i);
    assert.match(getSpeechErrorMessage('audio-capture'), /microphone/i);
    assert.equal(getSpeechErrorMessage('aborted'), '');
    assert.match(getSpeechErrorMessage('something-else'), /type your question/i);
  });

  it('handles start, result, empty result, permission error, and stop on mocked SpeechRecognition', () => {
    let instance;
    class MockRecognition {
      constructor() {
        instance = this;
        this.started = false;
        this.stopped = false;
      }
      start() {
        this.started = true;
        if (this.onstart) this.onstart();
      }
      stop() {
        this.stopped = true;
        if (this.onend) this.onend();
      }
    }

    const events = [];
    const rec = createVoiceRecognizer({
      win: { SpeechRecognition: MockRecognition },
      onStart: () => events.push(['start']),
      onResult: (t) => events.push(['result', t]),
      onError: (code, msg) => events.push(['error', code, msg]),
      onEnd: () => events.push(['end']),
    });

    assert.ok(rec);
    assert.equal(instance.interimResults, false);
    assert.equal(instance.continuous, false);

    rec.start();
    assert.equal(instance.started, true);

    instance.onresult({ results: [[{ transcript: 'What is the run rate?' }]] });
    instance.onresult({ results: [[{ transcript: '   ' }]] });
    instance.onerror({ error: 'not-allowed' });
    rec.stop();

    assert.equal(instance.stopped, true);
    assert.deepEqual(events[0], ['start']);
    assert.deepEqual(events[1], ['result', 'What is the run rate?']);
    assert.equal(events[2][0], 'error');
    assert.equal(events[2][1], 'no-speech');
    assert.equal(events[3][0], 'error');
    assert.equal(events[3][1], 'not-allowed');
    assert.match(events[3][2], /permission denied/i);
    assert.deepEqual(events[4], ['end']);
  });

  it('returns null recognizer when browser does not support speech recognition', () => {
    assert.equal(createVoiceRecognizer({ win: {} }), null);
  });

  it('reads answers aloud when unmuted and stays silent when muted or unsupported', () => {
    const spoken = [];
    let cancelled = 0;
    class MockUtterance {
      constructor(text) {
        this.text = text;
      }
    }
    const mockWin = {
      SpeechSynthesisUtterance: MockUtterance,
      speechSynthesis: {
        cancel: () => {
          cancelled += 1;
        },
        speak: (u) => spoken.push(u.text),
      },
    };

    assert.equal(speakAnswer('India scored 24 runs.', { win: mockWin, muted: false }), true);
    assert.equal(cancelled, 1);
    assert.deepEqual(spoken, ['India scored 24 runs.']);

    assert.equal(speakAnswer('Silent answer', { win: mockWin, muted: true }), false);
    assert.equal(spoken.length, 1);

    assert.equal(speakAnswer('No synth', { win: {}, muted: false }), false);
  });
});
