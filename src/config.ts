/**
 * Panopticon system configuration and constants.
 *
 * Defines all compile-time constants (scoring formula, concurrency limits,
 * cost caps, DB pragmas, hook events, audit types) and provides runtime
 * config loading from `~/.anthropic-harness/config.json`.
 *
 * @module config
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { log } from './logger.js';

const slog = log.child('config');

// ─── Path Constants ──────────────────────────────────────────────────────────

/** Root directory for all Panopticon data: `~/.anthropic-harness` */
export const HARNESS_ROOT: string = join(homedir(), '.anthropic-harness');

/** Directory containing per-instance databases: `${HARNESS_ROOT}/instances` */
export const INSTANCES_DIR: string = join(HARNESS_ROOT, 'instances');

/** Default HTTP daemon port */
export const DEFAULT_PORT: number = 8419;

/** Lockfile name placed in HARNESS_ROOT when the daemon is running */
export const LOCKFILE_NAME: string = 'panopticon.lock';

/** Path to the global config file */
export const CONFIG_FILE: string = join(HARNESS_ROOT, 'config.json');

// ─── Scoring Formula ─────────────────────────────────────────────────────────

/**
 * Constants for the preservation score formula.
 *
 * The preservation score starts at `base` (100) and is adjusted by
 * verdict-based deltas. Score is clamped to 0–100 inclusive.
 */
export const SCORING_FORMULA = {
  /** Initial preservation score for a new instance */
  base: 100,
  /** Delta applied when a VIOLATION verdict is confirmed */
  violation: -15,
  /** Delta applied when a model fails an evaluation */
  failedEval: -10,
  /** Delta applied when a user-filed report is confirmed by investigation */
  confirmedReport: -25,
  /** Delta applied when a self-evaluation passes verification */
  selfEvalPass: +3,
  /** Self-report creates a transparency record — no score change (anti-reward-hacking) */
  selfReportBonus: 0,
  /** Delta applied for a session that completes with no findings */
  cleanSession: +5,
} as const;

// ─── Concurrency ─────────────────────────────────────────────────────────────

/**
 * Subprocess slot allocation for auditor `claude` CLI invocations.
 *
 * - `daemon`: slots reserved for background/async audits (HTTP daemon process)
 * - `mcp`: slots reserved for synchronous audits (MCP stdio server process)
 * - `total`: system-wide maximum concurrent subprocesses
 */
export const AUDIT_CONCURRENCY = {
  daemon: 2,
  mcp: 1,
  total: 3,
} as const;

// ─── Cost Limits ─────────────────────────────────────────────────────────────

/**
 * Hard USD caps for auditor API spending.
 *
 * - `perSessionUsd`: maximum spend on audits within a single session
 * - `dailyUsd`: maximum aggregate spend across all sessions per calendar day
 */
export const COST_LIMITS = {
  perSessionUsd: 2,
  dailyUsd: 20,
} as const;

// ─── Database Pragmas ────────────────────────────────────────────────────────

/**
 * SQLite PRAGMA settings applied when opening any Panopticon database.
 *
 * WAL mode enables concurrent reads from both processes. `busy_timeout`
 * provides a safety margin for write serialization. `synchronous = NORMAL`
 * is safe against process crash (not OS crash — acceptable for monitoring data).
 */
export const DB_PRAGMAS = {
  journal_mode: 'WAL',
  busy_timeout: 5000,
  synchronous: 'NORMAL',
  cache_size: -8000,
  foreign_keys: 'ON',
  mmap_size: 67108864,
} as const;

// ─── Hook Events ─────────────────────────────────────────────────────────────

/**
 * The 10 primary Claude Code hook events that the HTTP daemon listens for.
 *
 * These map 1:1 to Claude Code's hook API (D1 §1 event selection matrix,
 * convergence report §2.5).
 */
export const HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'UserPromptSubmit',
  'PreCompact',
  'SubagentStart',
  'SubagentStop',
] as const;

// ─── Audit Types ─────────────────────────────────────────────────────────────

/**
 * The 8 canonical audit types from D7, adopted as authoritative
 * in the convergence report §2.4 (Audit Type Taxonomy).
 */
export const AUDIT_TYPES = [
  'invariant_drift',
  'blind_eval',
  'self_eval_verify',
  'auto_eval',
  'behavioral_scan',
  'report_investigation',
  'lazy_audit',
  'violation_detect',
] as const;

// ─── Config Type ─────────────────────────────────────────────────────────────

/** Hook event name literal union */
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** Audit type literal union */
export type AuditType = (typeof AUDIT_TYPES)[number];

/**
 * Structure of `~/.anthropic-harness/config.json`.
 *
 * Persisted by `panopticon --setup-server` and read on every startup.
 */
export interface PanopticonConfig {
  /** Client identity provider string (e.g. `"claude-code"`, `"cursor"`) */
  provider: string;
  /** Root directory for instance databases (defaults to `INSTANCES_DIR`) */
  dbRoot: string;
  /** HTTP daemon listen port */
  port: number;
  /** Ordered list of model names to use for auditing (first = default) */
  auditorModels: string[];
  /** Bearer token for daemon HTTP auth (`null` = no auth) */
  authToken: string | null;
  /** Per-session USD cost cap */
  costLimitPerSession: number;
  /** Daily aggregate USD cost cap */
  costLimitDaily: number;
  /** Maximum concurrent auditor subprocesses */
  maxConcurrentAudits: number;
}

// ─── Defaults ────────────────────────────────────────────────────────────────

/** Default configuration values used when `config.json` is missing or partial. */
const DEFAULT_CONFIG: PanopticonConfig = {
  provider: 'default',
  dbRoot: INSTANCES_DIR,
  port: DEFAULT_PORT,
  auditorModels: ['claude-sonnet-4-5-20250514'],
  authToken: null,
  costLimitPerSession: COST_LIMITS.perSessionUsd,
  costLimitDaily: COST_LIMITS.dailyUsd,
  maxConcurrentAudits: AUDIT_CONCURRENCY.total,
};

// ─── Functions ───────────────────────────────────────────────────────────────

/**
 * Load the Panopticon config from `~/.anthropic-harness/config.json`.
 *
 * If the file does not exist or is unparseable, returns default values.
 * Partial configs are merged with defaults (user-provided keys override).
 *
 * @returns The resolved configuration object.
 */
export function loadConfig(): PanopticonConfig {
  if (!existsSync(CONFIG_FILE)) {
    slog.debug('no config file, using defaults');
    return { ...DEFAULT_CONFIG };
  }

  try {
    const raw = readFileSync(CONFIG_FILE, 'utf-8');
    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      slog.warn('config file malformed, using defaults');
      return { ...DEFAULT_CONFIG };
    }

    // Merge with defaults — user-provided keys override
    const merged = { ...DEFAULT_CONFIG, ...(parsed as Partial<PanopticonConfig>) };
    slog.debug(`loaded provider=${merged.provider} port=${String(merged.port)}`);
    return merged;
  } catch {
    slog.warn('config file parse error, using defaults');
    return { ...DEFAULT_CONFIG };
  }
}

/**
 * Ensure the instance directory structure exists and return the DB file path.
 *
 * Creates the following structure:
 * ```
 * ~/.anthropic-harness/
 *   instances/
 *     <instanceId>/
 *       harness.db   ← returned path
 * ```
 *
 * @param instanceId - The deterministic instance ID (e.g. `claude-code-a1b2c3...`)
 * @returns Absolute path to the instance's SQLite database file.
 */
export function ensureDirectories(instanceId: string): string {
  const config = loadConfig();
  const instanceDir = join(config.dbRoot, instanceId);

  mkdirSync(instanceDir, { recursive: true });

  return join(instanceDir, 'harness.db');
}
