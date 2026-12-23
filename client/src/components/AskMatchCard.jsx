import { useState } from 'react';
import { askMatchApi } from '../auth/api.js';

const SUGGESTIONS = [
  'Who is the top scorer?',
  'What are the total runs?',
  'How many wickets?',
  'What is the run rate?',
  'What happened in the last over?',
  'Who is the best bowler?',
];

export default function AskMatchCard({ matchId }) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [lastQuestion, setLastQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function submitQuestion(textToAsk) {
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
      setError(err.message || 'Could not answer that question right now.');
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    submitQuestion(question);
  }

  return (
    <section className="card ask-card" aria-labelledby="ask-heading">
      <div className="feed-header">
        <h2 id="ask-heading" className="section-title">
          Ask the Match
        </h2>
        <span className="poll-note">Verified DB stats only</span>
      </div>

      <form onSubmit={handleSubmit} className="chat-form" noValidate aria-busy={loading}>
        <label htmlFor="ask-input" className="sr-only">
          Ask a question about the match
        </label>
        <div className="chat-input-row">
          <input
            id="ask-input"
            type="text"
            className="chat-input"
            placeholder="e.g. Who is the top scorer?"
            maxLength={300}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={loading}
          />
          <button type="submit" className="btn btn-primary chat-send-btn" disabled={loading}>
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
            disabled={loading}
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
        <div className="alert alert-error ask-result" role="alert">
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
