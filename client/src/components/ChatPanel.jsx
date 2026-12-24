import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { postChatMessageApi } from '../auth/api.js';
import {
  formatChatTime,
  getSenderColorIndex,
  isNearBottom,
  shouldShowSenderName,
} from '../utils/chatUi.js';
import { ChatSkeleton } from './Skeletons.jsx';
import { IconSend } from './Icons.jsx';

const MAX_LENGTH = 200;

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
  const [sentNotice, setSentNotice] = useState('');
  const [systemNotices, setSystemNotices] = useState([]); // local moderation/rate-limit/error notices
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const listRef = useRef(null);
  const clearTimerRef = useRef(null);
  const nearBottomRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  const prevCountRef = useRef(0);
  const systemIdRef = useRef(0);

  const timeline = useMemo(() => {
    if (systemNotices.length === 0) return messages;
    return [...messages, ...systemNotices].sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
  }, [messages, systemNotices]);

  const scrollToBottom = useCallback((behavior = 'auto') => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    nearBottomRef.current = true;
    setHasUnreadBelow(false);
  }, []);

  const handleScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const atBottom = isNearBottom(el);
    nearBottomRef.current = atBottom;
    if (atBottom) {
      setHasUnreadBelow(false);
    }
  }, []);

  // Scroll to bottom on initial load; afterwards auto-scroll only if near the bottom.
  useEffect(() => {
    if (loading) return;
    const count = timeline.length;
    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true;
      prevCountRef.current = count;
      scrollToBottom('auto');
      return;
    }

    if (count > prevCountRef.current) {
      if (nearBottomRef.current) {
        scrollToBottom('smooth');
      } else {
        setHasUnreadBelow(true);
      }
    }
    prevCountRef.current = count;
  }, [loading, timeline.length, scrollToBottom]);

  useEffect(() => {
    return () => {
      if (clearTimerRef.current) {
        clearTimeout(clearTimerRef.current);
      }
    };
  }, []);

  function flashSentNotice() {
    if (clearTimerRef.current) {
      clearTimeout(clearTimerRef.current);
    }
    setSentNotice('Sent');
    clearTimerRef.current = setTimeout(() => {
      setSentNotice('');
      clearTimerRef.current = null;
    }, 1800);
  }

  function appendSystemMessage(messageText) {
    systemIdRef.current += 1;
    setSystemNotices((prev) => [
      ...prev.slice(-9),
      {
        id: `sys-${systemIdRef.current}-${Date.now()}`,
        isSystem: true,
        text: messageText,
        createdAt: new Date().toISOString(),
      },
    ]);
    nearBottomRef.current = true;
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (!user || isOffline || sending) return;

    const trimmed = text.trim();
    if (!trimmed) {
      appendSystemMessage('Please type a message before sending.');
      return;
    }
    if (trimmed.length > MAX_LENGTH) {
      appendSystemMessage(`Message must be ${MAX_LENGTH} characters or fewer.`);
      return;
    }

    setSending(true);
    try {
      const data = await postChatMessageApi(matchId, trimmed);
      setText('');
      nearBottomRef.current = true;
      if (data.message) {
        onMessageSent(data.message);
      }
      flashSentNotice();
    } catch (err) {
      if (err.status === 422) {
        appendSystemMessage(err.message || 'Message blocked by moderation.');
      } else if (err.status === 429) {
        appendSystemMessage('Slow down — max 5 messages per 10s.');
      } else {
        appendSystemMessage(err.message || 'Could not send message. Try again.');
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

      <div className="chat-body">
        <div
          className="chat-scroll"
          ref={listRef}
          onScroll={handleScroll}
          aria-live="polite"
          aria-relevant="additions"
        >
          {loading ? (
            <ChatSkeleton />
          ) : timeline.length === 0 ? (
            <div className="empty-state chat-empty">
              <p>No messages yet, say hi</p>
            </div>
          ) : (
            <ol className="chat-list">
              {timeline.map((msg, idx) => {
                if (msg.isSystem) {
                  return (
                    <li key={msg.id} className="chat-system-msg" role="alert">
                      {msg.text}
                    </li>
                  );
                }

                const isMine = Boolean(user && String(msg.userId) === String(user.id));
                const showName = shouldShowSenderName(timeline, idx, user?.id);
                const colorIdx = getSenderColorIndex(msg.userName);

                return (
                  <li
                    key={msg.id}
                    className={`chat-row ${isMine ? 'chat-row-mine' : 'chat-row-other'}`}
                  >
                    {showName && (
                      <span className={`chat-sender-name chat-name-c${colorIdx}`}>
                        {msg.userName}
                      </span>
                    )}
                    <div className={`chat-bubble ${isMine ? 'chat-bubble-mine' : 'chat-bubble-other'}`}>
                      <p className="chat-text">{msg.text}</p>
                    </div>
                    <time
                      className="chat-time"
                      dateTime={msg.createdAt ? String(msg.createdAt) : undefined}
                    >
                      {formatChatTime(msg.createdAt)}
                    </time>
                  </li>
                );
              })}
            </ol>
          )}
        </div>

        {hasUnreadBelow && (
          <button
            type="button"
            className="chat-new-btn"
            onClick={() => scrollToBottom('smooth')}
          >
            New messages ↓
          </button>
        )}
      </div>

      <div className="chat-footer">
        {sentNotice && (
          <div className="chat-sent-hint" role="status" aria-live="polite">
            {sentNotice}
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
