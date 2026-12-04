const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

// Load the Claude provider with a fake request module, to see which conversations it asks claude.ai for.
const calls = [];
const requestPath = path.join(__dirname, '../src/providers/request.js');
const sleepPath = path.join(__dirname, '../src/sleep.js');
require.cache[requestPath] = {
  id: requestPath,
  filename: requestPath,
  loaded: true,
  exports: {
    shouldRethrowProviderError: () => true,
    makeRequest: async (url) => {
      calls.push(url);
      if (url.endsWith('/api/organizations')) return [{ uuid: 'org' }];
      if (url.endsWith('/chat_conversations')) {
        return [
          { uuid: 'old', updated_at: 'T1' },
          { uuid: 'current', updated_at: 'T2' },
          { uuid: 'new', updated_at: 'T3' },
        ];
      }
      return { uuid: url.split('/').pop().split('?')[0] };
    },
  },
};
require.cache[sleepPath] = {
  id: sleepPath,
  filename: sleepPath,
  loaded: true,
  exports: { sleep: async () => {} },
};
const claude = require('../src/providers/claude');

test('chats saved before full-content fetching are fetched once more, with full content', async () => {
  const { fetchStamp } = claude._test;
  const timestamps = { old: 'T1', current: fetchStamp({ updated_at: 'T2' }) };
  const got = [];
  await claude.fetchConversations({}, timestamps, null, async (c) => got.push(c.uuid));

  assert.deepEqual(got, ['old', 'new']);
  const fetched = calls.filter((u) => u.includes('/chat_conversations/'));
  for (const url of fetched) {
    assert.match(url, /\?tree=True&rendering_mode=messages&render_all_tools=true$/);
  }
  assert.equal(timestamps.old, fetchStamp({ updated_at: 'T1' }));
  assert.equal(timestamps.new, fetchStamp({ updated_at: 'T3' }));
});
