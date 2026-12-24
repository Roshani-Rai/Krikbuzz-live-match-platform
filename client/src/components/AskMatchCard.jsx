import { useCallback, useEffect, useRef, useState } from 'react';
import { askMatchApi } from '../auth/api.js';
import {
  cancelSpeech,
  createVoiceRecognizer,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speakAnswer,
} from '../utils/voiceAsk.js';
import { IconMic, IconVolumeOff, IconVolumeOn } from './Icons.jsx';

const SUGGESTIONS = [
  'Top scorer?',
  'Total runs?',
  'Wickets?',
  'Run rate?',
  'Last over?',
  'Best bowler?',
];

export default function AskMatchCard({ matchId, isOffline = false }) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [lastQuestion, setLastQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [listening, setListening] = useState(false);
  const [muted, setMuted] = useState(false);
  const [voiceAnnouncement, setVoiceAnnouncement] = useState('');

  const recognizerRef = useRef(null);
  const mutedRef = useRef(muted);
  const canRecognize = isSpeechRecognitionSupported();
  const canSpeak = isSpeechSynthesisSupported();

  useEffect(() => {
    mutedRef.current = muted;
    if (muted) {
      cancelSpeech();
    }
  }, [muted]);

  useEffect(() => {
    return () => {
      if (recognizerRef.current) {
        try {
          recognizerRef.current.stop();
        } catch {
          // Ignore stop errors on unmount.
        }
        recognizerRef.current = null;
      }
      cancelSpeech();
    };
  }, []);

  const submitQuestion = useCallback(
    async (textToAsk) => {
      if (isOffline) return;
      const trimmed = String(textToAsk || '').trim();
      if (!trimmed) {
        setError('Please enter a question about the match.');
        return;
      }

      setLoading(true);
      setError('');
      setLastQuestion(trimmed);
      setAnswer('');
      try {
        const data = await askMatchApi(matchId, trimmed);
        const reply = data.answer || '';
        setAnswer(reply);
        speakAnswer(reply, { muted: mutedRef.current });
      } catch (err) {
        setError(err.message || 'Could not answer right now.');
      } finally {
        setLoading(false);
      }
    },
    [matchId, isOffline]
  );

  function handleSubmit(event) {
    event.preventDefault();
    submitQuestion(question);
  }

  function handleToggleListening() {
    if (isOffline || loading || !canRecognize) return;

    if (listening && recognizerRef.current) {
      try {
        recognizerRef.current.stop();
      } catch {
        // Ignore stop errors.
      }
      setListening(false);
      setVoiceAnnouncement('Stopped listening.');
      return;
    }

    setError('');
    cancelSpeech();

    const recognizer = createVoiceRecognizer({
      onStart: () => {
        setListening(true);
        setVoiceAnnouncement('Listening for your cricket question.');
      },
      onResult: (transcript) => {
        setQuestion(transcript);
        setListening(false);
        setVoiceAnnouncement(`Heard: ${transcript}. Sending question.`);
        submitQuestion(transcript);
      },
      onError: (_code, message) => {
        setListening(false);
        setError(message);
        setVoiceAnnouncement(message);
      },
      onEnd: () => {
        setListening(false);
        recognizerRef.current = null;
      },
    });

    if (!recognizer) return;
    recognizerRef.current = recognizer;

    try {
      recognizer.start();
    } catch {
      setListening(false);
      recognizerRef.current = null;
      setError('Could not start microphone. Please try again or type your question.');
    }
  }

  return (
    <section className="panel-card ask-card" aria-labelledby="ask-heading">
      <div className="panel-header">
        <h2 id="ask-heading" className="panel-title">
          Ask the Match
        </h2>
        <div className="ask-header-actions">
          {canSpeak && (
            <button
              type="button"
              className={`mute-btn ${muted ? 'mute-btn-muted' : ''}`}
              aria-pressed={muted}
              aria-label={muted ? 'Unmute spoken answers' : 'Mute spoken answers'}
              title={muted ? 'Spoken answers muted' : 'Read answers aloud'}
              onClick={() => setMuted((prev) => !prev)}
            >
              {muted ? <IconVolumeOff size={15} /> : <IconVolumeOn size={15} />}
            </button>
          )}
          <span className="meta-chip">Verified stats</span>
        </div>
      </div>

      {isOffline && (
        <p className="offline-inline-note" role="status">
          Ask the match is unavailable while offline. Reconnect to ask.
        </p>
      )}

      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {voiceAnnouncement}
      </div>

      {listening && (
        <div className="listening-banner" role="status" aria-live="polite">
          <span className="listening-dot" aria-hidden="true" />
          Listening… speak your question
        </div>
      )}

      <form onSubmit={handleSubmit} className="chat-form" noValidate aria-busy={loading}>
        <label htmlFor="ask-input" className="sr-only">
          Ask a question about the match
        </label>
        <div className="input-row">
          <input
            id="ask-input"
            type="text"
            className="text-input"
            placeholder={
              isOffline
                ? 'Offline — reconnect to ask'
                : listening
                ? 'Listening…'
                : 'Who is the top scorer?'
            }
            maxLength={300}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={loading || isOffline}
          />
          {canRecognize && (
            <button
              type="button"
              className={`btn btn-mic ${listening ? 'btn-mic-listening' : ''}`}
              aria-label={listening ? 'Stop voice input' : 'Ask by voice'}
              aria-pressed={listening}
              title={listening ? 'Stop listening' : 'Ask with your voice'}
              disabled={loading || isOffline}
              onClick={handleToggleListening}
            >
              <IconMic size={18} />
            </button>
          )}
          <button
            type="submit"
            className="btn btn-primary btn-ask-submit"
            disabled={loading || isOffline}
          >
            {loading ? '…' : 'Ask'}
          </button>
        </div>
      </form>

      <div className="chip-row" aria-label="Suggested questions">
        {SUGGESTIONS.map((item) => (
          <button
            key={item}
            type="button"
            className="suggestion-chip"
            disabled={loading || isOffline}
            onClick={() => {
              setQuestion(item);
              submitQuestion(item);
            }}
          >
            {item}
          </button>
        ))}
      </div>

      {error && (
        <div className="inline-alert alert-error ask-result" role="alert">
          {error}
        </div>
      )}

      {answer && (
        <div className="ask-answer" role="status" aria-live="polite">
          <p className="ask-q">Q: {lastQuestion}</p>
          <p className="ask-a">{answer}</p>
        </div>
      )}
    </section>
  );
}
