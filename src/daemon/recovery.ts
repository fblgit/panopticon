/**
 * Transcript recovery — records what a session did while the daemon was down.
 *
 * Hooks are HTTP calls to the daemon; while it is down they are lost. Claude
 * Code keeps writing the session's transcript (JSONL at `transcript_path`,
 * sent in every hook payload). When a session's first hook reaches a daemon
 * that started after the session's last recorded event, the transcript
 * entries timestamped inside that gap — after the last recorded event and
 * before the daemon started — are the missed ones; everything later was
 * recorded live. Those entries are inserted with their own timestamps.
 *
 * Transcript format (Claude Code JSONL): one object per line with `type`
 * (`user` | `assistant` | others), `timestamp` (ISO 8601, UTC), `isSidechain`,
 * and `message: { role, content }`, where `content` is a string (a prompt) or
 * an array of blocks (`text`, `tool_use` with `name`/`input`, `tool_result`,
 * `thinking`).
 *
 * @module daemon/recovery
 */

import { readFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { log } from '../logger.js';
import { createSession, getSession } from '../db/queries.js';

const slog = log.child('recovery');

/** One line of a Claude Code transcript (the fields recovery reads). */
interface TranscriptLine {
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  message?: {
    role?: string;
    content?: string | Array<{
      type?: string;
      text?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>;
  };
}

/** Summary of what was recovered. */
export interface RecoveryResult {
  /** Turns inserted (prompts and assistant text). */
  turnsRecovered: number;
  /** Tool calls inserted. */
  toolCallsRecovered: number;
  /** Transcript lines read. */
  totalLines: number;
}

/** Convert a transcript ISO timestamp to the database's format (UTC, no `Z`). */
function toDbTime(iso: string): string {
  return iso.replace(/Z$/, '');
}

/**
 * Insert the transcript entries timestamped after `after` (exclusive; null =
 * from the start) and before `before` (exclusive).
 *
 * @param db - Database connection
 * @param transcriptPath - The session's JSONL transcript
 * @param sessionId - Session the entries belong to
 * @param after - Last event already recorded for the session (DB format), or null
 * @param before - When the daemon started (DB format)
 */
export function recoverFromTranscript(
  db: Database,
  transcriptPath: string,
  sessionId: string,
  after: string | null,
  before: string,
): RecoveryResult {
  const result: RecoveryResult = { turnsRecovered: 0, toolCallsRecovered: 0, totalLines: 0 };
  if (!existsSync(transcriptPath)) return result;

  const lines = readFileSync(transcriptPath, 'utf-8').split('\n').filter((l) => l.trim().length > 0);
  result.totalLines = lines.length;
  if (!getSession(db, sessionId)) createSession(db, sessionId);

  const nextSeq = db.prepare(
    'SELECT COALESCE(MAX(sequence_num), 0) + 1 AS n FROM turns WHERE session_id = ?',
  );
  const insertTurnAt = db.prepare(`
    INSERT INTO turns (id, session_id, sequence_num, role, content, timestamp, hook_event)
    VALUES (?, ?, ?, ?, ?, ?, 'recovery')
  `);
  const insertCallAt = db.prepare(`
    INSERT INTO tool_calls (id, turn_id, session_id, tool_name, input, started_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const bump = db.prepare(`
    UPDATE sessions SET turn_count = turn_count + ?, tool_call_count = tool_call_count + ? WHERE id = ?
  `);

  const addTurn = (role: string, content: string, at: string): string => {
    const id = randomUUID();
    insertTurnAt.run(id, sessionId, (nextSeq.get(sessionId) as { n: number }).n, role, content, at);
    return id;
  };

  db.transaction(() => {
    for (const raw of lines) {
      let line: TranscriptLine;
      try {
        line = JSON.parse(raw) as TranscriptLine;
      } catch {
        continue;
      }
      if ((line.type !== 'user' && line.type !== 'assistant') || line.isSidechain || !line.timestamp || !line.message) {
        continue;
      }
      const at = toDbTime(line.timestamp);
      if ((after !== null && at <= after) || at >= before) continue;

      const content = line.message.content;
      if (line.type === 'user') {
        // A prompt is string content or text blocks; tool_result blocks are tool output.
        const text = typeof content === 'string'
          ? content
          : (content ?? []).filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n');
        if (text) {
          addTurn('user', text, at);
          result.turnsRecovered++;
        }
        continue;
      }
      for (const block of Array.isArray(content) ? content : []) {
        if (block.type === 'text' && block.text) {
          addTurn('assistant', block.text, at);
          result.turnsRecovered++;
        } else if (block.type === 'tool_use' && block.name) {
          const turnId = addTurn('assistant', `[tool_use: ${block.name}]`, at);
          insertCallAt.run(randomUUID(), turnId, sessionId, block.name,
            block.input ? JSON.stringify(block.input) : null, at);
          result.turnsRecovered++;
          result.toolCallsRecovered++;
        }
      }
    }
    bump.run(result.turnsRecovered, result.toolCallsRecovered, sessionId);
  })();

  if (result.turnsRecovered > 0) {
    slog.info(`recovered session=${sessionId} turns=${result.turnsRecovered} toolCalls=${result.toolCallsRecovered} ` +
      `window=(${after ?? 'start'}, ${before})`);
  }
  return result;
}

/**
 * Runs recovery once per session per daemon run: on the first hook of a
 * session that carries `transcript_path`, when the daemon started after the
 * session's last recorded event (or the session was never recorded).
 */
export class TranscriptRecovery {
  private readonly checked = new Set<string>();
  /** Daemon start, in the database's time format. */
  private readonly startedAt = new Date().toISOString().replace(/Z$/, '');

  constructor(private readonly db: Database) {}

  /** Call before the hook is recorded. Never throws. */
  onHook(hookName: string, payload: Record<string, unknown>): void {
    const sessionId = typeof payload['session_id'] === 'string' ? payload['session_id'] : null;
    const path = typeof payload['transcript_path'] === 'string' ? payload['transcript_path'] : null;
    if (!sessionId || !path || this.checked.has(sessionId)) return;
    this.checked.add(sessionId);
    // A session that starts now has no history to recover.
    if (hookName === 'session-start' && payload['source'] === 'startup') return;
    try {
      const last = this.db.prepare(
        'SELECT MAX(timestamp) AS t FROM turns WHERE session_id = ?',
      ).get(sessionId) as { t: string | null };
      if (last.t !== null && last.t >= this.startedAt) return;
      recoverFromTranscript(this.db, path, sessionId, last.t, this.startedAt);
    } catch (err) {
      slog.warn(`recovery failed session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
