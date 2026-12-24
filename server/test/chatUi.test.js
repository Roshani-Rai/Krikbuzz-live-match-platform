import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SENDER_COLOR_COUNT,
  formatChatTime,
  getSenderColorIndex,
  isNearBottom,
  shouldShowSenderName,
} from '../../client/src/utils/chatUi.js';

describe('Fan chat UI helpers', () => {
  it('assigns stable color indices derived from sender name', () => {
    const a1 = getSenderColorIndex('Roshani');
    const a2 = getSenderColorIndex('roshani ');
    assert.equal(a1, a2);
    assert.ok(a1 >= 0 && a1 < SENDER_COLOR_COUNT);
    assert.ok(Number.isInteger(getSenderColorIndex('')));
  });

  it('groups consecutive messages from the same sender and hides own/system sender names', () => {
    const items = [
      { id: '1', userId: 'u2', userName: 'Asha' },
      { id: '2', userId: 'u2', userName: 'Asha' },
      { id: '3', isSystem: true, text: 'Slow down' },
      { id: '4', userId: 'u2', userName: 'Asha' },
      { id: '5', userId: 'u1', userName: 'Me' },
      { id: '6', userId: 'u3', userName: 'Ravi' },
    ];

    assert.equal(shouldShowSenderName(items, 0, 'u1'), true);
    assert.equal(shouldShowSenderName(items, 1, 'u1'), false);
    assert.equal(shouldShowSenderName(items, 2, 'u1'), false);
    assert.equal(shouldShowSenderName(items, 3, 'u1'), true); // after system msg
    assert.equal(shouldShowSenderName(items, 4, 'u1'), false); // own msg
    assert.equal(shouldShowSenderName(items, 5, 'u1'), true);
  });

  it('detects when chat scroll container is near the bottom', () => {
    assert.equal(isNearBottom({ scrollHeight: 500, scrollTop: 260, clientHeight: 200 }), true);
    assert.equal(isNearBottom({ scrollHeight: 500, scrollTop: 240, clientHeight: 200 }), true);
    assert.equal(isNearBottom({ scrollHeight: 500, scrollTop: 100, clientHeight: 200 }), false);
  });

  it('formats valid timestamps as HH:MM and handles invalid input safely', () => {
    assert.match(formatChatTime('2026-12-25T14:05:00.000Z'), /^\d{2}:\d{2}$/);
    assert.equal(formatChatTime('not-a-date'), '');
  });
});
