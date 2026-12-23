import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, MessageFlags, PermissionsBitField } from 'discord.js';
import command from '../src/commands/Tools/reminder.js';
import { cancelReminders, checkReminders, listReminders } from '../src/services/reminderService.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';

const owner = '100000000000000001';
const member = '100000000000000002';
const role = '100000000000000003';
const guildId = '100000000000000004';
const channelId = '100000000000000005';
const otherChannel = '100000000000000006';

function fixture(db = new MemoryStorage()) {
    const sent = [];
    const perms = new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles']);
    const channel = {
        guildId, type: ChannelType.GuildText, isSendable: () => true,
        permissionsFor: () => perms, send: async payload => sent.push(payload),
    };
    const client = { db, isSecurityLocked: () => false, isReady: () => true };
    const guild = {
        client, id: guildId, available: true,
        channels: { fetch: async id => [channelId, otherChannel].includes(id) ? channel : null },
        members: { fetch: async ({ user }) => ({ id: user }), fetchMe: async () => ({ id: 'bot' }) },
        roles: { fetch: async id => ({ id, mentionable: true }) },
    };
    client.guilds = { cache: new Map([[guildId, guild]]) };
    let serial = 210000000000000000n;
    async function run(action = 'set', options = {}, user = owner) {
        const data = { time: '1h30m', message: 'Start practice', ...options };
        const get = name => data[name] ?? null;
        const interaction = {
            id: String(++serial), client, guild, guildId, channelId, user: { id: user },
            options: {
                getSubcommand: () => action, getString: get, getUser: get, getRole: get,
                getBoolean: get, getChannel: get, getAttachment: get,
            },
            async deferReply({ flags }) { this.flags = flags; this.deferred = true; },
            async editReply(payload) { this.response = payload; },
        };
        await command.execute(interaction);
        assert.equal(interaction.flags, MessageFlags.Ephemeral);
        assert.deepEqual(interaction.response.allowedMentions, { parse: [] });
        return { id: interaction.id, ...interaction.response };
    }
    const pending = () => listReminders(db, guildId, owner);
    return { client, db, channel, perms, run, sent, pending };
}

test('a reminder survives a restart and overlapping checks ping its creator once', async () => {
    const { run, pending, db } = fixture();
    const { content, id } = await run();
    assert.ok(content.includes(id) && content.includes('<@' + owner + '>'));
    const [{ dueAt }] = await pending();
    const { client, sent } = fixture(db);
    await checkReminders(client, dueAt - 1);
    assert.equal(sent.length, 0);
    await Promise.all([checkReminders(client, dueAt), checkReminders(client, dueAt)]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].nonce, id);
    assert.equal(sent[0].enforceNonce, true);
    assert.equal(sent[0].content, '<@' + owner + '>');
    assert.deepEqual(sent[0].allowedMentions, { parse: [], users: [owner], roles: [] });
    assert.equal(sent[0].embeds[0].toJSON().description, 'Start practice');
    assert.deepEqual(await pending(), []);
});

test('only the selected target is pinged, including with an image and mentions in the message', async () => {
    const { run, pending, client, sent } = fixture();
    const message = '@everyone <@' + owner + '> <@&' + role + '>';
    const image_url = 'https://example.org/poster.png';
    await run('set', { message, image_url, channel: { id: otherChannel }, user: { id: member } });
    await run('set', { message, role: { id: role } });
    await run('set', { message, no_ping: true });
    const items = await pending();
    assert.equal(items[0].channelId, otherChannel);
    await checkReminders(client, items.at(-1).dueAt);
    assert.deepEqual(sent.map(item => item.content), ['<@' + member + '>', '<@&' + role + '>', undefined]);
    assert.deepEqual(sent.map(item => item.allowedMentions), [
        { parse: [], users: [member], roles: [] },
        { parse: [], users: [], roles: [role] },
        { parse: [], users: [], roles: [] },
    ]);
    assert.equal(sent[0].embeds[0].toJSON().image.url, image_url);
});

test('a Discord upload is sent from stored bytes with its embed attachment name', async t => {
    const { run, pending, client, sent } = fixture();
    const bytes = Buffer.from('GIF89a');
    const download = t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
    await run('set', { image: {
        name: 'test.gif', contentType: 'image/gif', size: bytes.length,
        url: 'https://cdn.discordapp.com/attachments/123/456/test.gif',
    } });
    await checkReminders(client, (await pending())[0].dueAt);
    assert.equal(download.mock.callCount(), 1);
    assert.deepEqual(sent[0].files, [{ attachment: bytes, name: 'image.gif' }]);
    assert.equal(sent[0].embeds[0].toJSON().image.url, 'attachment://image.gif');
});

test('list, autocomplete, cancel and wipe are scoped to the owner and server', async () => {
    const { run, db, pending, client } = fixture();
    const first = await run('set', { time: '1d' });
    const second = await run('set', { time: '1m', message: 'Check roster' });
    const fields = (await run('list')).embeds[0].toJSON().fields;
    assert.deepEqual(fields.map(f => f.name), ['Check roster', 'Start practice']);
    await command.autocomplete({
        client, guildId, user: { id: owner }, options: { getFocused: () => 'rost' },
        respond: async choices => assert.deepEqual(choices.map(c => c.value), [second.id]),
    });
    assert.match((await run('list', {}, member)).content, /no pending/i);
    assert.match((await run('cancel', { id: first.id }, member)).content, /no pending/i);
    assert.equal(await cancelReminders(db, 'other', owner, first.id), 0);
    assert.match((await run('cancel', { id: first.id })).content, /cancelled/);
    assert.deepEqual((await pending()).map(item => item.id), [second.id]);
    await run('set', {}, member);
    assert.equal(await cancelReminders(db, guildId, owner), 1);
    assert.equal((await listReminders(db, guildId, member)).length, 1);
});

test('invalid settings and failed saves never confirm a reminder', async () => {
    const { run, pending, db } = fixture();
    for (const options of [{ time: '0m' }, { message: ' ' }, { user: { id: member }, role: { id: role } },
        { no_ping: true, role: { id: role } }, { role: { id: guildId } }]) {
        assert.doesNotMatch((await run('set', options)).content, /Reminder set/);
    }
    db.set = async () => false;
    await assert.rejects(run(), /save reminder/);
    assert.deepEqual(await pending(), []);
});

test('lockdown defers reminders and revoked permissions or disabled commands prevent sending', async () => {
    const { run, pending, client, perms, sent, db } = fixture();
    await run();
    const [{ dueAt }] = await pending();
    client.isSecurityLocked = () => true;
    await checkReminders(client, dueAt);
    assert.equal((await pending()).length, 1);
    client.isSecurityLocked = () => false;
    perms.remove('SendMessages');
    await checkReminders(client, dueAt);
    assert.equal((await pending()).length, 0);
    perms.add('SendMessages');
    await run();
    await db.set('guild:' + guildId + ':config', { disabledCommands: { 'reminder set': true } });
    await checkReminders(client, (await pending())[0].dueAt);
    assert.equal(sent.length, 0);
    assert.deepEqual(await pending(), []);
});

test('a temporary Discord failure waits before retrying the original reminder', async () => {
    const { run, client, pending, channel, sent } = fixture();
    const { id } = await run();
    const [{ dueAt }] = await pending();
    const send = channel.send;
    channel.send = async () => { throw new Error('offline'); };
    await checkReminders(client, dueAt);
    channel.send = send;
    await checkReminders(client, dueAt + 5000);
    assert.equal(sent.length, 0);
    await checkReminders(client, dueAt + 30000);
    assert.equal(sent[0].nonce, id);
    assert.deepEqual(await pending(), []);
});

test('a failed cleanup retries deletion without sending another ping', async () => {
    const { run, client, pending, db, sent } = fixture();
    await run();
    const [{ dueAt }] = await pending();
    const remove = db.delete.bind(db);
    db.delete = async () => false;
    await checkReminders(client, dueAt);
    assert.deepEqual(await pending(), []);
    assert.equal(db.data.size, 1);
    db.delete = remove;
    await checkReminders(client, dueAt + 5000);
    assert.equal(sent.length, 1);
    assert.equal(db.data.size, 0);
});

test('concurrent scheduling respects the owner limit and stale reminders expire without delivery', async () => {
    const { run, pending, client, sent } = fixture();
    const replies = await Promise.all(Array.from({ length: 11 }, () => run()));
    assert.equal(replies.filter(r => r.content.includes('10 pending')).length, 1);
    const items = await pending();
    assert.equal(items.length, 10);
    await checkReminders(client, items.at(-1).dueAt + 8 * 86400000);
    assert.equal(sent.length, 0);
    assert.deepEqual(await pending(), []);
});
