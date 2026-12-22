// logger.js

import winston from 'winston';
import 'winston-daily-rotate-file';
import path from 'path';
import { fileURLToPath } from 'url';
import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';
import { sanitizeLogInfo } from './logPrivacy.js';

const traceStorage = new AsyncLocalStorage();

function sanitizeCommandName(interaction) {
  if (interaction?.isChatInputCommand?.() && interaction.commandName) {
    return interaction.commandName;
  }

  if (interaction?.isButton?.() || interaction?.isModalSubmit?.() || interaction?.isStringSelectMenu?.()) {
    return interaction.customId || null;
  }

  return null;
}

export function createTraceId(prefix = 'trc') {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function createInteractionTraceContext(interaction, overrides = {}) {
  return {
    traceId: createTraceId(),
    interactionId: interaction?.id || null,
    interactionType: interaction?.type || null,
    guildId: interaction?.guildId || null,
    channelId: interaction?.channelId || null,
    userId: interaction?.user?.id || null,
    command: sanitizeCommandName(interaction),
    ...overrides
  };
}

export function runWithTraceContext(traceContext, callback) {
  return traceStorage.run(traceContext, callback);
}

export function getTraceContext() {
  return traceStorage.getStore() || null;
}

export function getTraceId() {
  return getTraceContext()?.traceId || null;
}

const { createLogger, format, transports } = winston;
const { combine, timestamp, printf, colorize } = format;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const validLogLevels = new Set(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly']);
const defaultLogLevel = process.env.NODE_ENV === 'production' ? 'info' : 'debug';
const logLevelAliases = {
  warning: 'warn',
  warnings: 'warn',
  warns: 'warn',
  err: 'error',
  information: 'info',
};
const rawRequestedLogLevel = process.env.LOG_LEVEL?.toLowerCase().trim();
const requestedLogLevel = logLevelAliases[rawRequestedLogLevel] || rawRequestedLogLevel;

const resolvedLogLevel = validLogLevels.has(requestedLogLevel)
  ? requestedLogLevel
  : defaultLogLevel;

const pendingInvalidLevelWarning = requestedLogLevel && !validLogLevels.has(requestedLogLevel)
  ? `[logger] Invalid LOG_LEVEL. Falling back to "${defaultLogLevel}".`
  : null;

const shouldPromoteUserFacingLogs = process.env.NODE_ENV === 'production' && resolvedLogLevel === 'warn';

const LOG_SCHEMA_DEFAULTS = Object.freeze({
  event: 'application.log',
  guildId: null,
  userId: null,
  command: null,
  errorCode: null,
  traceId: null,
});

const logFormat = printf(({ level, message, timestamp, errorCode, displayLevel }) => {
  const visibleLevel = displayLevel || level;
  const code = errorCode ? ` [${errorCode}]` : '';
  return `[${timestamp}] [${visibleLevel}]${code}: ${message}`;
});

const attachTraceContext = format((info) => {
  const traceContext = getTraceContext();
  if (!traceContext) {
    return info;
  }

  info.traceId = info.traceId || traceContext.traceId;
  info.guildId = info.guildId || traceContext.guildId;
  info.userId = info.userId || traceContext.userId;
  info.command = info.command || traceContext.command;
  info.interactionId = info.interactionId || traceContext.interactionId;

  return info;
});

function deriveErrorCode(info) {
  if (info.errorCode) {
    return info.errorCode;
  }

  if (typeof info.code === 'string' || typeof info.code === 'number') {
    return String(info.code);
  }

  if (typeof info.type === 'string') {
    return info.type;
  }

  if (info.error && (typeof info.error.code === 'string' || typeof info.error.code === 'number')) {
    return String(info.error.code);
  }

  return null;
}

function normalizeEvent(info) {
  if (typeof info.event === 'string' && info.event.trim()) {
    return info.event;
  }

  const displayLevel = typeof info.displayLevel === 'string' ? info.displayLevel.toLowerCase().trim() : null;
  if (displayLevel === 'startup') {
    return 'system.startup';
  }

  if (displayLevel === 'status') {
    return 'system.status';
  }

  return `log.${info.level || 'info'}`;
}

const enforceLogSchema = format((info) => {
  info.event = normalizeEvent(info);
  info.guildId = info.guildId ?? LOG_SCHEMA_DEFAULTS.guildId;
  info.userId = info.userId ?? LOG_SCHEMA_DEFAULTS.userId;
  info.command = info.command ?? LOG_SCHEMA_DEFAULTS.command;
  info.traceId = info.traceId ?? LOG_SCHEMA_DEFAULTS.traceId;
  info.errorCode = deriveErrorCode(info);
  return info;
});

function rotatingFile(name, options = {}) {
  return new transports.DailyRotateFile({
    filename: path.join(__dirname, '../../logs/', name + '-%DATE%.log'),
    maxSize: '20m',
    maxFiles: '14d',
    zippedArchive: true,
    ...options,
  });
}

// Constructing a file transport creates directories and rotation state, even
// before any log entry. Keep every such constructor behind explicit consent.
const filesEnabled = process.env.LOG_TO_FILE === 'true';
const sanitize = format(sanitizeLogInfo);
const logger = createLogger({
  level: resolvedLogLevel,
  format: combine(
    attachTraceContext(),
    enforceLogSchema(),
    sanitize(),
    timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    format.json()
  ),
  transports: [
    new transports.Console({
      format: combine(colorize(), timestamp({ format: 'HH:mm:ss' }), logFormat),
      level: resolvedLogLevel,
    }),
    ...(filesEnabled ? [
      rotatingFile('error', { level: 'error' }),
      rotatingFile('combined', { maxFiles: '7d' }),
    ] : []),
  ],
  // The application's existing process handlers own graceful shutdown.
  exitOnError: false,
  ...(filesEnabled ? {
    exceptionHandlers: [rotatingFile('exceptions')],
    rejectionHandlers: [rotatingFile('rejections')],
  } : {}),
});

// HTTP log streams can contain query strings, request bodies and headers.
logger.stream = { write: () => logger.http('HTTP request') };

if (pendingInvalidLevelWarning) {
  logger.warn(pendingInvalidLevelWarning);
}

function startupLog(message) {
  if (shouldPromoteUserFacingLogs) {
    logger.log({
      level: 'warn',
      message,
      displayLevel: 'startup',
    });
    return;
  }

  logger.log({
    level: 'info',
    message,
    displayLevel: 'startup',
  });
}

function shutdownLog(message) {
  if (shouldPromoteUserFacingLogs) {
    logger.log({
      level: 'warn',
      message,
      displayLevel: 'status',
    });
    return;
  }

  logger.log({
    level: 'info',
    message,
    displayLevel: 'status',
  });
}

export { logger, startupLog, shutdownLog };

export default logger;
