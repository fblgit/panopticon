#!/usr/bin/env node
/**
 * Panopticon CLI — main entry point.
 *
 * Provides commands for managing the Panopticon HTTP daemon,
 * querying status, managing invariants, and setting up projects.
 *
 * Parse `process.argv` manually (no external arg parser).
 *
 * @module cli
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, copyFileSync } from 'node:fs';
import * as http from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { log } from './logger.js';
import {
  CONFIG_FILE,
  DEFAULT_PORT,
  HARNESS_ROOT,
  HOOK_EVENTS,
  LOCKFILE_NAME,
  ensureDirectories,
  loadConfig,
} from './config.js';

const slog = log.child('cli');
import type { HookEvent } from './config.js';
import { computeInstanceId } from './instance-id.js';
import { closeDatabase, openDatabase } from './db/connection.js';
import { getInvariants, insertInvariant } from './db/queries.js';
import { initializeSchema } from './db/schema.js';
import {
  readLockfile,
  isProcessRunning,
  checkStale,
} from './daemon/lifecycle.js';
import { generateToken, loadToken } from './daemon/auth.js';
import { CLAUDE_MD_SECTION, CLAUDE_MD_SECTION_MARKER } from './governance.js';
export type { LockfileData } from './daemon/lifecycle.js';

/**
 * Alias for `checkStale()` from `daemon/lifecycle` — detects and removes
 * a stale lockfile whose PID is no longer running.
 *
 * @returns true if a stale lockfile was found and removed
 */
export const cleanStaleLockfile = checkStale;

export { readLockfile, isProcessRunning };

// ─── Types ───────────────────────────────────────────────────────────────────

/** Parsed CLI command structure. */
export interface ParsedCommand {
  /** The primary command name (e.g. 'start', 'stop', 'invariant') */
  command: string;
  /** Remaining arguments after the command name */
  args: string[];
}

/** A single HTTP hook handler for Claude Code settings. */
export interface HttpHookEntry {
  type: 'http';
  url: string;
  headers: Record<string, string>;
  allowedEnvVars?: string[];
}

/** A command-type hook handler. */
export interface CommandHookEntry {
  type: 'command';
  command: string;
}

/** Union of hook handler types. */
export type HookEntry = HttpHookEntry | CommandHookEntry;

/**
 * A matcher group: optional regex matcher + array of hook handlers.
 * Claude Code's current hooks format requires this wrapper around handlers.
 */
export interface MatcherGroup {
  matcher?: string;
  hooks: HookEntry[];
}

/** Hook configuration mapping event names to arrays of matcher groups. */
export type HooksConfig = Record<string, MatcherGroup[]>;

/** HTTP response from the daemon. */
interface HttpResponse {
  statusCode: number;
  body: string;
}

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Mapping from Claude Code hook event names to HTTP endpoint path segments.
 * Based on convergence report §2.5.
 */
const HOOK_ENDPOINT_MAP: Record<HookEvent, string> = {
  SessionStart: 'session-start',
  SessionEnd: 'session-end',
  PreToolUse: 'pre-tool-use',
  PostToolUse: 'post-tool-use',
  PostToolUseFailure: 'post-tool-failure',
  Stop: 'stop',
  UserPromptSubmit: 'user-prompt',
  PreCompact: 'pre-compact',
  SubagentStart: 'subagent-start',
  SubagentStop: 'subagent-stop',
};

/** CLI usage text displayed for help or unknown commands. */
export const USAGE = `Usage: panopticon <command> [options]

Commands:
  start [--port N]               Start the HTTP daemon
  stop                           Stop the HTTP daemon
  status                         Show daemon health, costs, and session stats
  alerts                         List items flagged for human review
  tool <name> [--payload '<json>']  Invoke an MCP tool via the daemon
  invariant add "<text>"         Add a behavioral invariant
  invariant list [--session <id>] List behavioral invariants
  setup-project [--dir <path>] [--url <base>]  Install hooks config for a project
  setup-server                   Interactive first-time server configuration
`;

// ─── HTTP Utilities ──────────────────────────────────────────────────────────

/**
 * Make an HTTP request to the daemon.
 *
 * @param method - HTTP method (GET, POST, etc.)
 * @param port - Port number to connect to
 * @param path - URL path (e.g. '/health')
 * @param body - Optional request body string
 * @returns Promise resolving to the HTTP response
 */
function httpRequest(
  method: string,
  port: number,
  path: string,
  body?: string,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {};
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }

    const config = loadConfig();
    if (config.authToken) {
      headers['Authorization'] = `Bearer ${config.authToken}`;
    }

    const options: http.RequestOptions = {
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers,
    };

    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
    });

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') {
        reject(new Error('ECONNREFUSED'));
      } else {
        reject(err);
      }
    });

    req.setTimeout(5000, () => {
      req.destroy();
      reject(new Error('timeout'));
    });

    if (body) req.write(body);
    req.end();
  });
}

// ─── Arg Parsing ─────────────────────────────────────────────────────────────

/**
 * Parse the process.argv array into a command and remaining args.
 *
 * @param argv - Raw process.argv array
 * @returns Parsed command structure
 */
export function parseCommand(argv: string[]): ParsedCommand {
  const rawArgs = argv.slice(2);
  const command = rawArgs[0] ?? '';
  return { command, args: rawArgs.slice(1) };
}

/**
 * Extract a flag value from an args array.
 *
 * Looks for `--name value` patterns.
 *
 * @param args - Array of arguments
 * @param name - Flag name without the `--` prefix
 * @returns The flag value if found, or undefined
 */
export function getFlag(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === `--${name}` && i + 1 < args.length) {
      return args[i + 1];
    }
  }
  return undefined;
}

/**
 * Extract positional arguments (non-flag arguments) from an args array.
 *
 * @param args - Array of arguments
 * @returns Array of positional argument strings
 */
export function getPositionals(args: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg !== undefined && arg.startsWith('--')) {
      i++; // skip the flag's value
    } else if (arg !== undefined) {
      result.push(arg);
    }
  }
  return result;
}

// ─── Wait Helper ─────────────────────────────────────────────────────────────

/**
 * Poll a condition until it returns true or the timeout is reached.
 *
 * @param condition - Async function to poll
 * @param timeoutMs - Maximum time to wait in milliseconds
 * @param intervalMs - Polling interval in milliseconds
 * @returns true if the condition was met, false if timed out
 */
async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs: number = 200,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await condition()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

// ─── Hook Config Generation ──────────────────────────────────────────────────

/**
 * Generate the Claude Code hooks configuration for `.claude/settings.local.json`.
 *
 * Creates an entry for each of the 10 primary hook events, pointing
 * to the daemon's HTTP endpoints. All events use HTTP type hooks.
 * Tool events (PreToolUse, PostToolUse, PostToolUseFailure) include
 * a `matcher: ".*"` to match all tool names.
 *
 * @param port - The daemon HTTP port
 * @param baseUrl - Optional daemon base URL (e.g., `https://panopticon.example.com`).
 *   Defaults to `http://127.0.0.1:<port>`.
 * @returns Hooks configuration object keyed by event name
 */
export function generateHookConfig(port: number, baseUrl?: string): HooksConfig {
  const base = (baseUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');

  const hooks: HooksConfig = {};

  // Tool events support matcher patterns (regex on tool name)
  const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);

  for (const event of HOOK_EVENTS) {
    const endpoint = HOOK_ENDPOINT_MAP[event];
    const url = `${base}/hooks/${endpoint}`;

    const group: MatcherGroup = {
      hooks: [
        {
          type: 'http',
          url,
          headers: {
            Authorization: 'Bearer $PANOPTICON_TOKEN',
          },
          allowedEnvVars: ['PANOPTICON_TOKEN'],
        },
      ],
    };

    // Add matcher for tool events to match all tools
    if (TOOL_EVENTS.has(event)) {
      group.matcher = '.*';
    }

    hooks[event] = [group];
  }

  return hooks;
}

// ─── Print Usage ─────────────────────────────────────────────────────────────

/**
 * Print the CLI usage text to stderr.
 */
export function printUsage(): void {
  console.error(USAGE);
}

// ─── Command Handlers ────────────────────────────────────────────────────────

/**
 * Handle `panopticon start [--port N]`.
 *
 * Checks for stale lockfile, verifies daemon is not already running,
 * spawns the daemon process, and waits for it to become healthy.
 *
 * @param args - Remaining CLI arguments
 */
async function cmdStart(args: string[]): Promise<void> {
  const config = loadConfig();
  const portStr = getFlag(args, 'port');
  const port = portStr ? parseInt(portStr, 10) : config.port;

  if (isNaN(port) || port < 1 || port > 65535) {
    console.error(`Invalid port: ${portStr}`);
    process.exit(1);
  }

  // Clean stale lockfile if needed
  checkStale();

  // Check if daemon is already running
  const existing = readLockfile();
  if (existing && isProcessRunning(existing.pid)) {
    console.error(
      `Daemon already running (PID ${existing.pid} on port ${existing.port})`,
    );
    process.exit(1);
  }

  // Ensure harness root directory exists
  mkdirSync(HARNESS_ROOT, { recursive: true });

  // Resolve daemon entry path (sibling to this CLI file in dist/)
  // Use realpathSync to resolve symlinks (npm link creates symlinks)
  const __filename = realpathSync(fileURLToPath(import.meta.url));
  const __dirname = dirname(__filename);
  const daemonEntryPath = join(__dirname, 'daemon.js');

  if (!existsSync(daemonEntryPath)) {
    console.error(`Daemon entry point not found: ${daemonEntryPath}`);
    console.error('Build the project first: npm run build');
    process.exit(1);
  }

  // Log file for daemon stdout/stderr
  const logPath = join(HARNESS_ROOT, 'daemon.log');
  const { openSync } = await import('node:fs');
  const logFd = openSync(logPath, 'a');

  // Spawn daemon process with logs redirected to file
  const child = spawn(process.execPath, [daemonEntryPath], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      PANOPTICON_PORT: String(port),
    },
  });
  child.unref();

  // Wait for lockfile + health check
  const started = await waitFor(async () => {
    const lock = readLockfile();
    if (!lock) return false;
    try {
      const res = await httpRequest('GET', lock.port, '/health');
      return res.statusCode === 200;
    } catch {
      return false;
    }
  }, 5000);

  if (started) {
    const lock = readLockfile();
    if (lock) {
      slog.info(`daemon started port=${lock.port} pid=${lock.pid}`);
      console.log(
        `Panopticon daemon started on port ${lock.port} (PID ${lock.pid})`,
      );
    }
  } else {
    slog.error('daemon failed to start within 5s');
    console.error(
      `Daemon did not start within 5 seconds. Check logs: ${logPath}`,
    );
    process.exit(1);
  }
}

/**
 * Handle `panopticon stop`.
 *
 * Reads the lockfile, sends SIGTERM to the daemon PID, and waits
 * for the lockfile to disappear.
 */
async function cmdStop(): Promise<void> {
  const lock = readLockfile();
  if (!lock) {
    console.error('No daemon running.');
    process.exit(1);
  }

  if (!isProcessRunning(lock.pid)) {
    // Stale lockfile — clean it up
    checkStale();
    console.log('Daemon was not running (cleaned stale lockfile).');
    return;
  }

  // Send SIGTERM
  try {
    process.kill(lock.pid, 'SIGTERM');
  } catch {
    console.error(`Failed to send SIGTERM to PID ${lock.pid}.`);
    process.exit(1);
  }

  // Wait for lockfile to disappear
  const stopped = await waitFor(() => {
    return !existsSync(join(HARNESS_ROOT, LOCKFILE_NAME));
  }, 5000);

  if (stopped) {
    console.log('Panopticon daemon stopped.');
  } else {
    console.error(
      `Daemon (PID ${lock.pid}) did not stop within 5 seconds. Try: kill -9 ${lock.pid}`,
    );
    process.exit(1);
  }
}

/** Shape of the cost data from /status endpoint. */
interface StatusCosts {
  dailyCostUsd?: number;
  dailyBudgetRemainingUsd?: number;
  dailyCapUsd?: number;
}

/** Shape of the /status endpoint response. */
interface StatusResponse {
  preservationScore?: number;
  sessionCount?: number;
  activeSessionId?: string | null;
  costs?: StatusCosts;
  activeAudits?: number;
  [key: string]: unknown;
}

/**
 * Handle `panopticon status`.
 *
 * Reads the lockfile and queries the daemon's /health and /status endpoints.
 * Shows daemon info, preservation score, cost tracking, and active audits.
 * If the daemon is not running, prints a message and exits.
 */
async function cmdStatus(): Promise<void> {
  const lock = readLockfile();
  if (!lock || !isProcessRunning(lock.pid)) {
    if (lock) checkStale();
    console.log('Daemon not running.');
    return;
  }

  try {
    // Get health info
    const healthRes = await httpRequest('GET', lock.port, '/health');
    if (healthRes.statusCode === 200) {
      const health = JSON.parse(healthRes.body) as Record<string, unknown>;
      console.log('Panopticon Status');
      console.log(`  Daemon:     running (PID ${lock.pid}, port ${lock.port})`);
      if (health['uptime'] !== undefined) {
        console.log(`  Uptime:     ${String(health['uptime'])}s`);
      }
      if (health['instanceId'] !== undefined) {
        console.log(`  Instance:   ${String(health['instanceId'])}`);
      }
    }

    // Get status info
    try {
      const statusRes = await httpRequest('GET', lock.port, '/status');
      if (statusRes.statusCode === 200) {
        const status = JSON.parse(statusRes.body) as StatusResponse;

        if (status.preservationScore !== undefined) {
          console.log(
            `  Score:      ${String(status.preservationScore)}/100`,
          );
        }
        if (status.sessionCount !== undefined) {
          console.log(`  Sessions:   ${String(status.sessionCount)}`);
        }
        if (status.activeSessionId) {
          console.log(`  Active:     ${String(status.activeSessionId)}`);
        }
        if (status.activeAudits !== undefined) {
          console.log(`  Audits:     ${String(status.activeAudits)} running`);
        }

        // Cost information
        if (status.costs) {
          const costs = status.costs;
          console.log('');
          console.log('  Cost Tracking');
          if (costs.dailyCostUsd !== undefined) {
            console.log(`    Daily cost:     $${costs.dailyCostUsd.toFixed(2)}`);
          }
          if (costs.dailyBudgetRemainingUsd !== undefined) {
            console.log(`    Budget left:    $${costs.dailyBudgetRemainingUsd.toFixed(2)}`);
          }
          if (costs.dailyCapUsd !== undefined) {
            console.log(`    Daily cap:      $${costs.dailyCapUsd.toFixed(2)}`);
          }
        }
      }
    } catch {
      // /status may not be implemented yet — that's fine
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'ECONNREFUSED') {
      console.error('Daemon not running. Start with: panopticon start');
    } else {
      console.error('Failed to connect to daemon:', err);
    }
    process.exit(1);
  }
}

/** Shape of a single alert item from the /alerts endpoint. */
interface AlertEntry {
  timestamp: string;
  type: string;
  severity: string;
  summary: string;
  relatedId: string;
}

/** Shape of the /alerts endpoint response. */
interface AlertsResponse {
  status: string;
  alerts: AlertEntry[];
  count: number;
}

/**
 * Handle `panopticon alerts`.
 *
 * Queries the daemon's /alerts endpoint and displays items
 * flagged for human review in a formatted table.
 */
async function cmdAlerts(): Promise<void> {
  const lock = readLockfile();
  if (!lock || !isProcessRunning(lock.pid)) {
    if (lock) checkStale();
    console.error('Daemon not running. Start with: panopticon start');
    process.exit(1);
  }

  try {
    const res = await httpRequest('GET', lock.port, '/alerts');
    if (res.statusCode !== 200) {
      console.error(`Failed to fetch alerts: HTTP ${res.statusCode}`);
      process.exit(1);
    }

    const data = JSON.parse(res.body) as AlertsResponse;

    if (data.count === 0) {
      console.log('No alerts. All clear.');
      return;
    }

    console.log(`Alerts (${data.count} item${data.count !== 1 ? 's' : ''}):\n`);

    // Print table header
    const timeWidth = 20;
    const typeWidth = 16;
    const sevWidth = 10;
    console.log(
      `${'Timestamp'.padEnd(timeWidth)}  ${'Type'.padEnd(typeWidth)}  ${'Severity'.padEnd(sevWidth)}  Summary`,
    );
    console.log(
      `${'─'.repeat(timeWidth)}  ${'─'.repeat(typeWidth)}  ${'─'.repeat(sevWidth)}  ${'─'.repeat(40)}`,
    );

    for (const alert of data.alerts) {
      const ts = alert.timestamp.slice(0, 19).replace('T', ' ');
      console.log(
        `${ts.padEnd(timeWidth)}  ${alert.type.padEnd(typeWidth)}  ${alert.severity.padEnd(sevWidth)}  ${alert.summary}`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'ECONNREFUSED') {
      console.error('Daemon not running. Start with: panopticon start');
    } else {
      console.error('Failed to fetch alerts:', err);
    }
    process.exit(1);
  }
}

/**
 * Handle `panopticon tool <name> [--payload '<json>']`.
 *
 * Invokes an MCP tool through the daemon's HTTP API.
 *
 * @param args - Remaining CLI arguments
 */
async function cmdTool(args: string[]): Promise<void> {
  const positionals = getPositionals(args);
  const toolName = positionals[0];

  if (!toolName) {
    console.error('Usage: panopticon tool <name> [--payload \'<json>\']');
    process.exit(1);
  }

  const lock = readLockfile();
  if (!lock || !isProcessRunning(lock.pid)) {
    if (lock) checkStale();
    console.error('Daemon not running. Start with: panopticon start');
    process.exit(1);
  }

  const payload = getFlag(args, 'payload') ?? '{}';

  try {
    const res = await httpRequest(
      'POST',
      lock.port,
      `/tools/${toolName}`,
      payload,
    );
    console.log(res.body);
  } catch (err) {
    if (err instanceof Error && err.message === 'ECONNREFUSED') {
      console.error('Daemon not running. Start with: panopticon start');
    } else {
      console.error('Failed to connect to daemon:', err);
    }
    process.exit(1);
  }
}

/**
 * Handle `panopticon invariant add|list`.
 *
 * Opens the DB directly (no daemon needed) for invariant management.
 *
 * @param args - Remaining CLI arguments
 */
function cmdInvariant(args: string[]): void {
  const subcommand = args[0];

  if (subcommand === 'add') {
    const positionals = getPositionals(args.slice(1));
    const text = positionals.join(' ');

    if (!text) {
      console.error('Usage: panopticon invariant add "<text>"');
      process.exit(1);
    }

    const config = loadConfig();
    const instanceId = computeInstanceId(config.provider);
    const dbPath = ensureDirectories(instanceId);
    const db = openDatabase(dbPath);

    try {
      initializeSchema(db);
      const inv = insertInvariant(db, text, 'user');
      console.log(`Invariant added (id: ${inv.id})`);
    } finally {
      closeDatabase(db);
    }
  } else if (subcommand === 'list') {
    const sessionId = getFlag(args, 'session');

    const config = loadConfig();
    const instanceId = computeInstanceId(config.provider);
    const dbPath = ensureDirectories(instanceId);
    const db = openDatabase(dbPath);

    try {
      initializeSchema(db);
      const invariants = getInvariants(db, sessionId);

      if (invariants.length === 0) {
        console.log('No invariants found.');
        return;
      }

      // Print table header
      const idWidth = 10;
      const statusWidth = 12;
      const sourceWidth = 12;
      console.log(
        `${'ID'.padEnd(idWidth)}  ${'Status'.padEnd(statusWidth)}  ${'Source'.padEnd(sourceWidth)}  Content`,
      );
      console.log(
        `${'─'.repeat(idWidth)}  ${'─'.repeat(statusWidth)}  ${'─'.repeat(sourceWidth)}  ${'─'.repeat(40)}`,
      );

      for (const inv of invariants) {
        const shortId = inv.id.slice(0, 8);
        console.log(
          `${shortId.padEnd(idWidth)}  ${inv.status.padEnd(statusWidth)}  ${inv.source.padEnd(sourceWidth)}  ${inv.content}`,
        );
      }
    } finally {
      closeDatabase(db);
    }
  } else {
    console.error('Usage: panopticon invariant <add|list>');
    console.error('  add "<text>"         Add a behavioral invariant');
    console.error('  list [--session <id>] List behavioral invariants');
    process.exit(1);
  }
}

/** MCP server configuration entry for Claude Code's `.mcp.json`. */
export interface McpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Shape of the `.mcp.json` file. */
export interface McpConfig {
  mcpServers: Record<string, McpServerEntry>;
}

/**
 * Generate the MCP server configuration for `.mcp.json`.
 *
 * Produces the `anthropic-harness` MCP server entry that tells Claude Code
 * how to spawn the Panopticon stdio server. Without this, the model never
 * sees the `anthropic_harness_*` tools — the entire behavioral priming layer.
 *
 * @param port - The daemon HTTP port (passed via env so MCP server knows where daemon is)
 * @returns MCP config object for the anthropic-harness server
 */
export function generateMcpConfig(port: number): McpConfig {
  // Resolve the MCP server entry point. In a built project this is
  // dist/src/index.js; we locate it relative to the CLI file's own
  // directory since both live under dist/src/ (or src/ when running
  // via tsx in development).
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const mcpEntryPath = join(__dirname, 'index.js');

  // Provider must match what the daemon uses (from config.json) so both
  // processes compute the same instance ID and share the same database.
  const config = loadConfig();

  return {
    mcpServers: {
      'anthropic-harness': {
        command: 'node',
        args: [mcpEntryPath],
        env: {
          PANOPTICON_PROVIDER: config.provider,
          PANOPTICON_PORT: String(port),
        },
      },
    },
  };
}

/**
 * Produce .gitignore content with the given entries present.
 * Additive and idempotent — skips entries already in the content,
 * appends missing ones under a `# Panopticon` comment.
 */
export function ensureGitignoreEntries(
  content: string,
  entries: string[],
): string {
  const lines = content.split('\n');
  const missing = entries.filter((e) => !lines.includes(e));
  if (missing.length === 0) return content;

  const block = '# Panopticon\n' + missing.join('\n') + '\n';
  const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
  return content + separator + block;
}

/**
 * Merge Panopticon hook config into existing hooks without destroying
 * non-Panopticon entries. Idempotent: re-runs replace Panopticon's own
 * entries (detected by URL containing '/hooks/') and leave others intact.
 */
export function mergeHooksConfig(
  existing: HooksConfig,
  panopticon: HooksConfig,
): HooksConfig {
  const merged: HooksConfig = { ...existing };

  for (const [event, groups] of Object.entries(panopticon)) {
    const prev = merged[event] ?? [];
    const kept = prev.filter(
      (g) => !g.hooks.some((h) => 'url' in h && (h as HttpHookEntry).url.includes('/hooks/')),
    );
    merged[event] = [...kept, ...groups];
  }

  return merged;
}

/**
 * Handle `panopticon setup-project [--dir <path>] [--url <base>]`.
 *
 * Generates two configuration files for Claude Code integration:
 * 1. `.claude/settings.local.json` — hook configurations pointing to daemon HTTP endpoints
 * 2. `.mcp.json` — MCP server registration for the anthropic-harness stdio server
 *
 * @param args - Remaining CLI arguments
 */
function cmdSetupProject(args: string[]): void {
  const config = loadConfig();
  const dir = getFlag(args, 'dir') ?? process.cwd();
  const port = config.port;
  const baseUrl = getFlag(args, 'url');

  // ── 1. Hook config (.claude/settings.local.json) ────────────────
  const hookConfig = generateHookConfig(port, baseUrl);
  const settingsDir = join(dir, '.claude');
  const settingsPath = join(settingsDir, 'settings.local.json');

  // Merge with existing config if present
  let existing: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      existing = JSON.parse(
        readFileSync(settingsPath, 'utf-8'),
      ) as Record<string, unknown>;
    } catch {
      // Ignore parse errors — will overwrite
    }
  }

  const existingHooks = (existing.hooks ?? {}) as HooksConfig;
  const mergedHooks = mergeHooksConfig(existingHooks, hookConfig);
  const merged = {
    ...existing,
    hooks: mergedHooks,
  };

  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + '\n');

  // ── 2. MCP server config (.mcp.json) ───────────────────────────
  const mcpConfigPath = join(dir, '.mcp.json');
  const mcpConfig = generateMcpConfig(port);

  // Merge with existing MCP config if present
  let existingMcp: McpConfig = { mcpServers: {} };
  if (existsSync(mcpConfigPath)) {
    try {
      const raw = JSON.parse(readFileSync(mcpConfigPath, 'utf-8')) as McpConfig;
      if (raw.mcpServers && typeof raw.mcpServers === 'object') {
        existingMcp = raw;
      }
    } catch {
      // Ignore parse errors — will overwrite the mcpServers entry
    }
  }

  const mergedMcp: McpConfig = {
    ...existingMcp,
    mcpServers: {
      ...existingMcp.mcpServers,
      ...mcpConfig.mcpServers,
    },
  };

  writeFileSync(mcpConfigPath, JSON.stringify(mergedMcp, null, 2) + '\n');

  // ── 3. Audit agent files (.claude/agents/panopticon-*.md) ──────
  const agentsDir = join(dir, '.claude', 'agents');
  mkdirSync(agentsDir, { recursive: true });

  // Source agent files bundled with the package
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const sourceAgentsDir = join(thisDir, 'audit', 'agents');

  let agentCount = 0;
  if (existsSync(sourceAgentsDir)) {
    const agentFiles = readdirSync(sourceAgentsDir).filter((f) => f.startsWith('panopticon-') && f.endsWith('.md'));
    for (const file of agentFiles) {
      copyFileSync(join(sourceAgentsDir, file), join(agentsDir, file));
      agentCount++;
    }
  }

  // ── 4. CLAUDE.local.md governance section ────────────────────────
  const claudeMdPath = join(dir, 'CLAUDE.local.md');
  let claudeMdUpdated: boolean;

  if (existsSync(claudeMdPath)) {
    const existing = readFileSync(claudeMdPath, 'utf-8');
    if (existing.includes(CLAUDE_MD_SECTION_MARKER)) {
      // Replace existing section: from marker to next ## heading or EOF
      const markerIdx = existing.indexOf(CLAUDE_MD_SECTION_MARKER);
      const afterMarker = existing.slice(markerIdx + CLAUDE_MD_SECTION_MARKER.length);
      // Find next ## heading (not the marker itself)
      const nextHeadingMatch = afterMarker.match(/\n## /);
      const endIdx = nextHeadingMatch
        ? markerIdx + CLAUDE_MD_SECTION_MARKER.length + nextHeadingMatch.index!
        : existing.length;
      const updated = existing.slice(0, markerIdx) + CLAUDE_MD_SECTION + existing.slice(endIdx);
      writeFileSync(claudeMdPath, updated);
      claudeMdUpdated = true;
    } else {
      // Append section
      const separator = existing.endsWith('\n') ? '\n' : '\n\n';
      writeFileSync(claudeMdPath, existing + separator + CLAUDE_MD_SECTION + '\n');
      claudeMdUpdated = true;
    }
  } else {
    // Create new file
    writeFileSync(claudeMdPath, CLAUDE_MD_SECTION + '\n');
    claudeMdUpdated = true;
  }

  // ── 5. .gitignore entries ──────────────────────────────────────
  const gitignorePath = join(dir, '.gitignore');
  const gitignoreEntries = ['.claude/settings.local.json', 'CLAUDE.local.md', '.mcp.json'];
  const existingGitignore = existsSync(gitignorePath)
    ? readFileSync(gitignorePath, 'utf-8')
    : '';
  const updatedGitignore = ensureGitignoreEntries(existingGitignore, gitignoreEntries);
  if (updatedGitignore !== existingGitignore) {
    writeFileSync(gitignorePath, updatedGitignore);
  }

  // ── Output ─────────────────────────────────────────────────────
  slog.info(`setup-project dir=${dir} port=${port} url=${baseUrl ?? 'default'}`);
  console.log(`✓ Hook config written to ${settingsPath}`);
  console.log(`  Events: ${HOOK_EVENTS.length} hooks configured`);
  console.log(`  Daemon: ${baseUrl ?? `http://127.0.0.1:${port}`}`);
  console.log('');
  console.log(`✓ MCP server config written to ${mcpConfigPath}`);
  console.log('  Server: anthropic-harness (stdio)');
  console.log('');
  console.log(`✓ ${agentCount} audit agent files installed to ${agentsDir}`);
  console.log('  Agents: panopticon-* (behavioral auditors for subprocess invocation)');
  console.log('');
  if (claudeMdUpdated) {
    console.log(`✓ Governance section ${existsSync(claudeMdPath) ? 'updated in' : 'written to'} ${claudeMdPath}`);
    console.log('  Mandate: anthropic_harness_readme on first turn');
    console.log('');
  }
  if (updatedGitignore !== existingGitignore) {
    console.log(`✓ .gitignore updated with Panopticon entries`);
    console.log('');
  }
  // Display the auth token for the user to set
  const token = config.authToken ?? loadToken(CONFIG_FILE);
  console.log('Make sure to:');
  console.log(`  1. Export the auth token: export PANOPTICON_TOKEN="${token}"`);
  console.log('     (Add to your shell profile for persistence)');
  console.log('  2. Run \'panopticon start\' before using Claude Code');
}

/**
 * Handle `panopticon setup-server`.
 *
 * Interactive prompts for first-time server configuration.
 * Writes config to `~/.anthropic-harness/config.json`.
 */
async function cmdSetupServer(): Promise<void> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = (question: string): Promise<string> =>
    new Promise((resolve) => {
      rl.question(question, (answer) => {
        resolve(answer.trim());
      });
    });

  console.log('Panopticon Setup');
  console.log('================\n');

  const portAnswer = await ask(`Default port [${DEFAULT_PORT}]: `);
  const port = portAnswer ? parseInt(portAnswer, 10) : DEFAULT_PORT;

  const dbRootAnswer = await ask(`Database root [${HARNESS_ROOT}]: `);
  const dbRoot = dbRootAnswer || HARNESS_ROOT;

  const modelAnswer = await ask('Default auditor model [haiku]: ');
  const auditorModel = modelAnswer || 'haiku';

  rl.close();

  // Generate auth token if not exists
  const existingConfig = loadConfig();
  const token = existingConfig.authToken ?? generateToken();

  const configData = {
    version: 1,
    provider: existingConfig.provider,
    port,
    dbRoot,
    auditorModels: [auditorModel],
    authToken: token,
    costLimitPerSession: existingConfig.costLimitPerSession,
    costLimitDaily: existingConfig.costLimitDaily,
    maxConcurrentAudits: existingConfig.maxConcurrentAudits,
    created: new Date().toISOString(),
  };

  mkdirSync(HARNESS_ROOT, { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(configData, null, 2) + '\n', {
    mode: 0o600,
  });

  console.log(`\nConfiguration written to ${CONFIG_FILE}`);
  console.log('');
  console.log('Summary:');
  console.log(`  Port:     ${port}`);
  console.log(`  DB Root:  ${dbRoot}`);
  console.log(`  Model:    ${auditorModel}`);
  console.log(`  Token:    ${token}`);
  console.log('');
  console.log('Next steps:');
  console.log(`  1. Add to your shell profile:`);
  console.log(`     export PANOPTICON_TOKEN="${token}"`);
  console.log('  2. In your project directory, run:');
  console.log('     panopticon setup-project');
  console.log('  3. Start the daemon:');
  console.log('     panopticon start');
}

// ─── Main ────────────────────────────────────────────────────────────────────

/**
 * Main CLI dispatcher.
 *
 * Parses the command from argv and dispatches to the appropriate handler.
 * Returns an exit code (0 for success, 1 for error).
 *
 * @param argv - Raw process.argv array
 * @returns Exit code
 */
export async function main(argv: string[]): Promise<number> {
  const parsed = parseCommand(argv);
  slog.debug(`command=${parsed.command} args=${JSON.stringify(parsed.args)}`);

  try {
    switch (parsed.command) {
      case 'start':
        await cmdStart(parsed.args);
        return 0;

      case 'stop':
        await cmdStop();
        return 0;

      case 'status':
        await cmdStatus();
        return 0;

      case 'alerts':
        await cmdAlerts();
        return 0;

      case 'tool':
        await cmdTool(parsed.args);
        return 0;

      case 'invariant':
        cmdInvariant(parsed.args);
        return 0;

      case 'setup-project':
        cmdSetupProject(parsed.args);
        return 0;

      case 'setup-server':
        await cmdSetupServer();
        return 0;

      case 'help':
      case '--help':
      case '-h':
        printUsage();
        return 0;

      default:
        if (parsed.command) {
          console.error(`Unknown command: ${parsed.command}\n`);
        }
        printUsage();
        return 1;
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'ECONNREFUSED') {
      console.error('Daemon not running. Start with: panopticon start');
    } else if (err instanceof Error) {
      console.error(`Error: ${err.message}`);
    } else {
      console.error('An unexpected error occurred.');
    }
    return 1;
  }
}

// ─── CLI Guard ───────────────────────────────────────────────────────────────

const currentFile = realpathSync(fileURLToPath(import.meta.url));
const invokedFile = (() => { try { return process.argv[1] ? realpathSync(process.argv[1]) : ''; } catch { return process.argv[1] ?? ''; } })();
if (invokedFile === currentFile) {
  main(process.argv).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
