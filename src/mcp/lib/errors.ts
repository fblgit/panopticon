/**
 * @module errors
 * MCP / JSON-RPC error codes, McpError class, and response helpers.
 */

import type { JsonRpcResponse } from './types.js';
import { JSONRPC_VERSION } from './types.js';

// ─── Standard JSON-RPC 2.0 Error Codes ────────────────────

/**
 * Well-known JSON-RPC 2.0 error codes.
 * Servers MUST use these for the corresponding error conditions.
 */
export enum ErrorCode {
  /** Invalid JSON was received */
  ParseError = -32700,
  /** The JSON sent is not a valid Request object */
  InvalidRequest = -32600,
  /** The method does not exist or is not available */
  MethodNotFound = -32601,
  /** Invalid method parameter(s) */
  InvalidParams = -32602,
  /** Internal JSON-RPC error */
  InternalError = -32603,
}

// ─── McpError ──────────────────────────────────────────────

/**
 * Structured error that can be thrown from handlers.
 * When caught by the server, it is serialized into a JSON-RPC error response
 * preserving the code and optional data.
 */
export class McpError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'McpError';
    // Maintain correct prototype chain for instanceof checks
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// ─── Response Helpers ──────────────────────────────────────

/**
 * Create a JSON-RPC error response.
 *
 * @param id - The request id this response corresponds to
 * @param code - Numeric error code (use ErrorCode enum)
 * @param message - Human-readable error description
 * @param data - Optional additional error data
 */
export function errorResponse(
  id: string | number,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

/**
 * Create a JSON-RPC success response.
 *
 * @param id - The request id this response corresponds to
 * @param result - The result payload
 */
export function successResponse(
  id: string | number,
  result: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    result,
  };
}
