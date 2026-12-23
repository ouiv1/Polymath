// Keep the serialized record deliberately small. HTTP libraries and Discord
// errors can carry entire request bodies, headers, URLs and circular objects.
const contextFields = [
  'event', 'guildId', 'userId', 'channelId', 'interactionId', 'command',
  'errorCode', 'traceId', 'task', 'severity', 'status', 'displayLevel',
];
const secretNames = [
  'DISCORD_TOKEN', 'TOKEN', 'BOT_TOKEN', 'DISCORD_CLIENT_SECRET',
  'POSTGRES_PASSWORD', 'PGPASSWORD', 'LAVALINK_PASSWORD', 'YOUTUBE_API_KEY',
  'TWITCH_CLIENT_SECRET', 'ALERTS_WEBHOOK_SECRET', 'TMDB_API_KEY',
];

function configuredSecrets() {
  return secretNames.map(name => process.env[name]).filter(Boolean).sort((a, b) => b.length - a.length);
}

function redact(value, secrets) {
  if (typeof value !== 'string' || value.length > 16384) return '[omitted]';
  let text = value;
  for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\b(?:https?|wss?|postgres(?:ql)?|redis|rediss):\/\/\S+/gi, '[url]')
    .replace(/\/(?:webhooks|interactions)\/\d+\/\S+/gi, '/[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+\S+|\bBot\s+[\w.-]{20,}/gi, '[redacted]')
    .replace(/(?:mfa\.[\w-]{20,}|[\w-]{20,32}\.[\w-]{6,8}\.[\w-]{20,}|AIza[\w-]{30,}|gh[pousr]_[\w-]{20,})/g, '[redacted]')
    .replace(/\b[\w-]{0,64}(?:token|secret|passw(?:or)?d|api[ _-]?key|authorization|cookie|credentials?|signature)["']?\s*[:=].*/i, '[redacted]');
}

export function sanitizeLogInfo(info) {
  const secrets = configuredSecrets();
  const entry = { level: info.level, [Symbol.for('level')]: info.level, service: 'polymath' };
  // Winston appends a secondary object's message to the log string. Keep the
  // caller's own label without copying that potentially untrusted payload.
  const extra = info[Symbol.for('splat')]?.[0]?.message;
  let message = info.message;
  if (typeof message === 'string' && typeof extra === 'string' && message.endsWith(' ' + extra)) {
    message = message.slice(0, -(extra.length + 1));
  }
  if (info.exception === true || info.rejection === true) {
    if (info.exception === true) entry.exception = true;
    if (info.rejection === true) entry.rejection = true;
    message = entry.exception ? 'Uncaught exception' : 'Unhandled rejection';
  }
  entry.message = redact(message, secrets)
    .replace(/(?:\{|\[\s*["{]|\b(?:requestBody|payload|body|headers?|content|attachments?)\s*[:=]).*/i, '[omitted]')
    .slice(0, 2048);
  for (const field of contextFields) {
    const value = info[field];
    if (value === null || typeof value === 'number') entry[field] = value;
    else if (typeof value === 'string' && /^[\w.:/-]{1,128}$/.test(value)) {
      entry[field] = redact(value, secrets);
    }
  }
  return entry;
}

export function auditExcerpt(content, maxLength) {
  if (process.env.LOG_MESSAGE_CONTENT !== 'true') return null;
  return redactedExcerpt(content, maxLength);
}

export function redactedExcerpt(content, maxLength) {
  const text = redact(content || '*(empty message)*', configuredSecrets());
  return text.length > maxLength ? text.slice(0, maxLength - 3) + '...' : text;
}
