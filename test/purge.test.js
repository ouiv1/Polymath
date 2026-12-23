import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, MessageFlags, PermissionsBitField } from 'discord.js';
import purge from '../src/commands/Moderation/purge.js';

const guildId = '100000000000000001';
const channelId = '100000000000000002';
const user = { id: '100000000000000003', bot: false };
const other = { id: '100000000000000004', bot: false };
const bot = { id: '100000000000000005', bot: true };
const old = Date.now() - 15 * 86400000;
const image = new Collection([['img', { name: 'picture.png', contentType: 'image/png', width: 20, height: 20 }]]);
const file = new Collection([['txt', { name: 'note.txt', contentType: 'text/plain' }]]);
const link = id => `https://discord.com/channels/${guildId}/${channelId}/${id}`;

function fixture() {
    const permissions = () => new PermissionsBitField(['ViewChannel', 'ReadMessageHistory', 'ManageMessages']);
    const member = { user, permissions: permissions() };
    const me = { user: bot, permissions: permissions() };
    const guild = { id: guildId, members: { me } };
    const client = { user: bot, guilds: { cache: new Map([[guildId, guild]]) }, db: { get: async () => null }, isSecurityLocked: () => false };
    const messages = new Collection();
    const fetches = [], singles = [], batches = [];
    const channel = {
        id: channelId, guild, guildId, type: ChannelType.GuildText,
        permissionsFor: who => who.permissions, toString: () => '<#' + channelId + '>',
        messages: {
            async fetch(options) {
                fetches.push(options);
                if (options.message) return messages.get(options.message);
                return messages;
            },
        },
        async bulkDelete(items, filterOld) {
            batches.push({ ids: items.map(m => m.id), filterOld });
            return new Collection(items.map(m => [m.id, m]));
        },
    };
    function add(overrides = {}) {
        const id = String(200000000000000100n - BigInt(messages.size));
        const message = {
            id, channelId, channel, guildId, author: user, content: 'hello', pinned: false, deletable: true,
            createdTimestamp: Date.now() - messages.size * 1000, attachments: new Collection(), url: link(id),
            delete: async () => singles.push(id), ...overrides,
        };
        messages.set(id, message);
        return id;
    }
    async function run(data) {
        const get = name => data[name] ?? null;
        const interaction = {
            id: '100000000000000006', client, user, member, guildId, guild, channelId, channel,
            options: { getInteger: get, getString: get, getBoolean: get, getUser: get },
            async deferReply({ flags }) { this.flags = flags; this.deferred = true; },
            async editReply(response) { this.response = response; },
            async reply(response) { this.flags = response.flags; this.response = response; },
        };
        await purge.execute(interaction, {}, client);
        assert.equal(interaction.flags, MessageFlags.Ephemeral);
        assert.ok(interaction.response);
        return JSON.stringify(interaction.response);
    }
    return { member, me, channel, fetches, singles, batches, add, run };
}

test('exact purge accepts a current-channel message ID or link, even beyond the bulk age cutoff', async () => {
    const { add, run, fetches, singles, batches } = fixture();
    const first = add({ createdTimestamp: old });
    const second = add({ author: bot });
    await run({ message: first });
    await run({ message: link(second) });
    assert.deepEqual(fetches, [{ message: first, force: true }, { message: second, force: true }]);
    assert.deepEqual(singles, [first, second]);
    assert.deepEqual(batches, []);
});

test('ambiguous, out-of-range, malformed and cross-channel requests never fetch or delete', async () => {
    const { run, add, fetches, singles, batches } = fixture();
    const id = add();
    for (const options of [{}, { amount: 0 }, { amount: 101 }, { amount: 1, message: id }, { message: 'invalid' },
        { amount: 1, contains: '   ' }, { message: id, user }, { amount: 2, type: 'unknown' },
        { message: link(id).replace(guildId, other.id) }, { message: link(id).replace(channelId, other.id) },
        { message: link(id).replace('discord.com', 'example.org') }]) await run(options);
    assert.deepEqual({ fetches, singles, batches }, { fetches: [], singles: [], batches: [] });
});

test('preview, pinned messages and empty matches never delete anything', async () => {
    const { run, add, singles, batches } = fixture();
    const pinned = add({ pinned: true });
    const id = add();
    assert.match(await run({ amount: 5, preview: true }), /preview|would/i);
    assert.match(await run({ message: id, preview: true }), /preview|would/i);
    await run({ message: pinned });
    await run({ amount: 1, contains: 'missing' });
    assert.deepEqual({ singles, batches }, { singles: [], batches: [] });
});

test('bulk amount caps matches after author, content, image, pin and age checks', async () => {
    const { run, add, fetches, batches } = fixture();
    const match = { attachments: image, content: 'photo of Trees' };
    add({ ...match, pinned: true });
    add({ ...match, author: other });
    add({ ...match, attachments: file });
    add({ ...match, content: 'foo' });
    add({ ...match, createdTimestamp: old });
    const ids = [add(match), add(match)];
    add(match);
    await run({ amount: 2, user, type: 'images', contains: 'trees' });
    assert.deepEqual(fetches, [{ limit: 100 }]);
    assert.deepEqual(batches, [{ ids, filterOld: true }]);
});

test('type filters distinguish bots, members, links and attachments', async () => {
    for (const type of ['bots', 'members', 'links', 'attachments']) {
        const { run, add, batches } = fixture();
        const botId = add({ author: bot, attachments: file });
        const memberId = add({ content: 'Read https://example.org/info' });
        await run({ amount: 10, type });
        const expected = ['bots', 'attachments'].includes(type) ? botId : memberId;
        assert.deepEqual(batches, [{ ids: [expected], filterOld: true }], type);
    }
});

test('both the caller and Polymath need access, history and message management in this channel', async () => {
    for (const who of ['member', 'me']) {
        for (const permission of ['ViewChannel', 'ReadMessageHistory', 'ManageMessages']) {
            const context = fixture();
            context[who].permissions.remove(permission);
            const id = context.add();
            await context.run({ message: id });
            await context.run({ amount: 1 });
            assert.deepEqual(context.fetches, [], who + ' ' + permission);
        }
    }
});

test('loss of permissions while fetching prevents both exact and bulk deletion', async () => {
    for (const exact of [true, false]) {
        const { channel, member, singles, batches, run, add } = fixture();
        const id = add();
        const fetch = channel.messages.fetch;
        channel.messages.fetch = async options => {
            member.permissions.remove('ManageMessages');
            return fetch(options);
        };
        assert.match(await run(exact ? { message: id } : { amount: 1 }), /permissions changed/i);
        assert.deepEqual({ singles, batches }, { singles: [], batches: [] });
    }
});
