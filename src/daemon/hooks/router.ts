/**
 * Hook event router — maps endpoint paths to handler functions.
 *
 * Each handler receives the parsed JSON body and a DB connection,
 * processes the event, and returns a minimal JSON response.
 * Handlers are designed to respond within 50ms; heavy work is
 * deferred via `setImmediate`.
 *
 * @module daemon/hooks/router
 */

import type { Database } from 'better-sqlite3';
import { log } from '../../logger.js';
import type { HandlerResponse, HookPayload } from './handlers.js';

const slog = log.child('router');
import {
  handleSessionStart,
  handleSessionEnd,
  handleUserPromptSubmit,
  handlePreToolUse,
  handlePostToolUse,
  handlePostToolUseFailure,
  handleStop,
  handleSubagentStart,
  handleSubagentStop,
  handlePreCompact,
} from './handlers.js';

/** Handler function signature: takes DB + parsed payload, returns response. */
export type HookHandler = (db: Database, payload: HookPayload) => HandlerResponse;

/**
 * Map of hook endpoint path suffixes to their handler functions.
 *
 * Path suffixes are the part after `/hooks/` (e.g. `session-start`).
 */
const HOOK_ROUTES: Record<string, HookHandler> = {
  'session-start': handleSessionStart,
  'session-end': handleSessionEnd,
  'user-prompt': handleUserPromptSubmit,
  'pre-tool-use': handlePreToolUse,
  'post-tool-use': handlePostToolUse,
  'post-tool-failure': handlePostToolUseFailure,
  'stop': handleStop,
  'subagent-start': handleSubagentStart,
  'subagent-stop': handleSubagentStop,
  'pre-compact': handlePreCompact,
};

/**
 * Route a hook event to its handler.
 *
 * @param hookName - The hook endpoint path suffix (e.g. `"session-start"`)
 * @param db - Database connection
 * @param payload - Parsed JSON body from the hook HTTP request
 * @returns The handler response, or an error response if the hook is unknown
 */
export function routeHook(
  hookName: string,
  db: Database,
  payload: HookPayload,
): HandlerResponse {
  const handler = HOOK_ROUTES[hookName];

  if (!handler) {
    slog.warn(`unknown hook: ${hookName}`);
    return { status: 'error', message: `unknown hook: ${hookName}` };
  }

  return handler(db, payload);
}

/**
 * Check whether a hook name is recognized.
 *
 * @param hookName - The hook endpoint path suffix
 * @returns `true` if the hook has a registered handler
 */
export function isValidHook(hookName: string): boolean {
  return hookName in HOOK_ROUTES;
}

/**
 * List all registered hook endpoint path suffixes.
 *
 * @returns Array of hook names (e.g. `['session-start', 'session-end', ...]`)
 */
export function listHookNames(): string[] {
  return Object.keys(HOOK_ROUTES);
}
