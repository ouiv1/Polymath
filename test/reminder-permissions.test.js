import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionsBitField } from 'discord.js';
import { resolveReminderChannel } from '../src/services/reminderPermissions.js';

function fixture() {
    const member = (...permissions) => ({ permissions: new PermissionsBitField(['ViewChannel', ...permissions]) });
    const members = {
        owner: member('SendMessages'),
        bot: member('SendMessages', 'EmbedLinks'),
        target: member(),
    };
    const role = { mentionable: true };
    const channel = {
        guildId: 'guild', type: ChannelType.GuildText, isSendable: () => true,
        permissionsFor: who => who.permissions,
    };
    const guild = {
        id: 'guild', client: { isSecurityLocked: () => false },
        channels: { fetch: async (id, { force }) => force && id === 'channel' ? channel : null },
        members: {
            fetch: async ({ user, force }) => force && members[user],
            fetchMe: async ({ force }) => force && members.bot,
        },
        roles: { fetch: async (id, { force }) => force && id === 'role' ? role : null },
    };
    const resolve = options => resolveReminderChannel(guild, { channelId: 'channel', ownerId: 'owner', ...options });
    return { resolve, guild, members, channel, role };
}

test('only visible members and same-server text or announcement channels are eligible', async () => {
    const { resolve, members, channel } = fixture();
    assert.equal(await resolve(), channel);
    channel.type = ChannelType.GuildAnnouncement;
    assert.equal(await resolve({ userId: 'owner' }), channel);
    assert.equal(await resolve({ userId: 'target' }), channel);
    members.target.permissions.remove('ViewChannel');
    await assert.rejects(resolve({ userId: 'target' }), /can see/);
    await assert.rejects(resolve({ userId: 'missing' }), /can see/);
    channel.type = ChannelType.GuildVoice;
    await assert.rejects(resolve(), /text or announcement/);
    channel.type = ChannelType.GuildText;
    channel.guildId = 'other';
    await assert.rejects(resolve(), /this server/);
});

test('role pings require a single, existing non-everyone role both parties can mention', async () => {
    const { resolve, members, role, channel } = fixture();
    const ping = { roleId: 'role' };
    await assert.rejects(resolve({ ...ping, userId: 'owner' }), /either/);
    await assert.rejects(resolve({ roleId: 'guild' }), /everyone/);
    await assert.rejects(resolve({ roleId: 'missing' }), /existing role/);
    assert.equal(await resolve(ping), channel);
    role.mentionable = false;
    members.bot.permissions.add('MentionEveryone');
    await assert.rejects(resolve(ping), /mention that role/);
    members.owner.permissions.add('MentionEveryone');
    assert.equal(await resolve(ping), channel);
    members.bot.permissions.remove('MentionEveryone');
    await assert.rejects(resolve(ping), /mention that role/);
});

test('posting and image permissions are checked for both creator and bot', async () => {
    const { resolve, members: { owner, bot }, channel } = fixture();
    const upload = { imageUrl: 'attachment://image.png' };
    await assert.rejects(resolve({ imageUrl: 'https://example.com/image.png' }), /Embed Links/);
    owner.permissions.add('EmbedLinks');
    assert.equal(await resolve({ imageUrl: 'https://example.com/image.png' }), channel);
    bot.permissions.add('AttachFiles');
    await assert.rejects(resolve(upload), /Attach Files/);
    owner.permissions.add('AttachFiles');
    assert.equal(await resolve(upload), channel);
    bot.permissions.remove('AttachFiles');
    await assert.rejects(resolve(upload), /Attach Files/);
    bot.permissions.remove('EmbedLinks');
    await assert.rejects(resolve(), /Embed Links/);
    bot.permissions.add('EmbedLinks').remove('SendMessages');
    await assert.rejects(resolve(), /Send Messages/);
    owner.isCommunicationDisabled = () => true;
    await assert.rejects(resolve(), /You need permission/);
    owner.isCommunicationDisabled = () => false;
    owner.permissions.remove('SendMessages');
    await assert.rejects(resolve(), /You need permission/);
});

test('security lock blocks delivery even if applied during lookup, transient errors stay retryable', async () => {
    const { resolve, guild, channel } = fixture();
    guild.channels.fetch = async () => { throw Object.assign(new Error(), { status: 404 }); };
    await assert.rejects(resolve(), RangeError);
    guild.channels.fetch = async () => { throw new Error('network down'); };
    await assert.rejects(resolve(), /network down/);
    guild.channels.fetch = async () => {
        guild.client.isSecurityLocked = () => true;
        return channel;
    };
    await assert.rejects(resolve(), /locked/);
    await assert.rejects(resolve(), /locked/);
});
