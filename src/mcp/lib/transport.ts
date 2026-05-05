/**
 * @module transport
 * Stdio transport for MCP — reads newline-delimited JSON from stdin,
 * writes newline-delimited JSON to stdout.
 *
 * Per the MCP spec:
 * - Messages are delimited by newlines and MUST NOT contain embedded newlines.
 * - The server MUST NOT write anything to stdout that is not a valid MCP message.
 * - The server MAY write UTF-8 strings to stderr for logging.
 */

import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { log } from '../../logger.js';
import type { Transport, JsonRpcMessage } from './types.js';

const slog = log.child('transport');

export interface StdioTransportOptions {
  /** Custom readable stream (defaults to process.stdin) */
  stdin?: NodeJS.ReadableStream;
  /** Custom writable stream (defaults to process.stdout) */
  stdout?: NodeJS.WritableStream;
}

/**
 * MCP stdio transport.
 *
 * Reads one JSON-RPC message per line from stdin, writes one per line to stdout.
 * Supports injecting custom streams for testing.
 */
export class StdioTransport implements Transport {
  private readonly _stdin: NodeJS.ReadableStream;
  private readonly _stdout: NodeJS.WritableStream;
  private _readline: ReadlineInterface | null = null;
  private _messageHandler: ((message: JsonRpcMessage) => void) | null = null;
  private _closeHandler: (() => void) | null = null;
  private _errorHandler: ((error: Error) => void) | null = null;
  private _started = false;
  private _closed = false;

  constructor(options?: StdioTransportOptions) {
    this._stdin = options?.stdin ?? process.stdin;
    this._stdout = options?.stdout ?? process.stdout;
  }

  /**
   * Start listening for incoming messages on stdin.
   * Sets up readline to parse newline-delimited JSON.
   */
  async start(): Promise<void> {
    if (this._started) return;
    this._started = true;
    slog.info('stdio transport starting');

    this._readline = createInterface({
      input: this._stdin,
      // No output — we write to stdout ourselves
      terminal: false,
    });

    this._readline.on('line', (line: string) => {
      // Skip empty lines (defensive)
      const trimmed = line.trim();
      if (trimmed.length === 0) return;

      try {
        const parsed: unknown = JSON.parse(trimmed);

        // Basic structural validation: must be a non-null object with jsonrpc field
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          !('jsonrpc' in parsed)
        ) {
          this._errorHandler?.(
            new Error(`Invalid JSON-RPC message: missing "jsonrpc" field`),
          );
          return;
        }

        this._messageHandler?.(parsed as JsonRpcMessage);
      } catch (err) {
        // Malformed JSON — emit error, do NOT crash
        this._errorHandler?.(
          new Error(
            `Failed to parse JSON-RPC message: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });

    this._readline.on('close', () => {
      this._closed = true;
      this._closeHandler?.();
    });

    // Handle stdin errors (e.g., broken pipe)
    this._stdin.on('error', (err: Error) => {
      this._errorHandler?.(err);
    });
  }

  /**
   * Gracefully close the transport.
   * Closes the readline interface and signals shutdown.
   */
  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    slog.info('stdio transport closed');

    this._readline?.close();
    this._readline = null;

    this._closeHandler?.();
  }

  /**
   * Send a JSON-RPC message to the peer via stdout.
   * Serializes to JSON and appends a newline delimiter.
   */
  send(message: JsonRpcMessage): void {
    if (this._closed) return;

    // JSON.stringify never produces embedded newlines for valid objects,
    // so the output is always a single line.
    const serialized = JSON.stringify(message) + '\n';

    // Write as a single chunk to avoid interleaving with concurrent writes
    (this._stdout as NodeJS.WritableStream).write(serialized);
  }

  /** Register the handler for incoming parsed messages */
  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this._messageHandler = handler;
  }

  /** Register the handler for transport close events */
  onClose(handler: () => void): void {
    this._closeHandler = handler;
  }

  /** Register the handler for transport-level errors */
  onError(handler: (error: Error) => void): void {
    this._errorHandler = handler;
  }
}
