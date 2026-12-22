import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, ComponentType, MessagePayload, PermissionsBitField } from 'discord.js';
import panels from '../src/commands/Reaction_roles/reactroles.js';
import { getReactionRoleMessage } from '../src/services/reactionRoleService.js';
import { restoreEmbedColors, setEmbedColor } from '../src/services/embedColors.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';

test('reaction panel color overrides survive edits and can be cleared to inherit', async () => {
    const guild = { id: '100000000000000001', ownerId: 'admin' };
    const permissions = new PermissionsBitField(['Administrator']);
    guild.members = { me: { permissions, roles: { highest: { comparePositionTo: () => 1 } } } };
    const role = { guild, id: '100000000000000002', name: 'News', permissions: new PermissionsBitField() };
    guild.roles = { everyone: {}, cache: new Map([[role.id, role]]) };
    const client = { db: new MemoryStorage(), guilds: { cache: new Map([[guild.id, guild]]) }, options: {} };
    client.db.getGuildRoleConfig = async () => ({});
    await restoreEmbedColors(client);
    await setEmbedColor(client, guild.id, 'reactroles', 0x345678);
    const message = {
        id: '100000000000000003',
        async edit(payload) {
            const { embeds, components } = MessagePayload.create(channel, payload).resolveBody().body;
            Object.assign(this, { embeds, components });
            return this;
        },
    };
    let click;
    const channel = {
        guild, client, id: '100000000000000004', type: ChannelType.GuildText,
        permissionsFor: () => permissions, messages: { fetch: async () => message },
        send: payload => message.edit(payload),
        createMessageComponentCollector({ componentType }) {
            return { on(event, handler) {
                if (componentType === ComponentType.Button && event === 'collect') click = handler;
            } };
        },
    };
    guild.channels = { cache: new Map([[channel.id, channel]]), fetch: async () => channel };
    const base = {
        client, guild, channel, guildId: guild.id, user: { id: 'admin' }, member: { id: 'admin', permissions },
        deferred: true, editReply: async () => {},
    };
    const saved = () => getReactionRoleMessage(client, guild.id, message.id);
    const setup = panels.data.toJSON().options.find(option => option.name === 'setup');
    assert.ok(setup.options.some(option => option.name === 'color' && !option.required));
    await panels.execute({ ...base, id: 'setup', options: {
        getSubcommand: () => 'setup', getChannel: () => channel,
        getRole: name => name === 'role1' ? role : null,
        getString: name => ({ title: 'News', description: 'Choose roles', color: '000000' })[name] ?? null,
    } });
    assert.equal(message.embeds[0].color, 0);
    assert.equal((await saved()).color, 0);
    await panels.execute({ ...base, id: 'dashboard', fetchReply: async () => ({ id: 'reply' }),
        options: { getSubcommand: () => 'dashboard', getString: () => message.id } });

    async function edit(color) {
        let modal;
        await click({
            ...base, customId: 'rr_edit_text_' + guild.id, id: 'button',
            showModal: async builder => { modal = builder.toJSON(); },
            awaitModalSubmit: async () => ({
                ...base, deferReply: async () => {}, reply: async () => {},
                fields: { getTextInputValue: name => ({
                    panel_title: 'News', panel_description: 'Choose roles', panel_color: color,
                })[name] },
            }),
        });
        return modal.components[2].components[0].value;
    }
    assert.equal(await edit('#Aa0011'), '#000000');
    assert.equal(message.embeds[0].color, 0xAA0011);
    assert.equal(await edit('invalid'), '#AA0011');
    assert.equal((await saved()).color, 0xAA0011);
    assert.equal(message.embeds[0].color, 0xAA0011);
    await edit('');
    assert.equal((await saved()).color, null);
    assert.equal(message.embeds[0].color, 0x345678);
    message.edit = async () => { throw new Error('Discord edit denied'); };
    await edit('ABCDEF');
    assert.equal((await saved()).color, null);
});
