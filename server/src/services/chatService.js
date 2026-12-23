import { EventEmitter } from 'node:events';
import { Match } from '../models/Match.js';
import { ChatMessage, toPublicChatMessage } from '../models/ChatMessage.js';
import { moderateText } from './moderationService.js';

export const MAX_CHAT_LENGTH = 200;
export const RATE_LIMIT_MAX = 5;
export const RATE_LIMIT_WINDOW_MS = 10_000;
export const CHAT_HISTORY_LIMIT = 50;

export const chatEvents = new EventEmitter();

export function escapeHtml(input) {
  return String(input)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function createRateLimiter({
  max = RATE_LIMIT_MAX,
  windowMs = RATE_LIMIT_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  const hits = new Map(); // userId -> number[]

  return {
    check(userId) {
      const currentTime = now();
      const cutoff = currentTime - windowMs;
      const key = String(userId);
      const timestamps = (hits.get(key) || []).filter((ts) => ts > cutoff);

      if (timestamps.length >= max) {
        hits.set(key, timestamps);
        const retryAfterMs = Math.max(100, windowMs - (currentTime - timestamps[0]));
        return { allowed: false, retryAfterMs };
      }

      timestamps.push(currentTime);
      hits.set(key, timestamps);
      return { allowed: true, retryAfterMs: 0 };
    },
    reset() {
      hits.clear();
    },
  };
}

const localChatRateLimiter = createRateLimiter();
export const defaultChatRateLimiter = localChatRateLimiter;
let activeChatRateLimiter = localChatRateLimiter;

export function setDefaultChatRateLimiter(limiter) {
  activeChatRateLimiter = limiter || localChatRateLimiter;
}

export function resetDefaultChatRateLimiter() {
  activeChatRateLimiter = localChatRateLimiter;
  localChatRateLimiter.reset();
}

function makeHttpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

export async function getRecentChatMessages(matchId, limit = CHAT_HISTORY_LIMIT) {
  const match = await Match.findById(matchId).lean();
  if (!match) {
    throw makeHttpError(404, 'Match not found');
  }

  const docs = await ChatMessage.find({ matchId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  return docs.reverse().map(toPublicChatMessage);
}

export async function postChatMessage({
  matchId,
  user,
  text,
  rateLimiter = activeChatRateLimiter,
  moderator = moderateText,
}) {
  if (typeof text !== 'string') {
    throw makeHttpError(400, 'text must be a string');
  }

  const trimmed = text.trim();
  if (!trimmed) {
    throw makeHttpError(400, 'Message cannot be empty');
  }
  if (trimmed.length > MAX_CHAT_LENGTH) {
    throw makeHttpError(400, `Message must be ${MAX_CHAT_LENGTH} characters or fewer`);
  }

  const match = await Match.findById(matchId).lean();
  if (!match) {
    throw makeHttpError(404, 'Match not found');
  }

  // Enforce rate limit BEFORE moderation so blocked spam never burns LLM quota.
  const limit = await rateLimiter.check(user.id);
  if (!limit.allowed) {
    throw makeHttpError(429, 'Rate limit exceeded: max 5 messages per 10 seconds.', {
      retryAfterSeconds: Math.ceil(limit.retryAfterMs / 1000),
    });
  }

  // Moderate BEFORE saving or broadcasting.
  const modResult = await moderator(trimmed);
  if (!modResult || !modResult.allowed) {
    throw makeHttpError(
      422,
      modResult?.reason || 'Message blocked by moderation.'
    );
  }

  const safeText = escapeHtml(trimmed);
  const created = await ChatMessage.create({
    matchId,
    userId: user.id,
    userName: user.name,
    text: safeText,
  });

  const publicMessage = toPublicChatMessage(created);
  chatEvents.emit('message', publicMessage);

  return publicMessage;
}
