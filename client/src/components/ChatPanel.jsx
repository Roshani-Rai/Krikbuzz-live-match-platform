import { useEffect, useRef, useState } from 'react';
import { postChatMessageApi } from '../auth/api.js';

const MAX_LENGTH = 200;

function formatTime(value) {
  try {
    return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export default function ChatPanel({
  matchId,
  messages = [],
  loading,
  user,
  onMessageSent,
  onOpenLogin,
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState(null); // { type: 'sent' | 'blocked' | 'error', text: string }
  const listRef = useRef(null);
  const clearTimerRef = useRef(null);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages.length]);

  useEffect(() => {
    return () => {
      if (clearTimerRef.current) {
        clearTimeout(clearTimerRef.current);
      }
    };
  }, []);

  function showStatus(next) {
    if (clearTimerRef.current) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    setStatus(next);
    if (next && next.type === 'sent') {
      clearTimerRef.current = setTimeout(() => setStatus(null), 2200);
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (!user || sending) return;

    const trimmed = text.trim();
    if (!trimmed) {
      showStatus({ type: 'error', text: 'Please type a message before sending.' });
      return;
    }
    if (trimmed.length > MAX_LENGTH) {
      showStatus({ type: 'error', text: `Message must be ${MAX_LENGTH} characters or fewer.` });
      return;
    }

    setSending(true);
    setStatus(null);
    try {
      const data = await postChatMessageApi(matchId, trimmed);
      setText('');
      if (data.message) {
        onMessageSent(data.message);
      }
      showStatus({ type: 'sent', text: 'Message sent!' });
    } catch (err) {
      if (err.status === 422) {
        showStatus({
          type: 'blocked',
          text: `Blocked by moderation: ${err.message}`,
        });
      } else if (err.status === 429) {
        showStatus({
          type: 'blocked',
          text: 'Slow down! You can send up to 5 messages every 10 seconds.',
        });
      } else {
        showStatus({
          type: 'error',
          text: err.message || 'Could not send your message. Please try again.',
        });
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="card chat-card" aria-labelledby="chat-heading">
      <div className="feed-header">
        <h2 id="chat-heading" className="section-title">
          Fan Chat
        </h2>
        <span className="poll-note">Last 50 · Moderated</span>
      </div>

      {loading ? (
        <p className="loading-text">Loading chat…</p>
      ) : messages.length === 0 ? (
        <div className="empty-state chat-empty">
          <p>No messages yet. Be the first fan to cheer!</p>
        </div>
      ) : (
        <ol className="chat-list" ref={listRef} aria-live="polite">
          {messages.map((msg) => {
            const isMine = user && msg.userId === user.id;
            return (
              <li key={msg.id} className={`chat-bubble ${isMine ? 'chat-bubble-mine' : ''}`}>
                <div className="chat-bubble-header">
                  <span className="chat-author">
                    {msg.userName} {isMine ? <span className="you-tag">(You)</span> : null}
                  </span>
                  <span className="chat-time">{formatTime(msg.createdAt)}</span>
                </div>
                <p className="chat-text">{msg.text}</p>
              </li>
            );
          })}
        </ol>
      )}

      {status && (
        <div
          className={`alert chat-status ${
            status.type === 'sent'
              ? 'alert-success'
              : status.type === 'blocked'
              ? 'alert-warning'
              : 'alert-error'
          }`}
          role={status.type === 'sent' ? 'status' : 'alert'}
        >
          {status.text}
        </div>
      )}

      {user ? (
        <form onSubmit={handleSubmit} className="chat-form" noValidate aria-busy={sending}>
          <label htmlFor="chat-input" className="sr-only">
            Chat message
          </label>
          <div className="chat-input-row">
            <input
              id="chat-input"
              type="text"
              className="chat-input"
              placeholder="Say something about the match…"
              maxLength={MAX_LENGTH}
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={sending}
              autoComplete="off"
            />
            <button type="submit" className="btn btn-primary chat-send-btn" disabled={sending}>
              {sending ? '…' : 'Send'}
            </button>
          </div>
          <div className="chat-counter">
            <span>Max 5 msgs / 10s</span>
            <span>
              {text.length}/{MAX_LENGTH}
            </span>
          </div>
        </form>
      ) : (
        <button type="button" className="btn btn-secondary btn-compact-full" onClick={onOpenLogin}>
          Log in to join fan chat
        </button>
      )}
    </section>
  );
}
