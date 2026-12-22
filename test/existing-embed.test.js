import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, Embed, EmbedBuilder, MessageType, PermissionsBitField } from 'discord.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { getGuildConfigKey } from '../src/utils/database/keys.js';
import { applyImages, readImages } from '../src/commands/Tools/modules/embedImages.js';
import { editAttachments, embedDraft, embedRevision, fetchEditableEmbed } from '../src/commands/Tools/modules/existingEmbed.js';

const guildId = '123456789012345678';
const channelId = '123456789012345679';
const messageId = '123456789012345680';
const link = 'https://discord.com/channels/' + [guildId, channelId, messageId].join('/');
const common = ['ViewChannel', 'ReadMessageHistory', 'SendMessages'];

function fixture() {
    const me = { id: 'bot', permissions: new PermissionsBitField([...common, 'EmbedLinks']) };
    const member = { id: 'user', permissions: new PermissionsBitField([...common, 'ManageMessages']) };
    const message = {
        id: messageId, guildId, channelId, author: me, type: MessageType.Default,
        embeds: [new Embed({ type: 'rich', title: 'Hello' })], components: [], attachments: new Collection(),
    };
    const calls = [];
    const channel = {
        id: channelId, guildId, permissionsFor: actor => actor.permissions,
        messages: { async fetch(options) { calls.push(options); return message; } },
    };
    const guild = {
        id: guildId, members: { me },
        channels: { async fetch(id, options) { calls.push([id, options]); return channel; } },
    };
    const client = { user: me, db: new MemoryStorage() };
    const interaction = { guild, guildId, channelId, member, client };
    return { member, me, message, channel, interaction, calls, client };
}

const denied = error => typeof error.userMessage === 'string' && error.userMessage.length > 0;

test('links stay in the guild, raw IDs stay in the current channel and edits bypass cache', async () => {
    const { interaction, calls, message, channel } = fixture();
    for (const ref of [link.replace(guildId, channelId), link.replace('discord.com', 'discord.com.example.org'),
        'https://example.org/?url=' + link, 'anything', '', '123']) {
        await assert.rejects(fetchEditableEmbed(interaction, ref), denied);
    }
    assert.equal(calls.length, 0);
    for (const ref of [messageId, link, '<' + link + '>', link.replace('discord.com', 'ptb.discord.com') + '?foo=bar']) {
        assert.equal(await fetchEditableEmbed(interaction, ref), message);
        assert.deepEqual(calls.splice(0), [
            [channelId, { force: true }], { message: messageId, force: true, cache: false },
        ]);
    }
    channel.messages.fetch = async () => { throw new Error('unknown message'); };
    await assert.rejects(fetchEditableEmbed(interaction, link), denied);
});

test('permissions are checked in the target channel before reading a message', async () => {
    const { interaction, me, member, calls } = fixture();
    interaction.channelId = messageId;
    for (const [actor, permission] of [[me, 'EmbedLinks'], [member, 'ManageMessages']]) {
        for (const flag of [...common, permission]) {
            actor.permissions.remove(flag);
            await assert.rejects(fetchEditableEmbed(interaction, link), denied);
            actor.permissions.add(flag);
        }
    }
    assert.ok(calls.every(call => Array.isArray(call) && call[0] === channelId));
});

test('reject other authors, automated controls, wrong types, extra text and configured log destinations', async () => {
    for (const update of [
        { author: { id: 'other' } }, { webhookId: 'a' }, { interactionMetadata: {} }, { poll: {} }, { reference: {} },
        { type: MessageType.Reply }, { system: true }, { content: 'other' }, { components: [{}] }, { editable: false },
        { embeds: [] }, { embeds: [{}, {}] }, { embeds: [{ type: 'article' }] }, { channelId: guildId }, { guildId: channelId },
    ]) {
        const { interaction, message } = fixture();
        Object.assign(message, update);
        await assert.rejects(fetchEditableEmbed(interaction, link), denied);
    }
    const { interaction, client } = fixture();
    await client.db.set(getGuildConfigKey(guildId), { logging: { channels: { audit: channelId } } });
    await assert.rejects(fetchEditableEmbed(interaction, link), error => /log channels/.test(error.userMessage));
});

test('signup panels can be edited with their controls present or missing, unrelated controls stay protected', async () => {
    const { interaction, message } = fixture();
    message.content = '**Video signups** · Open · 2 / 3 joined\nOnly staff with Manage Messages can view the names.';
    assert.equal(await fetchEditableEmbed(interaction, link), message);
    const controls = ['join', 'leave', 'list', 'close'].map(id => ({ type: 2, custom_id: 'video_signup:' + id }));
    message.components = [{ type: 1, components: controls }];
    assert.equal(await fetchEditableEmbed(interaction, link), message);
    controls[1].custom_id = 'other_panel';
    await assert.rejects(fetchEditableEmbed(interaction, link), denied);
});

test('strict server policy wins over defaults and denies malformed, unavailable or legacy log settings', async () => {
    const { interaction, client, message } = fixture();
    for (const config of [null, [], { logging: 'invalid' }, { logChannelId: channelId },
        { ticketLogging: { transcriptChannelId: channelId } }, { reportChannelId: channelId }]) {
        client.db.getGuildRoleConfig = async () => config;
        await assert.rejects(fetchEditableEmbed(interaction, link), error => /log channels/.test(error.userMessage));
    }
    client.db.getGuildRoleConfig = async () => { throw new Error('offline'); };
    await assert.rejects(fetchEditableEmbed(interaction, link), error => /log channels/.test(error.userMessage));
    client.db.getGuildRoleConfig = async () => ({ logging: { channels: { audit: messageId } } });
    assert.equal(await fetchEditableEmbed(interaction, link), message);
});

function withFiles() {
    const { message } = fixture();
    function add(id, name) {
        const url = 'https://cdn.discordapp.com/attachments/' + channelId + '/' + id + '/' + name + '?ex=1&is=2&hm=3';
        message.attachments.set(id, { id, name, url, size: 27 * 1024 * 1024 });
        return url;
    }
    const source = add('123', 'banner.png');
    add('124', 'image.png');
    const data = {
        title: 'Join us', description: 'Details', color: 0, url: 'https://example.org',
        timestamp: '2026-12-25T10:00:00.000Z', fields: [{ name: 'Time', value: '10am', inline: true }],
        image: { url: source.replace('hm=3', 'hm=4') }, thumbnail: { url: 'https://example.org/icon.png' },
        author: { name: 'Host', icon_url: 'https://example.org/host.png', url: 'https://example.org/host' },
        footer: { text: 'Footer', icon_url: 'https://example.org/note.png' },
    };
    message.embeds = [new Embed(data)];
    return { message, source };
}

test('draft preserves content, colors, linked images and original uploads without downloading them', () => {
    const { message, source } = withFiles();
    const draft = embedDraft(message);
    assert.deepEqual(draft, {
        title: 'Join us', description: 'Details', color: '#000000', url: 'https://example.org',
        timestamp: '2026-12-25T10:00:00.000Z', fields: [{ name: 'Time', value: '10am', inline: true }],
        image: { attachmentId: '123', name: 'banner.png', url: source }, thumbnail: 'https://example.org/icon.png',
        author: { name: 'Host', iconUrl: 'https://example.org/host.png', url: 'https://example.org/host' },
        footer: { text: 'Footer', iconUrl: 'https://example.org/note.png' },
    });
    draft.fields[0].value = '11am';
    assert.equal(message.embeds[0].fields[0].value, '10am');
    const preview = new EmbedBuilder();
    applyImages(preview, draft);
    assert.equal(preview.toJSON().image.url, source);
    const files = [];
    const final = new EmbedBuilder();
    applyImages(final, draft, files);
    assert.equal(final.toJSON().image.url, 'attachment://banner.png');
    assert.deepEqual(files, []);
    const fields = { fields: new Map(), getUploadedFiles: () => null, getTextInputValue: () => '' };
    assert.equal(readImages({ fields }, { ...draft, image: { ...draft.image, size: 30000000 } }).error, undefined);
});

test('replace and clear only remove unused embed files and new uploads have unique names', () => {
    const { message } = withFiles();
    const draft = embedDraft(message);
    assert.deepEqual(editAttachments(message, draft), [{ id: '123' }, { id: '124' }]);
    draft.thumbnail = draft.image;
    draft.image = null;
    assert.deepEqual(editAttachments(message, draft), [{ id: '123' }, { id: '124' }]);
    draft.thumbnail = null;
    assert.deepEqual(editAttachments(message, draft), [{ id: '124' }]);
    draft.image = { name: 'image.png', url: 'https://cdn.discordapp.com/attachments/1/2/image.png', size: 64 };
    assert.deepEqual(editAttachments(message, draft), [{ id: '124' }]);
    const uploads = [];
    const final = new EmbedBuilder();
    applyImages(final, draft, uploads);
    assert.equal(uploads.length, 1);
    assert.notEqual(uploads[0].name, 'image.png');
    assert.equal(final.toJSON().image.url, 'attachment://' + uploads[0].name);
});

test('revision ignores roster, order and transient CDN data while tracking changes to authored content', () => {
    const { message } = withFiles();
    const first = embedRevision(message);
    message.attachments = new Collection([...message.attachments.entries()].reverse());
    message.attachments.get('123').url = message.attachments.get('123').url.replace('hm=3', 'hm=5');
    message.content = 'updated count';
    message.editedTimestamp = Date.now();
    message.embeds[0].data.image.proxy_url = 'https://example.org/transient';
    assert.equal(embedRevision(message), first);
    message.embeds[0].data.fields[0].value = '11am';
    assert.notEqual(embedRevision(message), first);
    message.embeds[0].data.fields[0].value = '10am';
    message.attachments.delete('124');
    assert.notEqual(embedRevision(message), first);
});
