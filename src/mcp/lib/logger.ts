/**
 * @module logger
 * Stderr-only logger for MCP servers.
 *
 * CRITICAL: MCP stdio servers MUST NOT write to stdout except for protocol
 * messages. All diagnostic output goes to stderr.
 */

/**
 * Lightweight logger that writes exclusively to process.stderr.
 * Provides timestamped, prefixed log output at four levels.
 */
export class Logger {
  private readonly _prefix: string;

  constructor(prefix?: string) {
    this._prefix = prefix ? `[${prefix}]` : '';
  }

  /** Log a debug-level message (verbose diagnostics) */
  debug(msg: string, ...args: unknown[]): void {
    this._write('DEBUG', msg, args);
  }

  /** Log an info-level message (normal operation) */
  info(msg: string, ...args: unknown[]): void {
    this._write('INFO', msg, args);
  }

  /** Log a warning-level message (unexpected but non-fatal) */
  warn(msg: string, ...args: unknown[]): void {
    this._write('WARN', msg, args);
  }

  /** Log an error-level message (failures) */
  error(msg: string, ...args: unknown[]): void {
    this._write('ERROR', msg, args);
  }

  /**
   * Internal write method.
   * Format: `[ISO-8601] [LEVEL] [prefix] message ...extra`
   */
  private _write(level: string, msg: string, args: unknown[]): void {
    const timestamp = new Date().toISOString();
    const prefix = this._prefix ? ` ${this._prefix}` : '';
    const extra =
      args.length > 0
        ? ' ' +
          args
            .map((a) =>
              typeof a === 'string' ? a : JSON.stringify(a),
            )
            .join(' ')
        : '';

    process.stderr.write(`[${timestamp}] [${level}]${prefix} ${msg}${extra}\n`);
  }
}

/** Default logger instance (no prefix) */
export const logger = new Logger();
