import { discordImageUpload, downloadImage } from './embedImages.js';

export async function readReminderImage(interaction) {
    const file = interaction.options.getAttachment('image');
    const link = interaction.options.getString('image_url')?.trim();
    if (file && link) throw new RangeError('Choose either an image upload or an image URL.');
    if (link) {
        // Linked images go directly into the Discord embed. Never fetch user-supplied links.
        const url = URL.parse(link);
        if (url?.protocol !== 'https:' || url.username || url.password || url.href.length > 2048
            || !/\.[a-z][a-z0-9-]+$/i.test(url.hostname) || /\.(localhost|local|internal)$/.test(url.hostname)) {
            throw new RangeError('Enter a public HTTPS image URL or upload the image.');
        }
        return { imageUrl: url.href };
    }
    if (!file) return {};

    const upload = discordImageUpload(file, 'image');
    if (!upload) throw new RangeError('Upload a PNG, JPEG, GIF or WebP image.');
    if (upload.size > 2 * 1024 * 1024) throw new RangeError('Reminder images must be 2 MiB or smaller.');
    try {
        // Save the file now because the signed attachment URL may expire before delivery.
        const { attachment, name } = await downloadImage(upload);
        return { imageUrl: 'attachment://' + name, imageData: attachment.toString('base64') };
    } catch {
        throw new RangeError('Could not read that image. Upload a valid PNG, JPEG, GIF or WebP and try again.');
    }
}
