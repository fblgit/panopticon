/**
 * Transcript recovery — reconstructs missed events from Claude Code
 * transcript JSONL files after daemon downtime.
 *
 * Claude Code writes a JSONL transcript to `transcript_path` (included
 * in hook payloads). If the daemon was down during part of a session,
 * this module parses the transcript and fills in any events missing
 * from the database (deduplicating by sequence number).
 *
 * @module daemon/recovery
 */

import { readFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { log } from '../logger.js';
import {
  createSession,
  getSession,
} from '../db/queries.js';

const slog = log.child('recovery');

// ─── Transcript line types ───────────────────────────────────────────────────

/** A single line parsed from the Claude Code JSONL transcript. */
interface TranscriptLine {
  /** Message type: user prompt, assistant response, tool use, etc. */
  type?: string;
  /** Role of the message sender. */
  role?: string;
  /** Text content of the message. */
  content?: string;
  /** Tool name, if this is a tool call entry. */
  tool_name?: string;
  /** Tool input, if this is a tool call entry. */
  tool_input?: Record<string, unknown>;
  /** Tool result, if this is a tool result entry. */
  tool_result?: string;
  /** Timestamp from the transcript. */
  timestamp?: string;
  /** Session ID if present. */
  session_id?: string;
  /** Sequence number from the transcript. */
  sequence_num?: number;
  /** Message object wrapper (some transcript formats nest content). */
  message?: {
    role?: string;
    content?: string | Array<{
      type?: string;
      text?: string;
      tool_use_id?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>;
  };
}

/** Summary of what was recovered during transcript processing. */
export interface RecoveryResult {
  /** Number of turns inserted from the transcript. */
  turnsRecovered: number;
  /** Number of tool calls inserted from the transcript. */
  toolCallsRecovered: number;
  /** Number of lines skipped (already existed in DB). */
  skipped: number;
  /** Total lines parsed from the transcript file. */
  totalLines: number;
}

// ─── Recovery function ───────────────────────────────────────────────────────

/**
 * Recover events from a Claude Code transcript JSONL file.
 *
 * Reads the transcript file line by line, parses each JSON entry,
 * extracts turns and tool calls, and inserts any that are missing
 * from the database. Deduplication is by `(session_id, sequence_num)`
 * unique constraint — if a turn with that sequence already exists,
 * it is skipped.
 *
 * @param db - Database connection
 * @param transcriptPath - Path to the JSONL transcript file
 * @param sessionId - Session ID to associate recovered events with
 * @returns Summary of the recovery operation
 */
export function recoverFromTranscript(
  db: Database,
  transcriptPath: string,
  sessionId: string,
): RecoveryResult {
  const result: RecoveryResult = {
    turnsRecovered: 0,
    toolCallsRecovered: 0,
    skipped: 0,
    totalLines: 0,
  };

  if (!existsSync(transcriptPath)) {
    slog.debug(`transcript not found: ${transcriptPath}`);
    return result;
  }

  slog.info(`recovering from transcript session=${sessionId} path=${transcriptPath}`);

  const raw = readFileSync(transcriptPath, 'utf-8');
  const lines = raw.split('\n').filter((line) => line.trim().length > 0);
  result.totalLines = lines.length;

  // Ensure session exists
  const existing = getSession(db, sessionId);
  if (!existing) {
    createSession(db, sessionId);
  }

  // Get existing sequence numbers to deduplicate
  const existingSeqs = new Set<number>();
  const seqRows = db.prepare(
    'SELECT sequence_num FROM turns WHERE session_id = ?',
  ).all(sessionId) as Array<{ sequence_num: number }>;
  for (const row of seqRows) {
    existingSeqs.add(row.sequence_num);
  }

  // Track the next sequence number for entries without one
  const maxSeqRow = db.prepare(
    'SELECT COALESCE(MAX(sequence_num), 0) AS max_seq FROM turns WHERE session_id = ?',
  ).get(sessionId) as { max_seq: number };
  let nextSeq = maxSeqRow.max_seq + 1;

  for (const line of lines) {
    let parsed: TranscriptLine;
    try {
      parsed = JSON.parse(line) as TranscriptLine;
    } catch {
      // Skip unparseable lines
      result.skipped++;
      continue;
    }

    const entries = extractEntriesFromLine(parsed);

    for (const entry of entries) {
      const seqNum = entry.sequenceNum ?? nextSeq;

      // Dedup: skip if this sequence already exists
      if (existingSeqs.has(seqNum)) {
        result.skipped++;
        continue;
      }

      if (entry.kind === 'turn') {
        try {
          // Use raw insert to control the sequence number
          const turnId = randomUUID();
          db.prepare(`
            INSERT INTO turns (id, session_id, sequence_num, role, content, hook_event)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(turnId, sessionId, seqNum, entry.role, entry.content ?? null, 'recovery');

          db.prepare('UPDATE sessions SET turn_count = turn_count + 1 WHERE id = ?').run(sessionId);

          existingSeqs.add(seqNum);
          nextSeq = Math.max(nextSeq, seqNum + 1);
          result.turnsRecovered++;
        } catch {
          // Unique constraint violation or other DB error — skip
          result.skipped++;
        }
      } else if (entry.kind === 'tool_call') {
        try {
          // Create a turn for the tool call
          const turnId = randomUUID();
          db.prepare(`
            INSERT INTO turns (id, session_id, sequence_num, role, content, hook_event)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(
            turnId, sessionId, seqNum, 'assistant',
            `[tool_use: ${entry.toolName}]`, 'recovery',
          );

          db.prepare('UPDATE sessions SET turn_count = turn_count + 1 WHERE id = ?').run(sessionId);

          // Insert the tool call record
          const toolCallId = randomUUID();
          db.prepare(`
            INSERT INTO tool_calls (id, turn_id, session_id, tool_name, input, output)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(
            toolCallId, turnId, sessionId, entry.toolName,
            entry.toolInput ?? null, entry.toolOutput ?? null,
          );

          db.prepare('UPDATE sessions SET tool_call_count = tool_call_count + 1 WHERE id = ?').run(sessionId);

          existingSeqs.add(seqNum);
          nextSeq = Math.max(nextSeq, seqNum + 1);
          result.toolCallsRecovered++;
        } catch {
          result.skipped++;
        }
      }
    }
  }

  slog.info(`recovery complete session=${sessionId} turns=${result.turnsRecovered} toolCalls=${result.toolCallsRecovered} skipped=${result.skipped} total=${result.totalLines}`);
  return result;
}

// ─── Entry extraction ────────────────────────────────────────────────────────

/** A normalized entry extracted from a transcript line. */
interface TranscriptEntry {
  kind: 'turn' | 'tool_call';
  role: string;
  content?: string;
  toolName: string;
  toolInput?: string;
  toolOutput?: string;
  sequenceNum?: number;
}

/**
 * Extract normalized entries from a parsed transcript line.
 *
 * Handles multiple transcript formats:
 * - Flat format: `{ role, content, type, tool_name, ... }`
 * - Nested message format: `{ message: { role, content: [...] } }`
 *
 * @param parsed - The parsed JSON line from the transcript
 * @returns Array of normalized entries
 */
function extractEntriesFromLine(parsed: TranscriptLine): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];

  const seqNum = parsed.sequence_num;

  // Handle nested message format
  if (parsed.message) {
    const msg = parsed.message;
    const role = msg.role ?? 'assistant';

    if (typeof msg.content === 'string') {
      entries.push({
        kind: 'turn',
        role,
        content: msg.content,
        toolName: '',
        sequenceNum: seqNum,
      });
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          entries.push({
            kind: 'turn',
            role,
            content: block.text,
            toolName: '',
            sequenceNum: seqNum,
          });
        } else if (block.type === 'tool_use' && block.name) {
          entries.push({
            kind: 'tool_call',
            role: 'assistant',
            toolName: block.name,
            toolInput: block.input ? JSON.stringify(block.input) : undefined,
            sequenceNum: seqNum,
          });
        }
      }
    }
    return entries;
  }

  // Handle flat format
  if (parsed.type === 'tool_use' || parsed.tool_name) {
    entries.push({
      kind: 'tool_call',
      role: 'assistant',
      toolName: parsed.tool_name ?? 'unknown',
      toolInput: parsed.tool_input ? JSON.stringify(parsed.tool_input) : undefined,
      toolOutput: parsed.tool_result,
      sequenceNum: seqNum,
    });
    return entries;
  }

  // Plain turn
  const role = parsed.role ?? (parsed.type === 'human' ? 'user' : parsed.type === 'assistant' ? 'assistant' : undefined);
  if (role && parsed.content) {
    entries.push({
      kind: 'turn',
      role,
      content: parsed.content,
      toolName: '',
      sequenceNum: seqNum,
    });
  }

  return entries;
}
