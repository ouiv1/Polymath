import { ChannelType, PermissionFlagsBits as Permissions } from 'discord.js';

// A member, channel or role can change between scheduling and delivery.
export async function resolveReminderChannel(guild, { channelId, ownerId, userId, roleId, imageUrl }) {
    if (!guild || !channelId || !ownerId) throw new RangeError('Choose a channel in this server.');
    if (userId && roleId) throw new RangeError('Choose either a user or a role to ping.');
    if (roleId === guild.id) throw new RangeError('Reminders cannot ping @everyone.');

    function checkLock() {
        if (guild.client?.isSecurityLocked?.(guild.id)) throw new RangeError('Polymath is locked by the server owner.');
    }
    checkLock();
    const [channel, owner, bot, recipient, role] = await Promise.all([
        guild.channels.fetch(channelId, { force: true }),
        guild.members.fetch({ user: ownerId, force: true }),
        guild.members.fetchMe({ force: true }),
        userId && userId !== ownerId ? guild.members.fetch({ user: userId, force: true }) : null,
        roleId ? guild.roles.fetch(roleId, { force: true }) : null,
    ]).catch(error => {
        if ([400, 403, 404].includes(error.status)) {
            throw new RangeError('The channel, member or role is unavailable. Check the reminder settings.');
        }
        throw error;
    });
    checkLock();

    if (channel?.guildId !== guild.id || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)
        || !channel.isSendable()) {
        throw new RangeError('Choose a text or announcement channel in this server.');
    }
    const creatorPermissions = owner && channel.permissionsFor(owner);
    const botPermissions = bot && channel.permissionsFor(bot);
    const send = [Permissions.ViewChannel, Permissions.SendMessages];
    if (!creatorPermissions?.has(send) || owner.pending || owner.isCommunicationDisabled?.()) {
        throw new RangeError('You need permission to send messages in that channel.');
    }
    if (!botPermissions?.has([...send, Permissions.EmbedLinks])) {
        throw new RangeError('I need View Channel, Send Messages and Embed Links in that channel.');
    }
    if (imageUrl && !creatorPermissions.has(Permissions.EmbedLinks)) {
        throw new RangeError('You need Embed Links in that channel to include an image.');
    }
    const bothCan = permission => creatorPermissions.has(permission) && botPermissions.has(permission);
    if (imageUrl?.startsWith('attachment://') && !bothCan(Permissions.AttachFiles)) {
        throw new RangeError('You and I both need Attach Files in that channel for an uploaded image.');
    }
    if (userId && userId !== ownerId && (!recipient || !channel.permissionsFor(recipient)?.has(Permissions.ViewChannel))) {
        throw new RangeError('Choose a member who can see that channel.');
    }
    if (roleId && !role) throw new RangeError('Choose an existing role in this server.');
    if (role && !role.mentionable && !bothCan(Permissions.MentionEveryone)) {
        throw new RangeError('You and I both need permission to mention that role in this channel.');
    }
    return channel;
}
