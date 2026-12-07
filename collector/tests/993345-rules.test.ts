import test from 'node:test';
import assert from 'node:assert/strict';
import { NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS, NINE_NINE_THREE_THREE_FOUR_FIVE_FORUM_CHANNELS, NINE_NINE_THREE_THREE_FOUR_FIVE_HOSTS } from '../src/parsing/993345-rules.js';

test('993345 registry contains seven bounded current-issue channels', () => {
  assert.equal(NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS.length, 7);
  assert.ok(NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS.every((channel) => channel.requireCurrentIssue && channel.maxPages <= 3 && channel.articleLimit === 1));
  assert.ok(NINE_NINE_THREE_THREE_FOUR_FIVE_HOSTS.includes('xamtu.49tu.vip'));
  assert.equal(NINE_NINE_THREE_THREE_FOUR_FIVE_FORUM_CHANNELS.length, 3);
  assert.equal(NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS.find((channel) => channel.key === 'expert-posts')?.relatedListUrls?.length, 1);
});
