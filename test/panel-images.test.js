import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, ComponentType, EmbedBuilder, MessagePayload, PermissionFlagsBits } from 'discord.js';
import { applyPanelImages, panelImagesModal, preparePanelImages } from '../src/commands/Reaction_roles/modules/panelImages.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const photo = {
    name: 'photo.png', contentType: 'image/png', size: png.length,
    url: 'https://cdn.discordapp.com/ephemeral-attachments/123/456/photo.png?ex=01234567',
};

function submit(values) {
    return {
        attachmentSizeLimit: 10 * 1024 * 1024,
        fields: {
            fields: new Map(Object.entries(values)),
            getUploadedFiles: id => new Collection([[id, values[id]]]),
            getTextInputValue: id => values[id] ?? '',
            getStringSelectValues: id => values[id],
        },
    };
}

function panelMessage(names, canAttach = true) {
    const me = {};
    return {
        guild: { members: { me } },
        channel: { permissionsFor: member => ({
            has: flag => member === me && flag === PermissionFlagsBits.AttachFiles && canAttach,
        }) },
        attachments: new Collection(names.map((name, index) => {
            const id = String(index + 100);
            return [id, { id, name, url: 'https://cdn.discordapp.com/attachments/123/' + id + '/' + name }];
        })),
    };
}

const current = { image: 'attachment://image.png', thumbnail: 'attachment://thumbnail.png' };

test('panel image picker shows two optional uploads, URL fields, and removal for existing images', () => {
    const modal = panelImagesModal('rr_images_1', current).toJSON();
    assert.equal(modal.custom_id, 'rr_images_1');
    const inputs = Object.fromEntries(modal.components.map(({ component }) => [component.custom_id, component]));
    for (const key of ['image', 'thumbnail']) {
        assert.equal(inputs[key + '_upload'].type, ComponentType.FileUpload);
        assert.equal(inputs[key + '_upload'].required, false);
        assert.equal(inputs[key + '_url'].type, ComponentType.TextInput);
    }
    assert.deepEqual(inputs.clear_images.options.map(option => option.value), ['image', 'thumbnail']);
});

test('replacing a panel image retains the thumbnail and unrelated attachments across message edits', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(png));
    const message = panelMessage(['image.png', 'thumbnail.png', 'other.pdf']);
    const { changes, attachments, files } = await preparePanelImages(submit({ image_upload: photo }), current, message);
    assert.equal(fetch.mock.calls[0].arguments[0], photo.url);
    assert.deepEqual(changes, current);
    assert.deepEqual(attachments, [{ id: '101' }, { id: '102' }]);
    const embed = applyPanelImages(new EmbedBuilder(), changes, message, files);
    const payload = MessagePayload.create({ client: { options: {} } }, { embeds: [embed], attachments, files }).resolveBody();
    await payload.resolveFiles();
    assert.deepEqual(payload.files[0].data, png);
    assert.equal(payload.files[0].name, 'image.png');
    assert.deepEqual(payload.body.attachments.map(item => item.id), ['101', '102', '0']);
    assert.equal(payload.body.embeds[0].image.url, 'attachment://image.png');
    assert.equal(payload.body.embeds[0].thumbnail.url, message.attachments.get('101').url);

    const edited = panelMessage(['thumbnail.png', 'other.pdf', 'image.png']);
    const rendered = applyPanelImages(new EmbedBuilder(), changes, edited).toJSON();
    assert.equal(rendered.image.url, edited.attachments.get('102').url);
    assert.equal(rendered.thumbnail.url, edited.attachments.get('100').url);
    assert.equal(applyPanelImages(new EmbedBuilder(), changes).toJSON().image, undefined);
});

test('clearing, replacing with a URL, or keeping existing files works without Attach Files or downloads', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected download'));
    const message = panelMessage(['image.png', 'thumbnail.png', 'other.pdf'], false);
    const unchanged = await preparePanelImages(submit({}), current, message);
    assert.deepEqual(unchanged.changes, current);
    assert.equal(unchanged.attachments.length, 3);
    const link = 'https://example.org/banner.jpg';
    const updated = await preparePanelImages(submit({ image_url: link, clear_images: ['thumbnail'] }), current, message);
    assert.deepEqual(updated.changes, { image: link, thumbnail: null });
    assert.deepEqual(updated.attachments, [{ id: '102' }]);
    assert.equal(applyPanelImages(new EmbedBuilder(), updated.changes).toJSON().image.url, link);
    const denied = await preparePanelImages(submit({ image_upload: photo }), current, message);
    assert.match(denied.error, /Attach Files/);
    assert.equal(fetch.mock.callCount(), 0);
});

test('panel uploads reject broken files and avoid overwriting unrelated names', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
    const message = panelMessage(['image.png']);
    const fields = submit({ image_upload: photo, thumbnail_upload: photo });
    const failed = await preparePanelImages(fields, {}, message);
    assert.ok(failed.error && !failed.changes);
    fetch.mock.mockImplementation(async () => new Response(png));
    const result = await preparePanelImages(fields, {}, message);
    assert.deepEqual(result.attachments, [{ id: '100' }]);
    assert.deepEqual(result.changes, { image: 'attachment://panel-image.png', thumbnail: 'attachment://thumbnail.png' });
    assert.deepEqual(result.files.map(file => file.name), ['panel-image.png', 'thumbnail.png']);
});
