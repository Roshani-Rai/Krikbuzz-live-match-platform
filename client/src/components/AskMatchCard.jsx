import { useState } from 'react';
import { askMatchApi } from '../auth/api.js';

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

  async function submitQuestion(textToAsk) {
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
      setAnswer(data.answer || '');
    } catch (err) {
      setError(err.message || 'Could not answer right now.');
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    submitQuestion(question);
  }

  return (
    <section className="panel-card ask-card" aria-labelledby="ask-heading">
      <div className="panel-header">
        <h2 id="ask-heading" className="panel-title">
          Ask the Match
        </h2>
        <span className="meta-chip">Verified stats</span>
      </div>

      {isOffline && (
        <p className="offline-inline-note" role="status">
          Ask the match is unavailable while offline. Reconnect to ask.
        </p>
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
            placeholder={isOffline ? 'Offline — reconnect to ask' : 'Who is the top scorer?'}
            maxLength={300}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={loading || isOffline}
          />
          <button type="submit" className="btn btn-primary btn-ask-submit" disabled={loading || isOffline}>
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
