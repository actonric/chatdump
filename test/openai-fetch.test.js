const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

// Load the ChatGPT provider with a fake request module, to see which chats it fetches.
const fetched = [];
const listed = [];
let revivedAt = new Date(Date.now() - 2 * 86400000).toISOString();
const created = new Date(Date.now() - 86400000).toISOString();
const requestPath = path.join(__dirname, '../src/providers/request.js');
const sleepPath = path.join(__dirname, '../src/sleep.js');
require.cache[requestPath] = {
  id: requestPath,
  filename: requestPath,
  loaded: true,
  exports: {
    ...require('../src/providers/request'),
    makeRequest: async (url) => {
      if (url.endsWith('/api/auth/session')) return { accessToken: 'tok' };
      if (url.includes('/backend-api/conversations?')) {
        listed.push(url);
        if (url.includes('is_archived=true')) {
          return {
            items: [
              { id: 'archived', create_time: created, update_time: '2026-12-01T00:00:05.000000Z' },
              {
                id: 'old-archived',
                create_time: '2024-01-01T00:00:00Z',
                update_time: '2024-01-02T00:00:00Z',
              },
            ],
          };
        }
        return {
          items: [
            { id: 'live', create_time: created, update_time: '2026-12-01T00:00:00.850867Z' },
            { id: 'revived', create_time: '2024-01-01T00:00:00Z', update_time: revivedAt },
            {
              id: 'old-live',
              create_time: '2024-01-01T00:00:00Z',
              update_time: '2024-01-02T00:00:00Z',
            },
          ],
        };
      }
      const id = url.split('/').pop();
      fetched.push(id);
      // The chat's own update time is a little later than the listing's, as ChatGPT reports it.
      return {
        id,
        mapping: {},
        create_time: created,
        update_time: Date.parse('2026-12-01T00:00:02Z') / 1000,
      };
    },
  },
};
require.cache[sleepPath] = {
  id: sleepPath,
  filename: sleepPath,
  loaded: true,
  exports: { sleep: async () => {} },
};
const openai = require('../src/providers/openai');

test('archived chats of any age are fetched, and a fetched chat is not fetched again next sync', async () => {
  const timestamps = {};
  await openai.fetchConversations({}, timestamps, null, async () => {}, { sinceDays: 90 });
  // Archived chats are fetched whatever their age; other chats only when started or used in the window.
  assert.deepEqual(fetched.sort(), ['archived', 'live', 'old-archived', 'revived']);
  assert.ok(listed.some((u) => u.includes('is_archived=true')));

  fetched.length = 0;
  await openai.fetchConversations({}, timestamps, null, async () => {}, { sinceDays: 90 });
  assert.deepEqual(fetched, []);

  revivedAt = new Date(Date.now() - 86400000).toISOString();
  await openai.fetchConversations({}, timestamps, null, async () => {}, { sinceDays: 90 });
  assert.deepEqual(fetched, ['revived']);
});
