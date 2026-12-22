import { PermissionFlagsBits as Permissions, SlashCommandBuilder } from 'discord.js';
import { createEmbed } from '../../../utils/embeds.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { getGuard, updateGuard } from '../../../services/moderation/guardService.js';
import {
  EVENT_TYPES, isEventEnabled, logEvent, resolveLogChannel,
} from '../../../services/loggingService.js';

const data = new SlashCommandBuilder()
  .setName('guard')
  .setDescription('Manage spam and join protection or check an account.')
  .setDefaultMemberPermissions(Permissions.ManageGuild)
  .addSubcommand(sub => sub.setName('status').setDescription('Review automatic moderation and join protection.'))
  .addSubcommand(sub => sub.setName('identify').setDescription('Check Discord’s bot flag and account age.')
    .addUserOption(opt => opt.setName('target').setDescription('Account to check').setRequired(true)))
  .addSubcommand(sub => sub.setName('setup').setDescription('Change only the settings you specify.')
    .addStringOption(opt => opt.setName('automod').setDescription('Message bursts and mass mentions').addChoices(
      { name: 'Off', value: 'off' }, { name: 'Log only', value: 'log' },
      { name: 'Delete flagged messages and log', value: 'delete' },
    ))
    .addStringOption(opt => opt.setName('raid').setDescription('Join surges').addChoices(
      { name: 'Off', value: 'off' }, { name: 'Log only', value: 'log' },
      { name: '5-minute timeout for new arrivals with accounts under 24 hours old', value: 'timeout' },
    ))
    .addBooleanOption(opt => opt.setName('botalerts').setDescription('Include a permissions summary when a Discord bot joins'))
    .addIntegerOption(opt => opt.setName('messages').setDescription('Messages by one account in 5 seconds (default 6)')
      .setMinValue(4).setMaxValue(30))
    .addIntegerOption(opt => opt.setName('mentions').setDescription('Distinct user and role mentions per message (default 5)')
      .setMinValue(3).setMaxValue(50))
    .addIntegerOption(opt => opt.setName('joins').setDescription('Distinct joins in 30 seconds (default 8)')
      .setMinValue(4).setMaxValue(100)));

function summary(rules) {
  return [
    `**Messages • ${rules.automod}**\n${rules.messages} messages from one account in 5 seconds, or ${rules.mentions} distinct user and role mentions in one message.`,
    `**Joins • ${rules.raid}**\n${rules.joins} distinct joins in 30 seconds. In timeout mode, arrivals at or above the threshold receive a 5-minute timeout only if their account is under 24 hours old.`,
    `**Bot installation alerts • ${rules.botalerts ? 'on' : 'off'}**\nBots, server owners and members with moderation permissions are exempt from enforcement.`,
  ].join('\n\n');
}

function setupPermissionError(changes, member, bot) {
  if (changes.automod === 'delete' || changes.messages || changes.mentions) {
    if (!member.permissions.has(Permissions.ManageMessages)) return 'You need Manage Messages to change message enforcement.';
    if (changes.automod === 'delete' && !bot?.permissions.has(Permissions.ManageMessages)) {
      return 'Give Polymath Manage Messages to enable automatic deletion.';
    }
  }
  if (changes.raid === 'timeout' || changes.joins) {
    if (!member.permissions.has(Permissions.ModerateMembers)) return 'You need Moderate Members to change join enforcement.';
    if (changes.raid === 'timeout' && !bot?.permissions.has(Permissions.ModerateMembers)) {
      return 'Give Polymath Moderate Members to enable automatic timeouts.';
    }
  }
}

export default {
  data,
  category: 'moderation',
  async execute(interaction, config) {
    if (!await InteractionHelper.ensureReady(interaction)) return;
    const { member, guild, options } = interaction;
    const reply = (title, description) => InteractionHelper.safeEditReply(interaction, {
      embeds: [createEmbed({ title, description })], allowedMentions: { parse: [] },
    });
    if (!guild || !member?.permissions?.has?.(Permissions.ManageGuild)) {
      return reply('Guard', 'You need Manage Server to use this command.');
    }
    const action = options.getSubcommand();
    if (action === 'identify') {
      const user = options.getUser('target', true);
      const type = user.bot ? 'Bot' : user.system ? 'Discord system account' : 'Standard account';
      return reply(type, `<@${user.id}> • \`${user.id}\`\nCreated <t:${Math.floor(user.createdTimestamp / 1000)}:R>\nDiscord’s account type does not establish who controls an account.`);
    }
    let rules;
    let title = 'Guard settings';
    if (action === 'setup') {
      const changes = {};
      for (const key of ['automod', 'raid', 'botalerts', 'messages', 'mentions', 'joins']) {
        const value = options.get(key)?.value;
        if (value != null) changes[key] = value;
      }
      if (!Object.keys(changes).length) return reply('Guard', 'Choose at least one setting to change.');
      const problem = setupPermissionError(changes, member, guild.members.me);
      if (problem) return reply('Guard settings unchanged', problem);
      rules = await updateGuard(guild, changes);
      title = 'Guard settings updated';
      await logEvent({
        client: guild.client, guildId: guild.id, eventType: EVENT_TYPES.MODERATION_CONFIG,
        data: { title, description: `Updated by <@${member.id}>\n\n${summary(rules)}`, userId: member.id },
      });
    } else {
      rules = await getGuard(guild);
    }

    const channel = resolveLogChannel(config, 'audit');
    const logging = channel && isEventEnabled(config, EVENT_TYPES.MODERATION_GUARD)
      ? `Guard alerts go to <#${channel}>.`
      : 'Guard alerts are off. Enable audit logging and moderation events to receive alerts.';
    const storage = guild.client.db.isDegraded?.() ? '\nPostgreSQL is offline. Settings will reset on restart.' : '';
    const lockdown = await guild.client.isSecurityLocked?.(guild.id)
      ? '\nLockdown is active. Automatic deletion and timeouts are suspended.' : '';
    return reply(title, `${summary(rules)}\n\n${logging}${storage}${lockdown}`);
  },
};
