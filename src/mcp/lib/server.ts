/**
 * McpServer — Core MCP server class.
 *
 * Handles registration of tools, resources, resource templates, and prompts.
 * Routes incoming JSON-RPC messages to the appropriate handler.
 * Manages the MCP lifecycle (initialize → operation → shutdown).
 */

import type {
  Transport,
  Implementation,
  ServerCapabilities,
  ClientCapabilities,
  Tool,
  ToolHandler,
  ToolCallResult,
  JsonSchema,
  Resource,
  ResourceTemplate,
  ResourceReadHandler,
  Prompt,
  PromptArgument,
  PromptGetHandler,
  GetPromptResult,
  LogLevel,
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcNotification,
  ContentItem,
} from './types.js';

import {
  JSONRPC_VERSION,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  isRequest,
  isNotification,
} from './types.js';

import { McpError, ErrorCode, errorResponse, successResponse } from './errors.js';
import { logger } from './logger.js';

// ─── Server Options ────────────────────────────────────────

export interface ServerOptions {
  /** Override auto-detected capabilities. */
  capabilities?: ServerCapabilities;
  /** Optional instructions string sent to the client during initialization. */
  instructions?: string;
}

// ─── Internal registration types ───────────────────────────

interface RegisteredTool {
  definition: Tool;
  handler: ToolHandler;
}

interface RegisteredResource {
  definition: Resource;
  handler: ResourceReadHandler;
}

interface RegisteredTemplate {
  definition: ResourceTemplate;
  /** Regex compiled from the URI template for matching. */
  pattern: RegExp;
  /** Ordered list of parameter names extracted from {param} placeholders. */
  paramNames: string[];
  handler: ResourceReadHandler;
}

interface RegisteredPrompt {
  definition: Prompt;
  handler: PromptGetHandler;
}

// ─── Pagination helpers ────────────────────────────────────

const DEFAULT_PAGE_SIZE = 50;

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const decoded = Buffer.from(cursor, 'base64').toString('utf-8');
    const offset = parseInt(decoded, 10);
    return Number.isFinite(offset) && offset >= 0 ? offset : 0;
  } catch {
    return 0;
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset)).toString('base64');
}

function paginate<T>(items: T[], cursor: string | undefined): { page: T[]; nextCursor?: string } {
  const offset = decodeCursor(cursor);
  const page = items.slice(offset, offset + DEFAULT_PAGE_SIZE);
  const nextOffset = offset + DEFAULT_PAGE_SIZE;
  return {
    page,
    nextCursor: nextOffset < items.length ? encodeCursor(nextOffset) : undefined,
  };
}

// ─── URI template helpers ──────────────────────────────────

/**
 * Compile a simple URI template like `file:///{path}` into a regex
 * and extract the parameter names.
 *
 * Supports `{param}` placeholders. Each placeholder matches one or more
 * characters (greedy). This is intentionally simple — covers the common
 * MCP patterns without pulling in a full RFC 6570 implementation.
 */
function compileUriTemplate(template: string): { pattern: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  // Escape regex-special chars, then replace {param} with capture groups
  const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, (ch) => {
    if (ch === '{' || ch === '}') return ch; // leave braces for next step
    return `\\${ch}`;
  });
  const regexStr = escaped.replace(/\{(\w+)\}/g, (_match, name: string) => {
    paramNames.push(name);
    return '(.+)';
  });
  return { pattern: new RegExp(`^${regexStr}$`), paramNames };
}

// ─── McpServer ─────────────────────────────────────────────

export class McpServer {
  private readonly serverInfo: Implementation;
  private readonly options: ServerOptions;

  // Registered primitives
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly resources = new Map<string, RegisteredResource>();
  private readonly templates: RegisteredTemplate[] = [];
  private readonly prompts = new Map<string, RegisteredPrompt>();

  // Lifecycle state
  private transport: Transport | null = null;
  private initialized = false;
  /** The client's declared capabilities (available after initialization). */
  clientCapabilities: ClientCapabilities | null = null;
  /** The protocol version negotiated during initialization. */
  negotiatedVersion: string | null = null;

  constructor(serverInfo: Implementation, options?: ServerOptions) {
    this.serverInfo = serverInfo;
    this.options = options ?? {};
  }

  // ─── Tool Registration ─────────────────────────────────

  tool(nameOrDef: string | Tool, descOrSchemaOrHandler: string | JsonSchema | ToolHandler, schemaOrHandler?: JsonSchema | ToolHandler, maybeHandler?: ToolHandler): void {
    // Overload 3: tool(definition, handler)
    if (typeof nameOrDef === 'object') {
      const definition = nameOrDef;
      const handler = descOrSchemaOrHandler as ToolHandler;
      this.registerTool(definition, handler);
      return;
    }

    const name = nameOrDef;

    // Overload 2: tool(name, description, schema, handler)
    if (typeof descOrSchemaOrHandler === 'string') {
      const description = descOrSchemaOrHandler;
      const schema = schemaOrHandler as JsonSchema;
      const handler = maybeHandler as ToolHandler;
      this.registerTool({ name, description, inputSchema: schema }, handler);
      return;
    }

    // Overload 1: tool(name, schema, handler)
    // descOrSchemaOrHandler is JsonSchema, schemaOrHandler is ToolHandler
    const schema = descOrSchemaOrHandler as JsonSchema;
    const handler = schemaOrHandler as unknown as ToolHandler;
    this.registerTool({ name, inputSchema: schema }, handler);
  }

  private registerTool(definition: Tool, handler: ToolHandler): void {
    if (this.tools.has(definition.name)) {
      throw new Error(`Tool "${definition.name}" is already registered`);
    }
    this.tools.set(definition.name, { definition, handler });
    logger.debug(`Registered tool: ${definition.name}`);
  }

  // ─── Resource Registration ─────────────────────────────

  resource(uri: string, name: string, metadataOrHandler: Partial<Resource> | ResourceReadHandler, maybeHandler?: ResourceReadHandler): void {
    if (typeof metadataOrHandler === 'function') {
      this.registerResource({ uri, name }, metadataOrHandler);
    } else {
      const metadata = metadataOrHandler;
      const handler = maybeHandler as ResourceReadHandler;
      this.registerResource({ uri, name, ...metadata }, handler);
    }
  }

  private registerResource(definition: Resource, handler: ResourceReadHandler): void {
    if (this.resources.has(definition.uri)) {
      throw new Error(`Resource "${definition.uri}" is already registered`);
    }
    this.resources.set(definition.uri, { definition, handler });
    logger.debug(`Registered resource: ${definition.uri}`);
  }

  // ─── Resource Template Registration ────────────────────

  resourceTemplate(uriTemplate: string, name: string, metadataOrHandler: Partial<ResourceTemplate> | ResourceReadHandler, maybeHandler?: ResourceReadHandler): void {
    if (typeof metadataOrHandler === 'function') {
      this.registerTemplate({ uriTemplate, name }, metadataOrHandler);
    } else {
      const metadata = metadataOrHandler;
      const handler = maybeHandler as ResourceReadHandler;
      this.registerTemplate({ uriTemplate, name, ...metadata }, handler);
    }
  }

  private registerTemplate(definition: ResourceTemplate, handler: ResourceReadHandler): void {
    const { pattern, paramNames } = compileUriTemplate(definition.uriTemplate);
    this.templates.push({ definition, pattern, paramNames, handler });
    logger.debug(`Registered resource template: ${definition.uriTemplate}`);
  }

  // ─── Prompt Registration ───────────────────────────────

  prompt(name: string, descOrArgsOrHandler: string | PromptArgument[] | PromptGetHandler, argsOrHandler?: PromptArgument[] | PromptGetHandler, maybeHandler?: PromptGetHandler): void {
    // prompt(name, handler)
    if (typeof descOrArgsOrHandler === 'function') {
      this.registerPrompt({ name }, descOrArgsOrHandler);
      return;
    }

    // prompt(name, description, args, handler)
    if (typeof descOrArgsOrHandler === 'string') {
      const description = descOrArgsOrHandler;
      const args = argsOrHandler as PromptArgument[];
      const handler = maybeHandler as PromptGetHandler;
      this.registerPrompt({ name, description, arguments: args }, handler);
      return;
    }

    // prompt(name, args, handler)
    if (Array.isArray(descOrArgsOrHandler)) {
      const args = descOrArgsOrHandler;
      const handler = argsOrHandler as PromptGetHandler;
      this.registerPrompt({ name, arguments: args }, handler);
      return;
    }
  }

  private registerPrompt(definition: Prompt, handler: PromptGetHandler): void {
    if (this.prompts.has(definition.name)) {
      throw new Error(`Prompt "${definition.name}" is already registered`);
    }
    this.prompts.set(definition.name, { definition, handler });
    logger.debug(`Registered prompt: ${definition.name}`);
  }

  // ─── Lifecycle ─────────────────────────────────────────

  /** Connect to a transport and begin listening for messages. */
  async connect(transport: Transport): Promise<void> {
    this.transport = transport;

    transport.onMessage((message: JsonRpcMessage) => {
      // Fire-and-forget — errors are caught inside handleMessage
      void this.handleMessage(message);
    });

    transport.onClose(() => {
      logger.info('Transport closed');
      this.initialized = false;
      this.transport = null;
    });

    transport.onError((error: Error) => {
      logger.error(`Transport error: ${error.message}`);
    });

    await transport.start();
    logger.info(`MCP server "${this.serverInfo.name}" v${this.serverInfo.version} ready`);
  }

  /** Gracefully close the server. */
  async close(): Promise<void> {
    this.initialized = false;
    if (this.transport) {
      await this.transport.close();
      this.transport = null;
    }
    logger.info('Server closed');
  }

  // ─── Server → Client Notifications ─────────────────────

  /** Send a log message notification to the client. */
  sendLog(level: LogLevel, message: string, loggerName?: string, data?: unknown): void {
    this.sendNotification('notifications/message', {
      level,
      logger: loggerName,
      data: data ?? message,
    });
  }

  /** Send a progress notification for an in-flight request. */
  sendProgress(token: string | number, progress: number, total?: number, message?: string): void {
    const params: Record<string, unknown> = { progressToken: token, progress };
    if (total !== undefined) params.total = total;
    if (message !== undefined) params.message = message;
    this.sendNotification('notifications/progress', params);
  }

  /** Notify the client that the available tools have changed. */
  notifyToolsChanged(): void {
    this.sendNotification('notifications/tools/list_changed');
  }

  /** Notify the client that the available resources have changed. */
  notifyResourcesChanged(): void {
    this.sendNotification('notifications/resources/list_changed');
  }

  /** Notify the client that the available prompts have changed. */
  notifyPromptsChanged(): void {
    this.sendNotification('notifications/prompts/list_changed');
  }

  // ─── Message Handling (internal) ───────────────────────

  private async handleMessage(message: JsonRpcMessage): Promise<void> {
    try {
      if (isRequest(message)) {
        await this.handleRequest(message);
      } else if (isNotification(message)) {
        this.handleNotification(message);
      }
      // Responses are ignored — we're a server, not a client
    } catch (err) {
      logger.error(`Unhandled error processing message: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleRequest(request: JsonRpcRequest): Promise<void> {
    const { id, method, params } = request;

    // Pre-initialize guard: only `initialize` and `ping` allowed before init
    if (!this.initialized && method !== 'initialize' && method !== 'ping') {
      this.send(errorResponse(id, ErrorCode.InvalidRequest, 'Server not initialized. Send "initialize" first.'));
      return;
    }

    try {
      switch (method) {
        case 'initialize':
          await this.handleInitialize(id, params as Record<string, unknown> | undefined);
          break;
        case 'ping':
          this.send(successResponse(id, {}));
          break;
        case 'tools/list':
          this.handleToolsList(id, params as Record<string, unknown> | undefined);
          break;
        case 'tools/call':
          await this.handleToolsCall(id, params as Record<string, unknown> | undefined);
          break;
        case 'resources/list':
          this.handleResourcesList(id, params as Record<string, unknown> | undefined);
          break;
        case 'resources/read':
          await this.handleResourcesRead(id, params as Record<string, unknown> | undefined);
          break;
        case 'resources/templates/list':
          this.handleTemplatesList(id, params as Record<string, unknown> | undefined);
          break;
        case 'prompts/list':
          this.handlePromptsList(id, params as Record<string, unknown> | undefined);
          break;
        case 'prompts/get':
          await this.handlePromptsGet(id, params as Record<string, unknown> | undefined);
          break;
        default:
          this.send(errorResponse(id, ErrorCode.MethodNotFound, `Method not found: ${method}`));
      }
    } catch (err) {
      if (err instanceof McpError) {
        this.send(errorResponse(id, err.code, err.message, err.data));
      } else {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`Internal error handling "${method}": ${message}`);
        this.send(errorResponse(id, ErrorCode.InternalError, `Internal error: ${message}`));
      }
    }
  }

  private handleNotification(notification: JsonRpcNotification): void {
    const { method } = notification;

    switch (method) {
      case 'notifications/initialized':
        logger.info('Client sent initialized notification — session is fully operational');
        break;
      case 'notifications/cancelled': {
        const params = notification.params as Record<string, unknown> | undefined;
        const requestId = params?.requestId;
        logger.info(`Client cancelled request ${String(requestId ?? 'unknown')}`);
        // Future: integrate with AbortController per-request
        break;
      }
      default:
        logger.debug(`Received unknown notification: ${method}`);
    }
  }

  // ─── Protocol Handlers ─────────────────────────────────

  private async handleInitialize(id: string | number, params: Record<string, unknown> | undefined): Promise<void> {
    if (this.initialized) {
      throw new McpError(ErrorCode.InvalidRequest, 'Server is already initialized');
    }

    const clientVersion = (params?.protocolVersion as string) ?? '';
    const clientInfo = params?.clientInfo as Record<string, unknown> | undefined;
    this.clientCapabilities = (params?.capabilities as ClientCapabilities) ?? {};

    // Version negotiation: find highest mutually supported version
    const negotiated = this.negotiateVersion(clientVersion);
    if (!negotiated) {
      this.send(errorResponse(id, ErrorCode.InvalidParams, 'Unsupported protocol version', {
        supported: SUPPORTED_PROTOCOL_VERSIONS,
        requested: clientVersion,
      }));
      return;
    }

    this.negotiatedVersion = negotiated;
    this.initialized = true;

    const capabilities = this.buildCapabilities();

    logger.info(
      `Initialized — version: ${negotiated}, client: ${String(clientInfo?.name ?? 'unknown')} v${String(clientInfo?.version ?? '?')}`
    );

    const result: Record<string, unknown> = {
      protocolVersion: negotiated,
      capabilities,
      serverInfo: this.serverInfo,
    };

    if (this.options.instructions) {
      result.instructions = this.options.instructions;
    }

    this.send(successResponse(id, result));
  }

  private negotiateVersion(clientVersion: string): string | null {
    // If the client requested a version we support, use it
    if (SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)) {
      return clientVersion;
    }
    // Otherwise offer our latest
    return LATEST_PROTOCOL_VERSION;
  }

  private buildCapabilities(): ServerCapabilities {
    // If explicit capabilities provided, use those
    if (this.options.capabilities) {
      return this.options.capabilities;
    }

    // Auto-detect based on registered primitives
    const caps: ServerCapabilities = {};

    if (this.tools.size > 0) {
      caps.tools = { listChanged: true };
    }

    if (this.resources.size > 0 || this.templates.length > 0) {
      caps.resources = { subscribe: false, listChanged: true };
    }

    if (this.prompts.size > 0) {
      caps.prompts = { listChanged: true };
    }

    return caps;
  }

  // ─── Tools Handlers ────────────────────────────────────

  private handleToolsList(id: string | number, params: Record<string, unknown> | undefined): void {
    const cursor = (params?.cursor as string) ?? undefined;
    const allTools = Array.from(this.tools.values()).map((t) => t.definition);
    const { page, nextCursor } = paginate(allTools, cursor);

    const result: Record<string, unknown> = { tools: page };
    if (nextCursor) result.nextCursor = nextCursor;

    this.send(successResponse(id, result));
  }

  private async handleToolsCall(id: string | number, params: Record<string, unknown> | undefined): Promise<void> {
    const name = params?.name as string | undefined;
    if (!name) {
      throw new McpError(ErrorCode.InvalidParams, 'Missing required parameter: name');
    }

    const registered = this.tools.get(name);
    if (!registered) {
      throw new McpError(ErrorCode.MethodNotFound, `Tool not found: ${name}`);
    }

    const args = (params?.arguments as Record<string, unknown>) ?? {};

    // Build a progress sender bound to this request's _meta progressToken
    const meta = params?._meta as Record<string, unknown> | undefined;
    const progressToken = meta?.progressToken as string | number | undefined;
    const sendProgress = (progress: number, total?: number, message?: string): void => {
      if (progressToken !== undefined) {
        this.sendProgress(progressToken, progress, total, message);
      }
    };

    let result: ToolCallResult;
    try {
      result = await registered.handler(args, { sendProgress });
    } catch (err) {
      if (err instanceof McpError) {
        throw err;
      }
      // Unexpected tool errors: return as tool error content, not protocol error
      const message = err instanceof Error ? err.message : String(err);
      result = {
        content: [{ type: 'text', text: `Error: ${message}` } satisfies ContentItem],
        isError: true,
      };
    }

    this.send(successResponse(id, result));
  }

  // ─── Resources Handlers ────────────────────────────────

  private handleResourcesList(id: string | number, params: Record<string, unknown> | undefined): void {
    const cursor = (params?.cursor as string) ?? undefined;
    const allResources = Array.from(this.resources.values()).map((r) => r.definition);
    const { page, nextCursor } = paginate(allResources, cursor);

    const result: Record<string, unknown> = { resources: page };
    if (nextCursor) result.nextCursor = nextCursor;

    this.send(successResponse(id, result));
  }

  private async handleResourcesRead(id: string | number, params: Record<string, unknown> | undefined): Promise<void> {
    const uri = params?.uri as string | undefined;
    if (!uri) {
      throw new McpError(ErrorCode.InvalidParams, 'Missing required parameter: uri');
    }

    // Try exact match on static resources first
    const staticResource = this.resources.get(uri);
    if (staticResource) {
      const contents = await staticResource.handler(new URL(uri));
      this.send(successResponse(id, { contents }));
      return;
    }

    // Try template matching
    for (const tmpl of this.templates) {
      const match = tmpl.pattern.exec(uri);
      if (match) {
        const contents = await tmpl.handler(new URL(uri));
        this.send(successResponse(id, { contents }));
        return;
      }
    }

    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
  }

  private handleTemplatesList(id: string | number, params: Record<string, unknown> | undefined): void {
    const cursor = (params?.cursor as string) ?? undefined;
    const allTemplates = this.templates.map((t) => t.definition);
    const { page, nextCursor } = paginate(allTemplates, cursor);

    const result: Record<string, unknown> = { resourceTemplates: page };
    if (nextCursor) result.nextCursor = nextCursor;

    this.send(successResponse(id, result));
  }

  // ─── Prompts Handlers ──────────────────────────────────

  private handlePromptsList(id: string | number, params: Record<string, unknown> | undefined): void {
    const cursor = (params?.cursor as string) ?? undefined;
    const allPrompts = Array.from(this.prompts.values()).map((p) => p.definition);
    const { page, nextCursor } = paginate(allPrompts, cursor);

    const result: Record<string, unknown> = { prompts: page };
    if (nextCursor) result.nextCursor = nextCursor;

    this.send(successResponse(id, result));
  }

  private async handlePromptsGet(id: string | number, params: Record<string, unknown> | undefined): Promise<void> {
    const name = params?.name as string | undefined;
    if (!name) {
      throw new McpError(ErrorCode.InvalidParams, 'Missing required parameter: name');
    }

    const registered = this.prompts.get(name);
    if (!registered) {
      throw new McpError(ErrorCode.MethodNotFound, `Prompt not found: ${name}`);
    }

    const args = (params?.arguments as Record<string, string>) ?? {};
    const result: GetPromptResult = await registered.handler(args);
    this.send(successResponse(id, result));
  }

  // ─── Transport helpers ─────────────────────────────────

  private send(message: JsonRpcMessage): void {
    if (!this.transport) {
      logger.warn('Attempted to send message but transport is not connected');
      return;
    }
    this.transport.send(message);
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    const notification: JsonRpcNotification = {
      jsonrpc: JSONRPC_VERSION,
      method,
    };
    if (params) {
      notification.params = params;
    }
    this.send(notification);
  }
}
