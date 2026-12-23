import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionsBitField } from 'discord.js';
import { inspectLogging, loggingReport, loggingHealth, recentAudit } from '../src/services/loggingHealth.js';

function fixture() {
  const guild = { id: 'secret-guild', channels: { cache: new Map() }, roles: { everyone: {} }, members: { me: {} } };
  const perms = new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks']);
  const channel = {
    guild, type: ChannelType.GuildText,
    permissionsFor: member => member === guild.members.me ? perms : new PermissionsBitField(),
  };
  guild.channels.cache.set('secret-channel', channel);
  const config = { logging: {
    enabled: true, channels: { audit: 'secret-channel' }, enabledEvents: { 'message.*': false },
    ignore: { users: ['secret-user'], channels: ['source'] },
  } };
  return { guild, channel, config, perms };
}

test('audit health reports unavailable destinations, disabled switches and missing permissions', () => {
  const { guild, config, perms } = fixture();
  assert.match(inspectLogging(guild, config).summary, /audit ready .*deletions 0\/2 · voice 3\/3/);
  perms.remove('EmbedLinks');
  assert.equal(inspectLogging(guild, config).destination, 'missing EmbedLinks');
  guild.channels.cache.clear();
  assert.equal(inspectLogging(guild, config).destination, 'unavailable');
  assert.match(inspectLogging(guild, {}).summary, /disabled · audit unset/);
});

test('history check counts only matching bot embeds and does not cache or expose posts', async () => {
  const { guild, channel, perms } = fixture();
  guild.members.me.id = 'bot';
  assert.equal(await recentAudit(guild, 'secret-channel'), 'History unavailable');
  perms.add('ReadMessageHistory');
  channel.messages = { fetch: async options => {
    assert.deepEqual(options, { limit: 50, cache: false });
    return new Map(['Joined voice channel', 'Bulk message deletion', 'Message deleted', 'secret', 'Message edited']
      .map((title, i) => [i, { author: { id: i === 2 ? 'other' : 'bot' }, embeds: [{ title }] }]));
  } };
  assert.equal(await recentAudit(guild, 'secret-channel'), 'Last 5 posts · voice logs 1 · deletion logs 1 · edit logs 1');
});

test('private check identifies filters and the hosting summary excludes account and destination IDs', async () => {
  const { guild, channel, config } = fixture();
  const interaction = { guild, channel, channelId: 'source', user: { id: 'secret-user' } };
  assert.match(loggingReport(interaction, config), /Your account.*ignore list.*This channel.*ignore list/s);
  interaction.channelId = 'secret-channel';
  assert.match(loggingReport(interaction, config), /inside the audit channel/);
  const summary = await loggingHealth({
    guilds: { cache: new Map([[guild.id, guild]]) }, listenerCount: () => 1,
    db: { get: async () => config },
  });
  assert.match(summary, /Handlers loaded.*audit ready.*ignored users 1/);
  assert.doesNotMatch(summary, /secret/);
});
