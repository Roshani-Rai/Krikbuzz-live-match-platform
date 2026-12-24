export const SENDER_COLOR_COUNT = 8;
export const NEAR_BOTTOM_THRESHOLD_PX = 60;

/**
 * Returns a stable palette index (0..7) derived from a fan's name.
 */
export function getSenderColorIndex(name = '') {
  const str = String(name || '').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }
  return hash % SENDER_COLOR_COUNT;
}

/**
 * Returns true if the message at `index` should show the sender name above its bubble.
 * - Never shown for the logged-in user's own messages.
 * - Never shown for system messages.
 * - Grouped so consecutive messages from the same sender show the name only once.
 */
export function shouldShowSenderName(items, index, currentUserId) {
  const item = items?.[index];
  if (!item || item.isSystem) return false;
  if (currentUserId && String(item.userId) === String(currentUserId)) return false;

  const prev = index > 0 ? items[index - 1] : null;
  if (!prev || prev.isSystem) return true;

  return String(prev.userId || '') !== String(item.userId || '');
}

/**
 * Returns true if the scroll container is close enough to the bottom to auto-scroll.
 */
export function isNearBottom({ scrollHeight = 0, scrollTop = 0, clientHeight = 0 } = {}, threshold = NEAR_BOTTOM_THRESHOLD_PX) {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/**
 * Formats a timestamp into HH:MM.
 */
export function formatChatTime(value) {
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '';
  }
}
