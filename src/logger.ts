/**
 * Centralized logging for Panopticon.
 *
 * All output goes to stderr (captured by daemon.log for the daemon process,
 * visible in MCP server stderr for the stdio process).
 *
 * Log levels: DEBUG < INFO < WARN < ERROR
 * Default level: INFO (override via PANOPTICON_LOG_LEVEL env var)
 *
 * Usage:
 *   import { log } from '../logger.js';
 *   log.info('msg');
 *   log.debug('detail');
 *   log.warn('problem');
 *   log.error('failure');
 *
 * Tagged loggers for subsystems:
 *   const slog = log.child('audit');
 *   slog.info('started');  // → [2026-...] [INFO] [audit] started
 *
 * @module logger
 */

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const LEVEL_ORDER: Record<LogLevel, number> = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
};

function resolveLevel(): LogLevel {
  const env = process.env['PANOPTICON_LOG_LEVEL']?.toUpperCase();
  if (env && env in LEVEL_ORDER) return env as LogLevel;
  return 'INFO';
}

let currentLevel: LogLevel = resolveLevel();

function shouldLog(level: LogLevel): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel];
}

function write(level: LogLevel, tag: string | null, msg: string): void {
  if (!shouldLog(level)) return;
  const ts = new Date().toISOString();
  const tagStr = tag ? ` [${tag}]` : '';
  process.stderr.write(`[${ts}] [${level}]${tagStr} ${msg}\n`);
}

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  child(tag: string): Logger;
  setLevel(level: LogLevel): void;
}

function createLogger(tag: string | null): Logger {
  return {
    debug: (msg: string) => write('DEBUG', tag, msg),
    info: (msg: string) => write('INFO', tag, msg),
    warn: (msg: string) => write('WARN', tag, msg),
    error: (msg: string) => write('ERROR', tag, msg),
    child: (childTag: string) => createLogger(tag ? `${tag}:${childTag}` : childTag),
    setLevel: (level: LogLevel) => { currentLevel = level; },
  };
}

/** Root logger instance. */
export const log: Logger = createLogger(null);
