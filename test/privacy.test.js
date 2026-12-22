import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChannelType } from 'discord.js';
import { auditExcerpt, sanitizeLogInfo } from '../src/utils/logPrivacy.js';

// Exercise the real formatter and audit handlers in a file-free test process.
process.env.LOG_TO_FILE = 'false';
process.env.LOG_LEVEL = 'error';
const { logger } = await import('../src/utils/logger.js');
const { default: onDelete } = await import('../src/events/messageDelete.js');
const { default: onUpdate } = await import('../src/events/messageUpdate.js');

function setEnv(t, name, value) {
  const previous = process.env[name];
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('file logging, exception files and rejection files are opt-in', () => {
  assert.deepEqual(logger.transports.map(item => item.name), ['console']);
  assert.equal(logger.exceptions.handlers.size, 0);
  assert.equal(logger.rejections.handlers.size, 0);
});

test('console and file records omit secrets, request data, stacks and process state', t => {
  setEnv(t, 'ALERTS_WEBHOOK_SECRET', 'example-private-value');
  const record = logger.format.transform({
    level: 'warn', message: 'Request stopped example-private-value Bearer fake-token https://example.org/raw?api_key=abc',
    event: 'test.format', guildId: '123456789012345678', code: 'API_FAILURE',
    request: { headers: { cookie: 'private-cookie' }, body: { arbitrary: 'request-data' } },
    payload: 'private-payload', authorization: 'test-auth', password: 'private-password',
    stack: 'private-stack', process: { argv: ['private-arguments'] },
    [Symbol.for('splat')]: [{ body: 'secret-body' }],
  });
  const file = record[Symbol.for('message')];
  const consoleLine = logger.transports[0].format.transform({ ...record })[Symbol.for('message')];
  for (const output of [file, consoleLine]) {
    assert.match(output, /Request stopped/);
    assert.match(output, /API_FAILURE/);
    assert.doesNotMatch(output, /private-|fake-token|example\.org|test-auth|secret-body|request-data/);
  }
  assert.equal(JSON.parse(file).guildId, '123456789012345678');
  assert.equal(record[Symbol.for('splat')], undefined);
});

test('inline credentials, exception details and secondary message payloads are suppressed', () => {
  const samples = [
    { message: 'bad postgres://user:secret@example.org/db' },
    { message: 'Bad input {"unrelated":"secret"}' },
    { message: 'Authorization: Basic secret' },
    { message: 'provider client_secret=secret' },
    { message: 'error in /webhooks/1234/secret' },
    { message: 'uncaught exception secret', exception: true },
    { message: 'unhandled rejection secret', rejection: true },
    { message: 'Request failed secret', [Symbol.for('splat')]: [{ message: 'secret' }] },
    { message: { arbitrary: 'secret' } },
  ];
  for (const sample of samples) {
    const result = sanitizeLogInfo({ level: 'error', ...sample });
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }
});

function auditFixture() {
  const sent = [];
  const destination = {
    type: ChannelType.GuildText, permissionsFor: () => ({ has: () => true }),
    send: options => sent.push(options),
  };
  const auditId = '123456789012345679';
  const guild = {
    id: '123456789012345678', name: 'Example', iconURL: () => null, members: { me: {} },
    channels: { cache: new Map([[auditId, destination]]) },
  };
  const config = { logging: { enabled: true, channels: { audit: auditId } } };
  const client = {
    guilds: { cache: new Map([[guild.id, guild]]) },
    db: { get: async key => key.endsWith(':config') ? config : null },
  };
  const message = {
    guild, client, id: '123456789012345680', createdTimestamp: Date.now(),
    channel: { id: '123456789012345681', name: 'general', toString: () => '#general' },
    author: { id: '123456789012345682', toString: () => 'test-author' },
    attachments: new Map([['file', { name: 'private-file' }]]),
    content: 'original text',
  };
  return { message, sent };
}

test('Discord edit and deletion audits retain metadata only by default', async t => {
  setEnv(t, 'LOG_MESSAGE_CONTENT', undefined);
  const { message, sent } = auditFixture();
  await onDelete.execute(message);
  await onUpdate.execute(message, { ...message, content: 'edited text' });
  assert.equal(sent.length, 2);
  for (const payload of sent) {
    const output = JSON.stringify(payload);
    assert.match(output, /test-author/);
    assert.match(output, /123456789012345680/);
    assert.doesNotMatch(output, /original text|edited text|Attachments|private-file|Before|After/);
  }
});

test('opted-in excerpts are bounded, redact secrets and never copy files', async t => {
  setEnv(t, 'LOG_MESSAGE_CONTENT', 'true');
  const { message, sent } = auditFixture();
  await onDelete.execute(message);
  await onUpdate.execute(message, { ...message, content: 'edited text Bearer private-token' });
  assert.equal(sent.length, 2);
  const output = JSON.stringify(sent);
  assert.match(output, /original text/);
  assert.match(output, /edited text/);
  assert.match(output, /Attachments/);
  assert.doesNotMatch(output, /private-file|private-token/);
  assert.equal(auditExcerpt('a'.repeat(1000), 512).length, 512);
});
