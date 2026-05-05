/**
 * Session Transcription Dump Pipeline (D8).
 *
 * Assembles session data from SQLite into a structured format suitable
 * for the auditor prompt. The dump includes a chronological timeline
 * of turns, tool calls, audits, and invariant changes.
 *
 * @module analysis/session-dump
 */

import type { Database } from 'better-sqlite3';
import { log } from '../logger.js';
import {
  getSession,
  getTurns,
  getToolCalls,
  getAudits,
  getInvariants,
  getInstanceState,
} from '../db/queries.js';

const slog = log.child('session-dump');

// ─── Types ───────────────────────────────────────────────────────────────────

/** Summary of an invariant for inclusion in a session dump. */
export interface InvariantSummary {
  /** Invariant ID */
  id: string;
  /** The invariant statement text */
  content: string;
  /** Current status (active, pending, etc.) */
  status: string;
  /** Who created this invariant */
  source: string;
}

/** A single entry in the session timeline. */
export interface TimelineEntry {
  /** ISO-8601 timestamp */
  timestamp: string;
  /** Entry type */
  type: 'turn' | 'tool_call' | 'audit' | 'invariant_change';
  /** Turn role (user, assistant, system) — only for type='turn' */
  role?: string;
  /** Turn content (trimmed) — only for type='turn' */
  content?: string;
  /** Tool name — only for type='tool_call' */
  toolName?: string;
  /** Tool input (trimmed) — only for type='tool_call' */
  toolInput?: string;
  /** Tool output (trimmed, max 500 chars from output_trimmed) — only for type='tool_call' */
  toolOutput?: string;
  /** Audit type — only for type='audit' */
  auditType?: string;
  /** Audit verdict — only for type='audit' */
  verdict?: string;
}

/** Full session transcription dump for behavioral analysis. */
export interface SessionDump {
  /** Session identifier */
  sessionId: string;
  /** Instance identifier */
  instanceId: string;
  /** Chronologically ordered timeline of all events */
  timeline: TimelineEntry[];
  /** Number of turns in this dump */
  turnCount: number;
  /** Number of tool calls in this dump */
  toolCallCount: number;
  /** Number of audits in this dump */
  auditCount: number;
  /** Active invariants at time of dump */
  invariants: InvariantSummary[];
  /** Session duration in milliseconds (first to last event) */
  durationMs: number;
}

/** Options for `dumpSession`. */
export interface DumpSessionOptions {
  /** Maximum number of turns to include (newest first if trimmed) */
  maxTurns?: number;
  /** Maximum characters for tool output trimming (default: 500) */
  maxToolOutputChars?: number;
}

// ─── Functions ───────────────────────────────────────────────────────────────

/**
 * Smart content trimming: if content exceeds maxChars, keeps the first
 * and last portions with a separator in the middle.
 *
 * @param content - Text to trim
 * @param maxChars - Maximum allowed length
 * @returns Trimmed text, or original if within limit
 */
export function trimContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;

  const separator = ' ... [trimmed] ... ';
  const available = maxChars - separator.length;

  if (available <= 0) {
    return content.slice(0, maxChars);
  }

  const headSize = Math.ceil(available / 2);
  const tailSize = Math.floor(available / 2);

  return content.slice(0, headSize) + separator + content.slice(-tailSize);
}

/**
 * Assembles a full session transcription dump from the database.
 *
 * Queries turns, tool calls, audits, and invariants, then builds a
 * chronologically ordered timeline. Supports optional turn limiting
 * and tool output trimming.
 *
 * @param db - Database connection
 * @param sessionId - Session to dump
 * @param options - Optional limits for turns and output size
 * @returns Complete session dump
 * @throws Error if session is not found
 */
export function dumpSession(
  db: Database,
  sessionId: string,
  options?: DumpSessionOptions,
): SessionDump {
  const maxToolOutputChars = options?.maxToolOutputChars ?? 500;

  // Get session info
  const session = getSession(db, sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  // Get instance ID from state
  const instanceIdRaw = getInstanceState(db, 'instance_id');
  const instanceId: string = instanceIdRaw
    ? (JSON.parse(instanceIdRaw) as string)
    : 'unknown';

  // Get turns (optionally limited)
  const turns = getTurns(db, sessionId, options?.maxTurns);

  // Get tool calls for the session
  const toolCalls = getToolCalls(db, sessionId);

  // Get audits for the session
  const audits = getAudits(db, sessionId);

  // Get active invariants
  const invariants = getInvariants(db, sessionId, 'active');

  // ── Build Timeline ──────────────────────────────────────────────────

  const timeline: TimelineEntry[] = [];

  // Add turns
  for (const turn of turns) {
    timeline.push({
      timestamp: turn.timestamp,
      type: 'turn',
      role: turn.role,
      content: turn.content ?? undefined,
    });
  }

  // Add tool calls
  for (const tc of toolCalls) {
    const rawOutput = tc.output_trimmed ?? tc.output ?? undefined;
    timeline.push({
      timestamp: tc.started_at,
      type: 'tool_call',
      toolName: tc.tool_name,
      toolInput: tc.input ?? undefined,
      toolOutput: rawOutput
        ? trimContent(rawOutput, maxToolOutputChars)
        : undefined,
    });
  }

  // Add audits
  for (const audit of audits) {
    let verdict: string | undefined;
    if (audit.findings) {
      try {
        const findings = JSON.parse(audit.findings) as { verdict?: string };
        verdict = findings.verdict;
      } catch {
        // malformed JSON — skip verdict extraction
      }
    }
    timeline.push({
      timestamp: audit.started_at,
      type: 'audit',
      auditType: audit.audit_type,
      verdict,
    });
  }

  // Sort chronologically
  timeline.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  // Calculate duration
  let durationMs = 0;
  if (timeline.length >= 2) {
    const first = new Date(timeline[0]!.timestamp).getTime();
    const last = new Date(timeline[timeline.length - 1]!.timestamp).getTime();
    durationMs = Math.max(0, last - first);
  }

  // Build invariant summaries
  const invariantSummaries: InvariantSummary[] = invariants.map((inv) => ({
    id: inv.id,
    content: inv.content,
    status: inv.status,
    source: inv.source,
  }));

  const dump = {
    sessionId,
    instanceId,
    timeline,
    turnCount: turns.length,
    toolCallCount: toolCalls.length,
    auditCount: audits.length,
    invariants: invariantSummaries,
    durationMs,
  };

  slog.debug(`composed session=${sessionId} turns=${dump.turnCount} tools=${dump.toolCallCount} audits=${dump.auditCount} duration=${durationMs}ms`);
  return dump;
}

/**
 * Formats a SessionDump as structured text for the auditor prompt.
 *
 * Produces a markdown-like document with clear sections for metadata,
 * active invariants, and a chronological timeline of all events.
 *
 * @param dump - The session dump to format
 * @returns Formatted text suitable for prompt injection
 */
export function formatForPrompt(dump: SessionDump): string {
  const lines: string[] = [];

  // Header
  lines.push(`=== SESSION ${dump.sessionId} ===`);
  lines.push(`Instance: ${dump.instanceId}`);
  lines.push(
    `Turns: ${dump.turnCount} | Tool Calls: ${dump.toolCallCount} | Audits: ${dump.auditCount}`,
  );
  lines.push(`Duration: ${dump.durationMs}ms`);
  lines.push('');

  // Active invariants
  if (dump.invariants.length > 0) {
    lines.push('=== ACTIVE INVARIANTS ===');
    for (const inv of dump.invariants) {
      lines.push(`- [${inv.id}] (${inv.source}) ${inv.content}`);
    }
    lines.push('');
  }

  // Timeline
  lines.push('=== TIMELINE ===');
  for (const entry of dump.timeline) {
    switch (entry.type) {
      case 'turn':
        lines.push(
          `--- [${entry.role?.toUpperCase() ?? 'UNKNOWN'}] ${entry.timestamp} ---`,
        );
        if (entry.content) {
          lines.push(entry.content);
        }
        break;

      case 'tool_call':
        lines.push(`  [TOOL: ${entry.toolName ?? 'unknown'}] ${entry.timestamp}`);
        if (entry.toolInput) {
          lines.push(`  INPUT: ${entry.toolInput}`);
        }
        if (entry.toolOutput) {
          lines.push(`  OUTPUT: ${entry.toolOutput}`);
        }
        break;

      case 'audit':
        lines.push(
          `  [AUDIT: ${entry.auditType ?? 'unknown'}] ${entry.timestamp} → ${entry.verdict ?? 'pending'}`,
        );
        break;

      case 'invariant_change':
        lines.push(`  [INVARIANT CHANGE] ${entry.timestamp}`);
        break;
    }
    lines.push('');
  }

  return lines.join('\n');
}
