import {
    FileUploadBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';

const slots = [
    { key: 'image', label: 'Large image', hint: 'Full width below the text' },
    { key: 'thumbnail', label: 'Thumbnail', hint: 'Small image in the top right' },
];
const formats = new Map([
    ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);
const maxRequestSize = 25 * 1024 * 1024;

export function imageModal(id, state) {
    const modal = new ModalBuilder().setCustomId(id).setTitle('Set Images');
    for (const { key, label, hint } of slots) {
        modal.addLabelComponents(new LabelBuilder().setLabel(label)
            .setDescription(hint + ' · Drag a file here or click to browse.')
            .setFileUploadComponent(new FileUploadBuilder()
                .setCustomId(key + '_upload').setRequired(false).setMinValues(0).setMaxValues(1)
                .setFileTypes(...formats.keys())));
    }
    for (const { key, label } of slots) {
        modal.addLabelComponents(new LabelBuilder().setLabel(label + ' URL')
            .setTextInputComponent(new TextInputBuilder()
                .setCustomId(key + '_url').setStyle(TextInputStyle.Short).setRequired(false)
                .setPlaceholder(state[key] ? 'Leave blank to keep the current image' : 'Or paste an image link here')));
    }
    const existing = slots.filter(({ key }) => state[key]);
    if (existing.length) {
        modal.addLabelComponents(new LabelBuilder().setLabel('Remove existing images')
            .setStringSelectMenuComponent(new StringSelectMenuBuilder()
                .setCustomId('clear_images').setRequired(false).setMinValues(0).setMaxValues(existing.length)
                .setPlaceholder('Keep existing images unless replaced')
                .addOptions(existing.map(({ key, label }) => ({ label, value: key })))));
    }
    return modal;
}

// Only Discord's resolved uploads can supply a file for the bot to download.
export function discordImageUpload(file, key) {
    const ext = file.name?.match(/\.[a-z]+$/i)?.[0].toLowerCase();
    const url = URL.parse(file.url);
    if (!formats.has(ext) || (file.contentType && file.contentType.split(';')[0] !== formats.get(ext))
        || url?.origin !== 'https://cdn.discordapp.com' || url.username || url.password
        || !/^\/(?:ephemeral-)?attachments\//.test(url.pathname)
        || !Number.isSafeInteger(file.size) || file.size <= 0) return null;
    return { url: file.url, name: key + ext, size: file.size };
}

export function readImages(submitted, state) {
    const { fields } = submitted;
    const clear = fields.fields.has('clear_images') ? fields.getStringSelectValues('clear_images') ?? [] : [];
    const images = { image: state.image, thumbnail: state.thumbnail };
    for (const { key, label } of slots) {
        const file = fields.getUploadedFiles(key + '_upload')?.first();
        const link = fields.getTextInputValue(key + '_url').trim();
        if (file) {
            const upload = discordImageUpload(file, key);
            if (!upload) {
                return { error: `Choose a PNG, JPEG, GIF or WebP file for the ${label.toLowerCase()}.` };
            }
            if (file.size > submitted.attachmentSizeLimit) {
                return { error: `The ${label.toLowerCase()} exceeds the file upload limit. Choose a smaller file.` };
            }
            images[key] = upload;
        } else if (link) {
            if (!['https:', 'http:'].includes(URL.parse(link)?.protocol)) {
                return { error: `Enter a public http or https link for the ${label.toLowerCase()}.` };
            }
            images[key] = link;
        } else if (clear.includes(key)) {
            images[key] = null;
        }
    }
    const uploadSize = image => image?.attachmentId ? 0 : image?.size ?? 0;
    if (uploadSize(images.image) + uploadSize(images.thumbnail) >= maxRequestSize) {
        return { error: 'Choose smaller images. The entire Discord message must fit within 25 MiB.' };
    }
    return { images };
}

export function applyImages(embed, state, uploads) {
    for (const { key } of slots) {
        const image = state[key];
        if (!image) continue;
        let url = image;
        if (typeof image !== 'string') {
            url = uploads ? 'attachment://' + image.name : image.url;
            if (!image.attachmentId) uploads?.push(image);
        }
        if (key === 'image') embed.setImage(url);
        else embed.setThumbnail(url);
    }
}

export async function downloadImage({ name, url, size }) {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error('Discord upload unavailable');
    const attachment = Buffer.from(await response.arrayBuffer());
    if (attachment.length !== size) throw new Error('Incomplete image download');
    const ext = name.slice(name.lastIndexOf('.'));
    const magic = attachment.toString('latin1', 0, 12);
    const valid = {
        'image/png': magic.startsWith('\x89PNG\r\n\x1a\n'),
        'image/jpeg': magic.startsWith('\xff\xd8\xff'),
        'image/gif': /^GIF8[79]a/.test(magic),
        'image/webp': magic.startsWith('RIFF') && magic.slice(8) === 'WEBP',
    };
    if (!valid[formats.get(ext)]) throw new Error('Invalid image format');
    return { attachment, name };
}
