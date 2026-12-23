import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionsBitField } from 'discord.js';
import { inspectLogging, loggingReport, loggingHealth } from '../src/services/loggingHealth.js';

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
