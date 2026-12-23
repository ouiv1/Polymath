import { InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { EVENT_TYPES, logEvent } from '../../services/loggingService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';

const filters = {
  bots: message => message.author?.bot === true,
  members: message => message.author?.bot === false,
  images: message => [...message.attachments.values()].some(file =>
    file.contentType?.startsWith('image/') || /\.(png|webp|jpe?g|gif|avif)$/i.test(file.name)),
  attachments: message => message.attachments.size > 0,
  links: message => /https?:\/\/\S+/i.test(message.content),
};

function messageId(input, guildId, channelId) {
  if (/^\d{17,20}$/.test(input)) return input;
  const link = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d{17,20})\/?(?:\?[^\s]*)?$/i.exec(input);
  return link && link[1] === guildId && link[2] === channelId ? link[3] : null;
}

function authorized(interaction, client) {
  const { channel, guild, member } = interaction;
  const required = ['ViewChannel', 'ReadMessageHistory', 'ManageMessages'];
  return guild && member && guild.members.me && channel?.messages &&
    !client.isSecurityLocked?.(guild.id) && [member, guild.members.me].every(who =>
      channel.permissionsFor(who)?.has(required));
}

export default {
  data: new SlashCommandBuilder()
    .setName('purge')
    .setDescription('Delete one message by ID or link, or remove matching recent messages. Pinned posts are skipped.')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addIntegerOption(o => o.setName('amount').setMinValue(1).setMaxValue(100)
      .setDescription('Maximum matches to delete among the latest 100 messages, less than 14 days old'))
    .addStringOption(o => o.setName('message').setDescription('One message ID or link from this channel instead of an amount'))
    .addUserOption(o => o.setName('user').setDescription('Only messages by this member or bot'))
    .addStringOption(o => o.setName('type').setDescription('Limit recent messages by type').addChoices(
      { name: 'Bots', value: 'bots' }, { name: 'Members', value: 'members' },
      { name: 'Image uploads', value: 'images' }, { name: 'Attachments', value: 'attachments' },
      { name: 'Links', value: 'links' }))
    .addStringOption(o => o.setName('contains').setDescription('Only messages containing this text, ignoring case'))
    .addBooleanOption(o => o.setName('preview').setDescription('Count matches and show up to five links without deleting anything')),
  category: 'Moderation',
  abuseProtection: { maxAttempts: 5, windowMs: 60_000 },

  async execute(interaction, config, client) {
    if (!await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return;
    const reply = content => InteractionHelper.safeEditReply(interaction, { content, allowedMentions: { parse: [] } });
    const { guild, channel, options } = interaction;
    if (!authorized(interaction, client)) {
      return reply('You and Polymath need View Channel, Read Message History and Manage Messages here.');
    }

    const amount = options.getInteger('amount');
    const input = options.getString('message');
    const target = options.getUser('user');
    const type = options.getString('type');
    const contains = options.getString('contains')?.trim().toLowerCase();
    const preview = options.getBoolean('preview');
    if (input != null && (amount != null || target || type || contains != null)) {
      return reply('Use message by itself, or use amount with optional filters.');
    }
    if (input == null && (!Number.isInteger(amount) || amount < 1 || amount > 100)) {
      return reply('Provide a message ID or link, or an amount from 1 to 100.');
    }
    if (contains === '' || (type && !Object.hasOwn(filters, type))) return reply('Choose a valid filter.');

    let count;
    let id;
    try {
      let selected;
      if (input != null) {
        id = messageId(input.trim(), guild.id, channel.id);
        if (!id) return reply('Use a message ID or Discord message link from this channel.');
        const message = await channel.messages.fetch({ message: id, force: true });
        if (message?.id !== id || (message.channelId && message.channelId !== channel.id)) {
          return reply('Message not found in this channel.');
        }
        if (message.pinned || message.deletable === false) return reply('That message is pinned or cannot be deleted.');
        selected = [message];
      } else {
        const recent = await channel.messages.fetch({ limit: 100 });
        const cutoff = Date.now() - 14 * 86400000;
        selected = [...recent.values()].filter(message =>
          !message.pinned && message.deletable !== false && message.createdTimestamp > cutoff &&
          message.id !== interaction.id && (!target || target.id === message.author?.id) &&
          (!type || filters[type](message)) && (!contains || message.content?.toLowerCase().includes(contains))
        ).sort((a, b) => b.createdTimestamp - a.createdTimestamp).slice(0, amount);
      }
      if (!selected.length) return reply('No eligible messages matched in the latest 100. Pinned and older messages are skipped.');
      if (preview) {
        const links = selected.slice(0, 5).map(m => `<https://discord.com/channels/${guild.id}/${channel.id}/${m.id}>`);
        return reply([`Preview · ${selected.length} matched. Nothing was deleted.`, ...links].join('\n'));
      }
      if (!authorized(interaction, client)) return reply('Permissions changed or the server was locked. Nothing was deleted.');
      if (id) {
        await selected[0].delete();
        count = 1;
      } else {
        count = (await channel.bulkDelete(selected, true)).size;
      }
    } catch (error) {
      logger.warn('Purge failed', { guildId: guild.id, channelId: channel.id, errorCode: error.code });
      return reply(error.code === 10008 ? 'Message not found in this channel.' : 'Could not complete the purge. Check channel permissions and message availability.');
    }
    if (count) await logEvent({
      client, guildId: guild.id, eventType: EVENT_TYPES.MODERATION_PURGE,
      data: {
        title: 'Messages purged', channelId: channel.id, userId: interaction.user.id,
        lines: [
          `**Moderator** <@${interaction.user.id}> (\`${interaction.user.id}\`)`,
          `**Channel** <#${channel.id}>`, `**Deleted** ${count}`,
          id && `**Message ID** \`${id}\``, type && `**Type** ${type}`,
        ].filter(Boolean),
      },
    });
    return reply(`Deleted ${count} message${count === 1 ? '' : 's'} in <#${channel.id}>.`);
  },
};
