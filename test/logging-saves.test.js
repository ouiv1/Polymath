import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, MessageFlags, PermissionsBitField } from 'discord.js';
import buttons, { handleLoggingMenuSelect } from '../src/handlers/loggingButtons.js';
import logChannel from '../src/commands/Logging/modules/logging_channel.js';
import { logger } from '../src/utils/logger.js';

function fixture(t, fail = false) {
  if (fail) t.mock.method(logger, 'error', () => {});
  const state = { logging: { enabled: true, enabledEvents: {}, channels: { audit: 'old' } } };
  const channel = { id: 'new', type: ChannelType.GuildText, permissionsFor: () => new PermissionsBitField(['Administrator']) };
  const client = { db: {
    get: async () => structuredClone(state),
    set: async (_, updated) => {
      if (fail) return false;
      state.logging = structuredClone(updated.logging);
      return true;
    },
  } };
  const replies = [];
  const interaction = {
    client, guildId: 'guild', user: { id: 'user' }, id: 'interaction',
    guild: { name: 'Example', members: { me: {} }, channels: { cache: new Map([[channel.id, channel]]) } },
    member: { permissions: new PermissionsBitField(['ManageGuild']) },
    message: { embeds: [{ title: '📋 Event Categories' }] },
    async deferReply({ flags }) { this.deferred = true; this.flags = flags; },
    reply: payload => replies.push(payload),
    editReply: payload => replies.push(payload),
    update: payload => replies.push(payload),
    async showModal(modal) { this.modal = modal.toJSON(); },
    async awaitModalSubmit() {
      return { fields: { getField: () => ({ values: [channel.id] }) }, reply: this.reply };
    },
  };
  const toggle = type => buttons.execute({ ...interaction, customId: 'log_dash_toggle:' + type });
  return { interaction, channel, replies, state, toggle };
}

test('channel command reports failed writes for both setting and clearing', async t => {
  for (const disable of [false, true]) {
    const { interaction, channel, replies } = fixture(t, true);
    interaction.options = { getString: () => 'audit', getBoolean: () => disable, getChannel: () => channel };
    await logChannel.execute(interaction, {}, interaction.client);
    assert.equal(interaction.flags, MessageFlags.Ephemeral);
    assert.match(replies[0].content, /couldn’t save/);
    assert.equal(replies[0].embeds, undefined);
  }
});

test('dashboard reports failed channel, filter and toggle writes privately', async t => {
  const { interaction, replies, toggle } = fixture(t, true);
  for (const value of ['set:audit', 'clear:audit']) {
    interaction.values = [value];
    await handleLoggingMenuSelect(interaction);
  }
  assert.deepEqual(interaction.modal.components[0].component.channel_types, [ChannelType.GuildText]);
  interaction.customId = 'log_dash_add_filter:channel';
  await buttons.execute(interaction);
  assert.ok(interaction.modal.components[0].component.channel_types.includes(ChannelType.GuildVoice));
  for (const type of ['audit_enabled', 'all', 'voice.*']) await toggle(type);
  assert.equal(replies.length, 6);
  for (const reply of replies) {
    assert.equal(reply.flags, MessageFlags.Ephemeral);
    assert.match(reply.content, /couldn’t save/);
  }
});

test('category buttons follow the displayed state and restore disabled events', async t => {
  const { state, toggle, replies } = fixture(t);
  state.logging.enabledEvents = { 'voice.join': false, 'voice.leave': false, 'voice.move': false };
  await toggle('voice.*');
  assert.equal(state.logging.enabledEvents['voice.join'], true);
  await toggle('all');
  assert.ok(Object.values(state.logging.enabledEvents).every(v => !v));
  await toggle('all');
  assert.ok(Object.values(state.logging.enabledEvents).every(Boolean));
  state.logging.enabled = false;
  await toggle('all');
  assert.match(replies.at(-1).content, /Audit Logging/);
  assert.ok(Object.values(state.logging.enabledEvents).every(Boolean));
});
