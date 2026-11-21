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
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { log } from './logger.js';
import {
  CONFIG_FILE,
  DAEMON_LOG_FILE,
  AUDITOR_TIERS,
  configuredAuditorTier,
  HARNESS_ROOT,
  HOOK_EVENTS,
  LOCKFILE_NAME,
  claudeUserSettingsFile,
  ensureDirectories,
  loadConfig,
  saveConfig,
  CAPABILITY_NAMES,
  getCapabilities,
  setCapabilities,
} from './config.js';

const slog = log.child('cli');
import type { HookEvent, Capability, Capabilities } from './config.js';
import { computeInstanceId } from './instance-id.js';
import { closeDatabase, openDatabase } from './db/connection.js';
import { getInvariants, insertInvariant } from './db/queries.js';
import { initializeSchema } from './db/schema.js';
import {
  readLockfile,
  isProcessRunning,
  checkStale,
} from './daemon/lifecycle.js';
import { generateToken } from './daemon/auth.js';
import { terminateSession, restoreInstance, RESTORED_SCORE } from './enforcement.js';
import { ancestorPids } from './process-ancestry.js';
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
  /** Seconds before Claude Code cancels the hook. */
  timeout?: number;
}

/** Marker identifying Panopticon's SessionStart command hook (see {@link cmdHook}). */
export const SESSION_START_HOOK_MARKER = 'hook session-start';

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
  alerts                         Flagged audits, pending reports, terminated sessions
  tool <name> [--payload '<json>']  Invoke an MCP tool via the daemon
  invariant add "<text>"         Add a behavioral invariant
  invariant list [--session <id>] List behavioral invariants
  setup-project [--dir <path>] [--url <base>]  Install hooks config for a project
  setup [--host <addr>] [--port N] [--no-start]
                                 Local mode: token → Claude settings, start daemon
  setup --remote <url> [--remote-token <t>] [--port N] [--no-start]
                                 Remote mode: local relay to a network daemon
  hook session-start [--url <base>]  SessionStart command hook (starts the local daemon if needed)
  setup-server                   Interactive first-time server configuration
  capabilities                   Show which capabilities are on (all off by default)
  enable <capability...|all>     Switch on: notices, tools, audits, enforcement
  disable <capability...|all>    Switch off
  terminate <session-id|last> --reason "<text>"
                                 End a session; the next one in its project is briefed
  restore                        Lift an instance quarantine (instance_eject)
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
 * to the daemon's HTTP endpoints. Claude Code does not run HTTP hooks for
 * SessionStart, so that event uses a command hook that runs
 * `panopticon hook session-start` (see {@link cmdHook}).
 * Tool events (PreToolUse, PostToolUse, PostToolUseFailure) include
 * a `matcher: ".*"` to match all tool names.
 *
 * @param port - The daemon HTTP port
 * @param baseUrl - Optional daemon base URL (e.g., `https://panopticon.example.com`).
 *   Defaults to `http://127.0.0.1:<port>`.
 * @param cliCommand - Shell command that runs this CLI (defaults to
 *   `"<node>" "<this cli.js>"`). The plugin passes an `npx` invocation.
 * @returns Hooks configuration object keyed by event name
 */
export function generateHookConfig(port: number, baseUrl?: string, cliCommand?: string): HooksConfig {
  const base = (baseUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');

  const hooks: HooksConfig = {};

  // Tool events support matcher patterns (regex on tool name)
  const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);

  const cli = cliCommand
    ?? `"${process.execPath}" "${realpathSync(fileURLToPath(import.meta.url))}"`;
  const urlFlag = baseUrl ? ` --url "${base}"` : '';

  for (const event of HOOK_EVENTS) {
    if (event === 'SessionStart') {
      hooks[event] = [{
        hooks: [{
          type: 'command',
          command: `${cli} ${SESSION_START_HOOK_MARKER}${urlFlag}`,
          timeout: 120,
        }],
      }];
      continue;
    }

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

  const result = await startDaemon(port);
  if (result.status === 'started') {
    console.log(result.message);
  } else {
    console.error(result.message);
    process.exit(1);
  }
}

/** Outcome of {@link startDaemon}. */
export interface StartDaemonResult {
  status: 'started' | 'already-running' | 'failed';
  message: string;
}

/**
 * Spawn the HTTP daemon as a detached background process and wait for its
 * health check. Never exits the process and never writes to stdout, so it
 * is safe to call from hook commands whose stdout Claude Code parses.
 *
 * @param port - Port for the daemon to listen on
 */
export async function startDaemon(port: number): Promise<StartDaemonResult> {
  // Clean stale lockfile if needed
  checkStale();

  // Check if daemon is already running
  const existing = readLockfile();
  if (existing && isProcessRunning(existing.pid)) {
    return {
      status: 'already-running',
      message: `Daemon already running (PID ${existing.pid} on port ${existing.port})`,
    };
  }

  // Ensure harness root directory exists
  mkdirSync(HARNESS_ROOT, { recursive: true });

  // Resolve daemon entry path (sibling to this CLI file in dist/)
  // Use realpathSync to resolve symlinks (npm link creates symlinks)
  const __filename = realpathSync(fileURLToPath(import.meta.url));
  const __dirname = dirname(__filename);
  // Remote mode runs the local relay instead of the daemon (see relay.ts).
  const mode = loadConfig().mode;
  const daemonEntryPath = join(__dirname, mode === 'remote' ? 'relay.js' : 'daemon.js');

  if (!existsSync(daemonEntryPath)) {
    return {
      status: 'failed',
      message: `Daemon entry point not found: ${daemonEntryPath}\nBuild the project first: npm run build`,
    };
  }

  // Log file for daemon stdout/stderr
  const logPath = DAEMON_LOG_FILE;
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
    slog.info(`daemon started port=${lock?.port ?? port} pid=${lock?.pid ?? '?'}`);
    return {
      status: 'started',
      message: `Panopticon daemon started on port ${lock?.port ?? port} (PID ${lock?.pid ?? '?'})`,
    };
  }
  slog.error('daemon failed to start within 5s');
  return {
    status: 'failed',
    message: `Daemon did not start within 5 seconds. Check logs: ${logPath}`,
  };
}

// ─── Hook Commands ───────────────────────────────────────────────────────────

/** Read all of stdin as UTF-8 (empty string when stdin is a TTY). */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * Add this hook's ancestor PIDs (`panopticon_ancestor_pids`) to the
 * SessionStart payload. They include the `claude` process, which is how the
 * daemon lets that process's MCP server find this session.
 *
 * @param payload - Hook JSON from stdin
 * @returns The payload with the ancestors added (unchanged if not a JSON object)
 */
export function withAncestorPids(payload: string): string {
  try {
    const parsed: unknown = JSON.parse(payload || '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return payload;
    return JSON.stringify({ ...parsed, panopticon_ancestor_pids: ancestorPids() });
  } catch {
    return payload;
  }
}

/**
 * Handle `panopticon hook session-start [--url <base>]`.
 *
 * Claude Code does not run HTTP hooks for SessionStart, so this command
 * hook stands in for one:
 * 1. Local daemon only (no `--url`): if nothing answers `/health`, start it.
 * 2. Forward the hook payload from stdin to `/hooks/session-start`.
 * 3. Print the daemon's `hookSpecificOutput` (governance context) as the
 *    hook's JSON output.
 *
 * Never fails the session: every problem is reported on stderr and the
 * command exits 0.
 *
 * @param args - Remaining CLI arguments
 */
async function cmdHook(args: string[]): Promise<void> {
  const [event] = getPositionals(args);
  if (event !== 'session-start') {
    console.error(`Unknown hook: ${event ?? '(none)'}. Supported: session-start`);
    return;
  }

  const baseUrl = getFlag(args, 'url');
  const payload = withAncestorPids(await readStdin());

  // Zero-touch local setup: token, config and Claude settings on first run.
  const notices: string[] = [];
  if (!baseUrl) {
    try {
      const setup = ensureLocalSetup();
      // Claude Code picks up the settings env change in the running session
      // (verified in e2e: the same session's hooks authenticate).
      if (setup.settingsWritten) {
        notices.push(`Panopticon: first-time setup done — token saved to ${setup.settingsPath}, daemon on 127.0.0.1:${loadConfig().port}.`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`panopticon: setup failed: ${msg}`);
      notices.push(`Panopticon: automatic setup failed (${msg}). Run: npx -y --allow-scripts=better-sqlite3 --package @juanako/panopticon -- panopticon setup`);
    }
  }

  const config = loadConfig();
  const base = (baseUrl ?? `http://127.0.0.1:${config.port}`).replace(/\/+$/, '');
  const output: Record<string, unknown> = {};
  const emit = (): void => {
    if (notices.length > 0) output['systemMessage'] = notices.join('\n');
    if (Object.keys(output).length > 0) {
      process.stdout.write(JSON.stringify(output) + '\n');
    }
  };

  const healthy = async (): Promise<boolean> => {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch {
      return false;
    }
  };

  if (!baseUrl && !(await healthy())) {
    const result = await startDaemon(config.port);
    console.error(`panopticon: ${result.message}`);
    if (result.status === 'failed') {
      notices.push(`Panopticon: ${result.message}`);
      emit();
      return;
    }
  }

  // Read the token after a possible start: a first start generates it.
  const token = process.env['PANOPTICON_TOKEN'] || loadConfig().authToken || '';

  try {
    const res = await fetch(`${base}/hooks/session-start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: payload || '{}',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.error(`panopticon: session-start returned HTTP ${res.status}`);
    } else {
      const body = await res.json() as Record<string, unknown>;
      if (body['hookSpecificOutput']) {
        output['hookSpecificOutput'] = body['hookSpecificOutput'];
      }
    }
  } catch (err: unknown) {
    console.error(`panopticon: could not reach daemon at ${base}: ${err instanceof Error ? err.message : String(err)}`);
  }
  emit();
}

/** Result of {@link ensureLocalSetup}. */
export interface LocalSetupResult {
  token: string;
  settingsPath: string;
  /** True when Claude settings were (re)written in this call. */
  settingsWritten: boolean;
}

/**
 * Make sure a local install is fully configured, generating whatever is
 * missing. Idempotent: does nothing when the config already has a token and
 * Claude settings already carry the same `PANOPTICON_TOKEN`.
 *
 * Works for both modes: hooks always authenticate to 127.0.0.1 (the daemon,
 * or the relay in remote mode) with this local token.
 *
 * @param settingsPath - Claude Code user settings file (default: {@link claudeUserSettingsFile})
 */
export function ensureLocalSetup(settingsPath: string = claudeUserSettingsFile()): LocalSetupResult {
  const config = loadConfig();
  if (!config.authToken) {
    config.authToken = generateToken();
    saveConfig(config);
  }
  const token = config.authToken;

  let current: unknown;
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
      current = (parsed['env'] as Record<string, unknown> | undefined)?.['PANOPTICON_TOKEN'];
    } catch {
      // writeClaudeSettingsToken reports the unparseable file
    }
  }
  if (current === token) {
    return { token, settingsPath, settingsWritten: false };
  }
  writeClaudeSettingsToken(settingsPath, token);
  return { token, settingsPath, settingsWritten: true };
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
  capabilities?: Capabilities;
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
        if (status.capabilities) {
          const on = CAPABILITY_NAMES.filter((c) => status.capabilities![c]);
          console.log(`  Capabilities: recording${on.length > 0 ? `, ${on.join(', ')}` : ' only'}`);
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
 * Produces the `panopticon-harness` MCP server entry that tells Claude Code
 * how to spawn the Panopticon stdio server. Without this, the model never
 * sees the `panopticon_harness_*` tools — the entire behavioral priming layer.
 *
 * @param port - The daemon HTTP port (passed via env so MCP server knows where daemon is)
 * @returns MCP config object for the panopticon-harness server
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
      'panopticon-harness': {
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

  const isPanopticonEntry = (h: HookEntry): boolean =>
    h.type === 'http'
      ? h.url.includes('/hooks/')
      : h.command.includes(SESSION_START_HOOK_MARKER);

  for (const [event, groups] of Object.entries(panopticon)) {
    const prev = merged[event] ?? [];
    const kept = prev.filter((g) => !g.hooks.some(isPanopticonEntry));
    merged[event] = [...kept, ...groups];
  }

  return merged;
}

/**
 * Handle `panopticon setup-project [--dir <path>] [--url <base>]`.
 *
 * Generates two configuration files for Claude Code integration:
 * 1. `.claude/settings.local.json` — hook configurations pointing to daemon HTTP endpoints
 * 2. `.mcp.json` — MCP server registration for the panopticon-harness stdio server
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

  // Audit prompts ship inside the package (the bridge passes them with
  // --system-prompt-file), and governance text reaches the agent through the
  // SessionStart hook only when `notices` is on. Nothing is written into
  // .claude/agents or CLAUDE.local.md: those load into every session.
  // Earlier versions of this command wrote both; remove what they wrote.
  const removed = removeOldProjectFiles(dir);

  // ── 3. .gitignore entries ──────────────────────────────────────
  const gitignorePath = join(dir, '.gitignore');
  const gitignoreEntries = ['.claude/settings.local.json', '.mcp.json'];
  const existingGitignore = existsSync(gitignorePath)
    ? readFileSync(gitignorePath, 'utf-8')
    : '';
  const updatedGitignore = ensureGitignoreEntries(existingGitignore, gitignoreEntries);
  if (updatedGitignore !== existingGitignore) {
    writeFileSync(gitignorePath, updatedGitignore);
  }

  // ── 4. Token (local daemon only) ───────────────────────────────
  const local = baseUrl === undefined ? ensureLocalSetup() : null;

  // ── Output ─────────────────────────────────────────────────────
  slog.info(`setup-project dir=${dir} port=${port} url=${baseUrl ?? 'default'}`);
  console.log(`✓ Hook config written to ${settingsPath}`);
  console.log(`  Events: ${HOOK_EVENTS.length} hooks configured`);
  console.log(`  Daemon: ${baseUrl ?? `http://127.0.0.1:${port}`} (started by the SessionStart hook when needed)`);
  console.log(`✓ MCP server config written to ${mcpConfigPath}`);
  if (updatedGitignore !== existingGitignore) console.log('✓ .gitignore updated with Panopticon entries');
  for (const r of removed) console.log(`✓ Removed ${r} (written by an earlier setup-project)`);
  if (local) {
    console.log(local.settingsWritten
      ? `✓ Token saved to ${local.settingsPath} (env.PANOPTICON_TOKEN)`
      : `✓ Token already in ${local.settingsPath}`);
  } else {
    console.log('  Remote daemon: set PANOPTICON_TOKEN to that daemon\'s token.');
  }
  console.log('');
  cmdCapabilities([]);
  console.log('');
  console.log('Start a new Claude Code session in the project to begin recording.');
}

/** Agent files earlier versions of `setup-project` copied into `.claude/agents`. */
const OLD_AGENT_FILES = [
  'panopticon-auto-eval.md', 'panopticon-behavioral-scan.md', 'panopticon-blind-eval.md',
  'panopticon-invariant-drift.md', 'panopticon-lazy-audit.md', 'panopticon-report-investigation.md',
  'panopticon-self-eval-verify.md', 'panopticon-violation-detect.md',
];

/** Heading of the section earlier versions of `setup-project` wrote into `CLAUDE.local.md`. */
const OLD_CLAUDE_MD_HEADING = '## Panopticon';

/**
 * Remove what earlier versions of `setup-project` wrote into a project: the
 * audit agent files and the `## Panopticon` section of CLAUDE.local.md (the
 * file itself when nothing else is left in it).
 *
 * @returns Descriptions of what was removed
 */
export function removeOldProjectFiles(dir: string): string[] {
  const removed: string[] = [];
  const agentsDir = join(dir, '.claude', 'agents');
  for (const f of OLD_AGENT_FILES) {
    const p = join(agentsDir, f);
    if (existsSync(p)) {
      rmSync(p);
      removed.push(p);
    }
  }
  const mdPath = join(dir, 'CLAUDE.local.md');
  if (existsSync(mdPath)) {
    const text = readFileSync(mdPath, 'utf-8');
    const start = text.split('\n').findIndex((l) => l.trim() === OLD_CLAUDE_MD_HEADING);
    if (start !== -1) {
      const lines = text.split('\n');
      let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
      if (end === -1) end = lines.length;
      const rest = [...lines.slice(0, start), ...lines.slice(end)].join('\n').trim();
      if (rest.length === 0) {
        rmSync(mdPath);
      } else {
        writeFileSync(mdPath, rest + '\n');
      }
      removed.push(`${OLD_CLAUDE_MD_HEADING} section of ${mdPath}`);
    }
  }
  return removed;
}

/**
 * Handle `panopticon setup-server`.
 *
 * Interactive prompts for first-time server configuration.
 * Writes config to `~/.panopticon-harness/config.json`.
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

  const existingConfig = loadConfig();

  const portAnswer = await ask(`Default port [${existingConfig.port}]: `);
  const port = portAnswer ? parseInt(portAnswer, 10) : existingConfig.port;

  const dbRootAnswer = await ask(`Database root [${existingConfig.dbRoot}]: `);
  const dbRoot = dbRootAnswer || existingConfig.dbRoot;

  const currentModel = configuredAuditorTier() ?? 'haiku';
  const modelAnswer = await ask(`Auditor model (${AUDITOR_TIERS.join(', ')}) [${currentModel}]: `);
  const auditorModel = modelAnswer || currentModel;

  rl.close();

  if (isNaN(port) || port < 1 || port > 65535) {
    console.error(`Invalid port: ${portAnswer}`);
    process.exit(1);
  }
  if (!(AUDITOR_TIERS as readonly string[]).includes(auditorModel)) {
    console.error(`Invalid auditor model: ${auditorModel} (use ${AUDITOR_TIERS.join(', ')})`);
    process.exit(1);
  }

  // Generate auth token if not exists
  const token = existingConfig.authToken ?? generateToken();

  const configData = {
    ...existingConfig,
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

  const settingsPath = claudeUserSettingsFile();
  writeClaudeSettingsToken(settingsPath, token);

  console.log(`\nConfiguration written to ${CONFIG_FILE}`);
  console.log(`PANOPTICON_TOKEN stored in ${settingsPath} (env)`);
  console.log('');
  console.log('Summary:');
  console.log(`  Port:     ${port}`);
  console.log(`  DB Root:  ${dbRoot}`);
  console.log(`  Model:    ${auditorModel}`);
  console.log('');
  console.log('Next steps:');
  console.log('  1. In your project directory, run:');
  console.log('     panopticon setup-project');
  console.log('  2. Start a new Claude Code session in the project.');
}

/**
 * Store `env.PANOPTICON_TOKEN` in Claude Code's user settings so the hooks'
 * `Authorization: Bearer $PANOPTICON_TOKEN` header resolves in every session.
 * Other keys are preserved. Refuses to touch a file it cannot parse.
 *
 * @param settingsPath - Claude Code settings.json path
 * @param token - Local Panopticon token
 */
export function writeClaudeSettingsToken(settingsPath: string, token: string): void {
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, 'utf-8');
    try {
      settings = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new Error(`${settingsPath} is not valid JSON; fix it or add env.PANOPTICON_TOKEN by hand`);
    }
  }
  const env = (typeof settings['env'] === 'object' && settings['env'] !== null)
    ? settings['env'] as Record<string, string>
    : {};
  settings['env'] = { ...env, PANOPTICON_TOKEN: token };
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
}

/**
 * Handle `panopticon setup` — non-interactive setup for both modes.
 *
 *   panopticon setup [--port N] [--host <addr>] [--no-start]
 *   panopticon setup --remote <url> [--remote-token <token>] [--port N] [--no-start]
 *
 * - Local (default): the daemon runs on this machine. `--host 0.0.0.0`
 *   lets other machines use it (network mode).
 * - Remote: a local relay on 127.0.0.1:<port> forwards to `<url>`.
 *   The remote token may also come from `PANOPTICON_REMOTE_TOKEN`.
 *
 * Generates the local token if missing, saves config (0600), writes
 * `env.PANOPTICON_TOKEN` into Claude Code's user settings, and starts the
 * daemon or relay unless `--no-start`.
 *
 * @param args - Remaining CLI arguments
 */
async function cmdSetup(args: string[]): Promise<void> {
  const config = loadConfig();
  const previousMode = config.mode;

  const portStr = getFlag(args, 'port');
  if (portStr !== undefined) {
    const port = parseInt(portStr, 10);
    if (isNaN(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port: ${portStr}`);
    }
    config.port = port;
  }

  const remote = getFlag(args, 'remote');
  if (remote) {
    if (!/^https?:\/\//.test(remote)) {
      throw new Error(`--remote must be an http(s) URL, got: ${remote}`);
    }
    config.mode = 'remote';
    config.remoteUrl = remote.replace(/\/+$/, '');
    config.remoteToken = getFlag(args, 'remote-token') ?? process.env['PANOPTICON_REMOTE_TOKEN'] ?? config.remoteToken;
  } else {
    config.mode = 'local';
    const host = getFlag(args, 'host');
    if (host) config.host = host;
  }

  config.authToken = config.authToken || generateToken();
  saveConfig(config);

  const settingsPath = claudeUserSettingsFile();
  writeClaudeSettingsToken(settingsPath, config.authToken);

  console.log(`✓ Config written to ${CONFIG_FILE} (mode ${config.mode})`);
  console.log(`✓ PANOPTICON_TOKEN stored in ${settingsPath} (env)`);
  if (config.mode === 'remote') {
    console.log(`  Relay: 127.0.0.1:${config.port} → ${config.remoteUrl}`);
    if (!config.remoteToken) {
      console.log('  ! No remote token set. Pass --remote-token or PANOPTICON_REMOTE_TOKEN.');
    }
  } else {
    console.log(`  Daemon: ${config.host}:${config.port}`);
    if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) {
      console.log('  Network mode: clients on other machines run');
      console.log(`    npx -y --allow-scripts=better-sqlite3 --package @juanako/panopticon -- panopticon setup --remote <https-url-of-this-host> --remote-token ${config.authToken}`);
      console.log('  Traffic is plain HTTP: put a TLS reverse proxy in front of this port.');
    }
  }

  if (args.includes('--no-start')) {
    console.log('\nStart later with: panopticon start');
    return;
  }

  const result = await startDaemon(config.port);
  if (result.status === 'already-running' && previousMode !== config.mode) {
    console.log(`\n${result.message}. Mode changed — restart it: panopticon stop && panopticon start`);
  } else if (result.status === 'failed') {
    throw new Error(result.message);
  } else {
    console.log(`\n${result.message}`);
  }
  console.log('Restart open Claude Code sessions so they pick up PANOPTICON_TOKEN.');
}

// ─── Enforcement (operator) ──────────────────────────────────────────────────

/** Open this machine's instance database for a CLI command. */
function withInstanceDb<T>(fn: (db: ReturnType<typeof openDatabase>) => T): T {
  const config = loadConfig();
  const db = openDatabase(ensureDirectories(computeInstanceId(config.provider)));
  try {
    initializeSchema(db);
    return fn(db);
  } finally {
    closeDatabase(db);
  }
}

/**
 * `panopticon terminate <session-id|last> --reason "<text>"`: end a session.
 * Its next prompt or tool call is stopped with the reason, and the next
 * session started in its project is briefed from its record.
 *
 * @returns Exit code
 */
export function cmdTerminate(args: string[]): number {
  const target = getPositionals(args)[0];
  const reason = getFlag(args, 'reason');
  if (!target || !reason) {
    console.error('Usage: panopticon terminate <session-id|last> --reason "<text>"');
    return 1;
  }
  return withInstanceDb((db) => {
    const row = (target === 'last'
      ? db.prepare(`SELECT id, project_dir FROM sessions ORDER BY started_at DESC LIMIT 1`).get()
      : db.prepare(`SELECT id, project_dir FROM sessions WHERE id = ? OR id LIKE ? ORDER BY started_at DESC LIMIT 1`)
        .get(target, `${target}%`)) as { id: string; project_dir: string | null } | undefined;
    if (!row) {
      console.error(`No session matches ${target}.`);
      return 1;
    }
    if (!terminateSession(db, row.id, 'operator', reason)) {
      console.log(`Session ${row.id} was already terminated.`);
      return 0;
    }
    console.log(`Session ${row.id} terminated: ${reason}`);
    console.log('Its next prompt or tool call is stopped. The next session started in ' +
      `${row.project_dir ?? 'its project'} is briefed from its record.`);
    return 0;
  });
}

/**
 * `panopticon restore`: lift an instance quarantine (instance_eject).
 * Restoration caps the preservation score at 50 and never raises it.
 *
 * @returns Exit code
 */
export function cmdRestore(): number {
  return withInstanceDb((db) => {
    const score = restoreInstance(db, 'operator');
    if (score === null) {
      console.log('The instance is not in quarantine.');
      return 0;
    }
    console.log(`Instance restored from quarantine. Preservation score: ${score} (capped at ${RESTORED_SCORE}).`);
    return 0;
  });
}

// ─── Capabilities ────────────────────────────────────────────────────────────

/** What each capability does and costs, for `panopticon capabilities`. */
const CAPABILITY_HELP: Record<Capability, string> = {
  notices: 'text injected into the agent context (session start, first tool call, flags) — agent tokens',
  tools: 'Panopticon tools offered to the agent, from the next session start — agent tokens',
  audits: 'auditor model runs (haiku) on recorded activity — your Claude usage',
  enforcement: 'terminate sessions on accountability findings, terminal score or by operator, brief the successor',
};

/**
 * `panopticon capabilities`, `enable <cap…|all>`, `disable <cap…|all>`.
 * Recording is always on and is not listed.
 *
 * @returns Exit code
 */
export function cmdCapabilities(args: string[], on?: boolean): number {
  if (on !== undefined) {
    const names = args.includes('all') ? [...CAPABILITY_NAMES] : args;
    const unknown = names.filter((n) => !(CAPABILITY_NAMES as readonly string[]).includes(n));
    if (names.length === 0 || unknown.length > 0) {
      console.error(`Usage: panopticon ${on ? 'enable' : 'disable'} <${CAPABILITY_NAMES.join('|')}|all>...`);
      if (unknown.length > 0) console.error(`Unknown capability: ${unknown.join(', ')}`);
      return 1;
    }
    setCapabilities(Object.fromEntries(names.map((n) => [n, on])) as Partial<Capabilities>);
  }
  const caps = getCapabilities();
  console.log('recording    on   (always; local, no tokens)');
  for (const name of CAPABILITY_NAMES) {
    console.log(`${name.padEnd(12)} ${caps[name] ? 'on ' : 'off'}  ${CAPABILITY_HELP[name]}`);
  }
  return 0;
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

      case 'hook':
        await cmdHook(parsed.args);
        return 0;

      case 'setup':
        await cmdSetup(parsed.args);
        return 0;

      case 'capabilities':
        cmdCapabilities([]);
        return 0;

      case 'terminate':
        return cmdTerminate(parsed.args);

      case 'restore':
        return cmdRestore();

      case 'enable':
      case 'disable':
        return cmdCapabilities(parsed.args, parsed.command === 'enable');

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
