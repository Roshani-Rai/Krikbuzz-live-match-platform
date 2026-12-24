import { useEffect, useRef, useState } from 'react';
import { postChatMessageApi } from '../auth/api.js';
import { ChatSkeleton } from './Skeletons.jsx';
import { IconSend } from './Icons.jsx';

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
  isOffline = false,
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
    if (!user || isOffline || sending) return;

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
      showStatus({ type: 'sent', text: 'Sent' });
    } catch (err) {
      if (err.status === 422) {
        showStatus({
          type: 'blocked',
          text: `Blocked: ${err.message}`,
        });
      } else if (err.status === 429) {
        showStatus({
          type: 'blocked',
          text: 'Slow down — max 5 messages per 10s.',
        });
      } else {
        showStatus({
          type: 'error',
          text: err.message || 'Could not send message. Try again.',
        });
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="panel-card chat-card" aria-labelledby="chat-heading">
      <div className="panel-header">
        <h2 id="chat-heading" className="panel-title">
          Fan Chat
        </h2>
        <span className="meta-chip">Moderated</span>
      </div>

      <div className="chat-scroll" ref={listRef} aria-live="polite" aria-relevant="additions">
        {loading ? (
          <ChatSkeleton />
        ) : messages.length === 0 ? (
          <div className="empty-state chat-empty">
            <p>No messages yet, say hi</p>
          </div>
        ) : (
          <ol className="chat-list">
            {messages.map((msg) => {
              const isMine = user && msg.userId === user.id;
              return (
                <li key={msg.id} className={`chat-bubble ${isMine ? 'chat-bubble-mine' : ''}`}>
                  <div className="chat-bubble-header">
                    <span className="chat-author">
                      {msg.userName} {isMine ? <span className="you-tag">You</span> : null}
                    </span>
                    <span className="chat-time">{formatTime(msg.createdAt)}</span>
                  </div>
                  <p className="chat-text">{msg.text}</p>
                </li>
              );
            })}
          </ol>
        )}
      </div>

      <div className="chat-footer">
        {status && (
          <div
            className={`inline-alert chat-status ${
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
            {isOffline && (
              <p className="offline-inline-note" role="status">
                Chat is unavailable while offline. Reconnect to send messages.
              </p>
            )}
            <label htmlFor="chat-input" className="sr-only">
              Chat message
            </label>
            <div className="input-row">
              <input
                id="chat-input"
                type="text"
                className="text-input"
                placeholder={isOffline ? 'Offline — reconnect to chat' : 'Say something…'}
                maxLength={MAX_LENGTH}
                value={text}
                onChange={(e) => setText(e.target.value)}
                disabled={sending || isOffline}
                autoComplete="off"
              />
              <button
                type="submit"
                className="btn btn-primary btn-icon-send"
                disabled={sending || isOffline}
                aria-label="Send chat message"
              >
                <IconSend size={17} />
              </button>
            </div>
            <div className="input-meta">
              <span>5 msgs / 10s</span>
              <span>
                {text.length}/{MAX_LENGTH}
              </span>
            </div>
          </form>
        ) : (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenLogin}>
            Log in to join fan chat
          </button>
        )}
      </div>
    </section>
  );
}
