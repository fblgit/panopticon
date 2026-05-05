/**
 * MCP stdio server framework (vendored).
 *
 * Provides McpServer, StdioTransport, and all MCP protocol types
 * for the Panopticon MCP server.
 *
 * @module mcp/lib
 */

// ─── Core Classes ──────────────────────────────────────────

export { McpServer, type ServerOptions } from './server.js';
export { StdioTransport } from './transport.js';
export { McpError, ErrorCode } from './errors.js';
export { Logger, logger } from './logger.js';

// ─── Types ─────────────────────────────────────────────────

export type {
  // Tools
  Tool,
  ToolHandler,
  ToolCallResult,
  ToolAnnotations,
  JsonSchema,

  // Resources
  Resource,
  ResourceTemplate,
  ResourceReadHandler,
  ResourceContents,

  // Prompts
  Prompt,
  PromptArgument,
  PromptGetHandler,
  GetPromptResult,
  PromptMessage,

  // Content
  ContentItem,
  TextContent,
  ImageContent,
  AudioContent,
  EmbeddedResource,
  ResourceLink,
  ContentAnnotations,

  // Protocol
  Transport,
  Implementation,
  ServerCapabilities,
  ClientCapabilities,
  LogLevel,
  ProgressParams,

  // JSON-RPC (for custom transport implementors)
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcNotification,
  JsonRpcResponse,
  JsonRpcErrorObject,
} from './types.js';
