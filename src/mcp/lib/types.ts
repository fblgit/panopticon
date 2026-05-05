/**
 * @module types
 * All TypeScript types for JSON-RPC 2.0 and MCP protocol.
 * This is the single source of truth for the entire framework.
 */

// ─── JSON-RPC 2.0 ─────────────────────────────────────────

/** JSON-RPC version constant */
export const JSONRPC_VERSION = '2.0' as const;

/** A JSON-RPC request (has `id` and `method`) */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

/** A JSON-RPC notification (has `method` but no `id`) */
export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

/** A JSON-RPC response (has `id` and either `result` or `error`) */
export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

/** JSON-RPC error object embedded in responses */
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** Union of all JSON-RPC message types */
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

// ─── Type Guards ───────────────────────────────────────────

/** Check if a message is a JSON-RPC request (has both `id` and `method`) */
export function isRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return 'id' in msg && 'method' in msg;
}

/** Check if a message is a JSON-RPC notification (has `method` but no `id`) */
export function isNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return !('id' in msg) && 'method' in msg;
}

/** Check if a message is a JSON-RPC response (has `id` but no `method`) */
export function isResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return 'id' in msg && !('method' in msg);
}

// ─── MCP Protocol ──────────────────────────────────────────

/** Latest supported MCP protocol version */
export const LATEST_PROTOCOL_VERSION = '2025-06-18';

/** All protocol versions this server can negotiate */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2024-11-05'];

/** Identifies an MCP implementation (client or server) */
export interface Implementation {
  name: string;
  version: string;
}

/** Capabilities a server can advertise during initialization */
export interface ServerCapabilities {
  tools?: { listChanged?: boolean };
  resources?: { subscribe?: boolean; listChanged?: boolean };
  prompts?: { listChanged?: boolean };
  logging?: Record<string, never>;
  completions?: Record<string, never>;
  experimental?: Record<string, unknown>;
}

/** Capabilities a client can advertise during initialization */
export interface ClientCapabilities {
  roots?: { listChanged?: boolean };
  sampling?: Record<string, never>;
  elicitation?: Record<string, never>;
  experimental?: Record<string, unknown>;
}

/** Parameters sent by the client in the `initialize` request */
export interface InitializeParams {
  protocolVersion: string;
  capabilities: ClientCapabilities;
  clientInfo: Implementation;
}

/** Result returned by the server for the `initialize` request */
export interface InitializeResult {
  protocolVersion: string;
  capabilities: ServerCapabilities;
  serverInfo: Implementation;
  instructions?: string;
}

// ─── Tools ─────────────────────────────────────────────────

/** Definition of an MCP tool */
export interface Tool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  annotations?: ToolAnnotations;
}

/** Optional behavioral hints for tool consumers */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** JSON Schema object (used for tool input validation) */
export interface JsonSchema {
  type: string;
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

/** Parameters for a `tools/call` request */
export interface ToolCallParams {
  name: string;
  arguments?: Record<string, unknown>;
}

/** Result of a tool invocation */
export interface ToolCallResult {
  content: ContentItem[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

// ─── Content ───────────────────────────────────────────────

/** Union of all content item types returned by tools/prompts */
export type ContentItem =
  | TextContent
  | ImageContent
  | AudioContent
  | EmbeddedResource
  | ResourceLink;

/** Plain text content */
export interface TextContent {
  type: 'text';
  text: string;
  annotations?: ContentAnnotations;
}

/** Base64-encoded image content */
export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
  annotations?: ContentAnnotations;
}

/** Base64-encoded audio content */
export interface AudioContent {
  type: 'audio';
  data: string;
  mimeType: string;
  annotations?: ContentAnnotations;
}

/** An embedded resource (inline content) */
export interface EmbeddedResource {
  type: 'resource';
  resource: ResourceContents;
  annotations?: ContentAnnotations;
}

/** A link to a resource (URI reference, not inline) */
export interface ResourceLink {
  type: 'resource_link';
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  annotations?: ContentAnnotations;
}

/** Hints about content audience and priority */
export interface ContentAnnotations {
  audience?: Array<'user' | 'assistant'>;
  priority?: number;
}

// ─── Resources ─────────────────────────────────────────────

/** Definition of an MCP resource */
export interface Resource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
  annotations?: ContentAnnotations;
}

/** A parameterized resource using URI templates (RFC 6570) */
export interface ResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  annotations?: ContentAnnotations;
}

/** The actual content of a resource (text or binary blob) */
export interface ResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

// ─── Prompts ───────────────────────────────────────────────

/** Definition of an MCP prompt template */
export interface Prompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: PromptArgument[];
}

/** A single argument accepted by a prompt */
export interface PromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

/** A message within a prompt result */
export interface PromptMessage {
  role: 'user' | 'assistant';
  content: TextContent | ImageContent | AudioContent | EmbeddedResource;
}

/** Result of a `prompts/get` request */
export interface GetPromptResult {
  description?: string;
  messages: PromptMessage[];
}

// ─── Logging ───────────────────────────────────────────────

/** MCP log levels (RFC 5424 syslog severity levels) */
export type LogLevel =
  | 'debug'
  | 'info'
  | 'notice'
  | 'warning'
  | 'error'
  | 'critical'
  | 'alert'
  | 'emergency';

// ─── Progress ──────────────────────────────────────────────

/** Parameters for a progress notification */
export interface ProgressParams {
  progressToken: string | number;
  progress: number;
  total?: number;
  message?: string;
}

// ─── Pagination ────────────────────────────────────────────

/** Base for paginated request params */
export interface PaginatedRequest {
  cursor?: string;
}

/** Base for paginated results */
export interface PaginatedResult {
  nextCursor?: string;
}

// ─── Handler Types (for McpServer registration) ────────────

/**
 * Handler invoked when a tool is called.
 * Receives parsed arguments and an `extra` object with utilities.
 */
export type ToolHandler = (
  args: Record<string, unknown>,
  extra: {
    sendProgress: (progress: number, total?: number, message?: string) => void;
  },
) => Promise<ToolCallResult>;

/**
 * Handler invoked when a resource is read.
 * Receives the parsed URI object.
 */
export type ResourceReadHandler = (uri: URL) => Promise<ResourceContents[]>;

/**
 * Handler invoked when a prompt is retrieved.
 * Receives the prompt arguments as a string map.
 */
export type PromptGetHandler = (
  args: Record<string, string>,
) => Promise<GetPromptResult>;

// ─── Transport Interface ───────────────────────────────────

/** Abstract transport layer for sending/receiving JSON-RPC messages */
export interface Transport {
  /** Initialize the transport and begin listening */
  start(): Promise<void>;
  /** Gracefully shut down the transport */
  close(): Promise<void>;
  /** Send a JSON-RPC message to the peer */
  send(message: JsonRpcMessage): void;
  /** Register a handler for incoming messages */
  onMessage(handler: (message: JsonRpcMessage) => void): void;
  /** Register a handler for transport close events */
  onClose(handler: () => void): void;
  /** Register a handler for transport errors */
  onError(handler: (error: Error) => void): void;
}
