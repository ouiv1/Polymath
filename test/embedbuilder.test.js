import test from 'node:test';
import assert from 'node:assert/strict';
import { ComponentType, MessageFlags, MessagePayload } from 'discord.js';
import embedbuilder from '../src/commands/Tools/embedbuilder.js';
import { restoreEmbedColors, setEmbedColor } from '../src/services/embedColors.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';

test('Set Color opens the picker and updates the preview for presets and custom hex', async () => {
    const user = { id: 'owner' };
    const client = { db: new MemoryStorage(), options: {} };
    const guildId = 'guild';
    await restoreEmbedColors(client);
    await setEmbedColor(client, guildId, 'default', 0xFF0000);
    await setEmbedColor(client, guildId, 'embedbuilder', 0);
    const handlers = new Map();
    const channel = {
        createMessageComponentCollector({ componentType, filter }) {
            return {
                on(event, handler) {
                    if (event === 'collect') handlers.set(componentType, async interaction => {
                        assert.ok(filter(interaction));
                        await handler(interaction);
                    });
                },
            };
        },
    };
    let preview;
    await embedbuilder.execute({
        id: 'builder', user, channel, deferred: true, client, guildId,
        async editReply({ embeds }) {
            preview = MessagePayload.create({ client, guildId }, { embeds }).resolveBody().body.embeds[0];
        },
    });
    assert.equal(preview.color, 0);

    async function openPicker() {
        let picker;
        await handlers.get(ComponentType.Button)({
            id: 'button', user, customId: 'eb_main_set_color',
            async deferUpdate() { this.deferred = true; },
            async followUp(payload) { picker = payload; },
        });
        assert.equal(picker?.flags, MessageFlags.Ephemeral);
        const menu = picker.components[0].toJSON().components[0];
        assert.equal(menu.custom_id, 'eb_color_pick');
        assert.equal(menu.options.length, 11);
        return menu.options.map(option => option.value);
    }

    assert.ok((await openPicker()).includes('#57F287'));
    await handlers.get(ComponentType.StringSelect)({
        id: 'preset', user, customId: 'eb_color_pick', values: ['#57F287'],
        async deferUpdate() {},
    });
    assert.equal(preview.color, 0x57F287);

    assert.ok((await openPicker()).includes('__custom__'));
    let modal;
    await handlers.get(ComponentType.StringSelect)({
        id: 'custom', user, customId: 'eb_color_pick', values: ['__custom__'],
        async showModal(builder) { modal = builder.toJSON(); },
        async awaitModalSubmit({ filter }) {
            const submission = {
                user, customId: modal.custom_id, async deferUpdate() {},
                fields: { getTextInputValue: key => key === 'hex_value' ? '#1a2B3c' : null },
            };
            return filter(submission) ? submission : null;
        },
    });
    assert.equal(modal?.custom_id, 'eb_custom_hex');
    assert.equal(preview.color, 0x1A2B3C);
    await handlers.get(ComponentType.Button)({
        id: 'reset', user, customId: 'eb_main_reset_all', async deferUpdate() {},
    });
    assert.equal(preview.color, 0);
});
