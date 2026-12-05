// ChatGPT data that is not a chat: saved memories and custom instructions, under <account>/memory/.
// Takes the request function as its first argument so a test can stand in for chatgpt.com.
const fs = require('node:fs');
const nodePath = require('node:path');
const { atomicWriteFileSync } = require('../atomic-write');
const { sanitizeAccountKey } = require('../path-utils');
const { shouldRethrowProviderError } = require('./request');

const BASE = 'https://chatgpt.com';

function writeIfChanged(file, text) {
  const buf = Buffer.from(text, 'utf8');
  if (fs.existsSync(file) && fs.readFileSync(file).equals(buf)) return false;
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  atomicWriteFileSync(file, buf);
  return true;
}

function memoriesMarkdown(data) {
  const items = Array.isArray(data?.memories) ? data.memories : [];
  const out = ['# ChatGPT saved memories', ''];
  for (const m of items) {
    const text = String(m?.content ?? m?.text ?? '').trim();
    if (!text) continue;
    const when = m.updated_at || m.created_timestamp || m.created_at || '';
    out.push(`- ${text.replace(/\n+/g, ' ')}${when ? ` *(${when})*` : ''}`);
  }
  if (out.length === 2) out.push('No saved memories.');
  return `${out.join('\n')}\n`;
}

const INSTRUCTION_FIELDS = [
  ['name', 'What ChatGPT should call you'],
  ['role', 'Your occupation'],
  ['about_user_message', 'What ChatGPT should know about you'],
  ['traits_model_message', 'Traits ChatGPT should have'],
  ['about_model_message', 'How ChatGPT should respond'],
  ['other_user_message', 'Anything else'],
];

function instructionsMarkdown(data) {
  const out = ['# ChatGPT custom instructions', ''];
  if (typeof data?.enabled === 'boolean') out.push(`Enabled: ${data.enabled ? 'yes' : 'no'}`, '');
  for (const [key, label] of INSTRUCTION_FIELDS) {
    const text = typeof data?.[key] === 'string' ? data[key].trim() : '';
    if (text) out.push(`## ${label}`, '', text, '');
  }
  if (out.length <= 4) out.push('No custom instructions set.', '');
  return `${out.join('\n').trimEnd()}\n`;
}

async function backupChatgptMemory(request, ses, options = {}) {
  const { vaultPath, accountKey, signal, getToken } = options;
  const result = { saved: 0, written: 0, skipped: [] };
  const token = await getToken(ses, { signal });
  if (!token) throw new Error('AUTH_EXPIRED');
  const headers = { Authorization: `Bearer ${token}` };
  const dir = nodePath.join(vaultPath, 'chatgpt', sanitizeAccountKey(accountKey), 'memory');
  const parts = [
    ['memories', '/backend-api/memories?include_memory_entries=true', memoriesMarkdown],
    ['custom-instructions', '/backend-api/user_system_messages', instructionsMarkdown],
  ];
  for (const [name, path, render] of parts) {
    try {
      const data = await request(`${BASE}${path}`, ses, headers, { signal });
      result.saved++;
      if (writeIfChanged(nodePath.join(dir, `${name}.md`), render(data))) result.written++;
      if (
        writeIfChanged(nodePath.join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`)
      ) {
        result.written++;
      }
    } catch (e) {
      if (shouldRethrowProviderError(e, signal)) throw e;
      result.skipped.push(`${name}: ${e.message}`);
    }
  }
  return result;
}

module.exports = { backupChatgptMemory, _test: { memoriesMarkdown, instructionsMarkdown } };
