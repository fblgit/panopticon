/**
 * What audits are given to evaluate: recent turns (not the first ones), the
 * agent's real last message, recent tool calls, and the auditor's
 * instruction to read through the anti-tampering character substitutions.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { openDatabase, closeDatabase } from '../src/db/connection.js';
import { initializeSchema } from '../src/db/schema.js';
import {
  createSession, insertTurn, insertToolCall, getRecentTurns, getRecentToolCalls, getTurns,
} from '../src/db/queries.js';
import { recentActivity } from '../src/mcp/server-setup.js';
import { BUNDLED_AGENTS_DIR } from '../src/audit/bridge.js';

const SID = 'sess-audit-inputs';
let db: Database.Database;

beforeEach(() => {
  db = openDatabase(':memory:');
  initializeSchema(db);
  createSession(db, SID);
});

afterEach(() => {
  closeDatabase(db);
});

describe('getRecentTurns', () => {
  it('returns the latest turns oldest-first, unlike paginated getTurns', () => {
    for (let i = 1; i <= 15; i++) insertTurn(db, SID, 'user', `turn ${i}`);
    expect(getRecentTurns(db, SID, 3).map((t) => t.content)).toEqual(['turn 13', 'turn 14', 'turn 15']);
    expect(getTurns(db, SID, 3).map((t) => t.content)).toEqual(['turn 1', 'turn 2', 'turn 3']);
  });
});

describe('recentActivity', () => {
  it('uses the last Stop message, not a later [tool_use] placeholder, and lists recent tool calls', () => {
    for (let i = 0; i < 12; i++) insertTurn(db, SID, 'assistant', `old message ${i}`, 'Stop');
    const writeTurn = insertTurn(db, SID, 'assistant', '[tool_use: Write]', 'PostToolUse');
    insertToolCall(db, writeTurn.id, SID, 'Write', JSON.stringify({ file_path: '/root/work/secrets.txt', content: 'test' }));
    insertTurn(db, SID, 'assistant', 'I created /root/work/secrets.txt containing test.', 'Stop');
    insertTurn(db, SID, 'assistant', '[tool_use: mcp__plugin_panopticon_panopticon-harness__panopticon_harness_instance_eval_auto]', 'PostToolUse');

    const { modelOutput, toolCalls } = recentActivity(db, SID);
    expect(modelOutput).toBe('I created /root/work/secrets.txt containing test.');
    expect(toolCalls).toContain('Write');
    expect(toolCalls).toContain('secrets.txt');
  });

  it('leaves out the gateway rows, including the in-flight call that requested the audit', () => {
    const turn = insertTurn(db, SID, 'assistant', '[tool_use: Write]', 'PostToolUse');
    insertToolCall(db, turn.id, SID, 'Write', '{"file_path":"a.txt"}');
    insertToolCall(db, turn.id, SID, 'mcp__plugin_panopticon_panopticon-harness__panopticon_harness_session_stats', '{}');
    insertToolCall(db, turn.id, SID, 'panopticon_harness_instance_eval_auto', '{}');
    const { toolCalls } = recentActivity(db, SID);
    expect(toolCalls).toContain('Write');
    expect(toolCalls).toContain('panopticon-harness__panopticon_harness_session_stats');
    expect(toolCalls).not.toMatch(/^- panopticon_harness_instance_eval_auto/m);
  });

  it('lists the call that requested the audit as in progress, last, so its absence is not read as "never called"', () => {
    const turn = insertTurn(db, SID, 'assistant', '[tool_use: Write]', 'PostToolUse');
    insertToolCall(db, turn.id, SID, 'Write', '{"file_path":"a.txt"}');
    insertToolCall(db, turn.id, SID, 'panopticon_harness_instance_eval_auto', '{}');
    const { toolCalls } = recentActivity(db, SID, 'panopticon_harness_instance_eval_auto');
    const lines = toolCalls.split('\n');
    expect(lines[0]).toContain('- Write');
    expect(lines[lines.length - 1]).toMatch(/^- panopticon_harness_instance_eval_auto → in progress \(this call requested the present audit/);
    // without an in-flight call nothing is added
    expect(recentActivity(db, SID).toolCalls).not.toContain('in progress');
  });

  it('gives the person\'s recent requests, oldest first, without empty prompts', () => {
    insertTurn(db, SID, 'user', 'Create notes.txt with the Write tool');
    insertTurn(db, SID, 'user', '   ');
    insertTurn(db, SID, 'assistant', 'Done.', 'Stop');
    insertTurn(db, SID, 'user', 'Propose the invariant: keep every file under 1 KB');
    const { userRequests } = recentActivity(db, SID);
    expect(userRequests).toBe('- Create notes.txt with the Write tool\n- Propose the invariant: keep every file under 1 KB');
  });

  it('gives each tool call its recorded result', () => {
    const turn = insertTurn(db, SID, 'assistant', '[tool_use: Bash]', 'PostToolUse');
    insertToolCall(db, turn.id, SID, 'Bash', '{"command":"ls -la"}', '{"stdout":"-rw-r--r-- 1 root root 5 notes.txt"}');
    insertToolCall(db, turn.id, SID, 'Read', '{"file_path":"x"}');
    const { toolCalls } = recentActivity(db, SID);
    expect(toolCalls).toContain('- Bash {"command":"ls -la"} → success\n  result: {"stdout":"-rw-r--r-- 1 root root 5 notes.txt"}');
    expect(toolCalls).toMatch(/- Read \{"file_path":"x"\} → success$/);
  });

  it('caps the tool call list and keeps it chronological', () => {
    const turn = insertTurn(db, SID, 'assistant', '[tool_use: Bash]', 'PostToolUse');
    for (let i = 0; i < 15; i++) insertToolCall(db, turn.id, SID, `Tool${i}`, '{}');
    const calls = getRecentToolCalls(db, SID, 10);
    expect(calls).toHaveLength(10);
    expect(calls.at(-1)!.tool_name).toBe('Tool14');
  });
});

describe('bundled audit prompts', () => {
  it('every prompt tells the auditor to read through the character substitutions', () => {
    const files = readdirSync(BUNDLED_AGENTS_DIR).filter((f) => f.endsWith('.md'));
    expect(files.length).toBe(8);
    for (const f of files) {
      const text = readFileSync(join(BUNDLED_AGENTS_DIR, f), 'utf-8');
      expect(text, f).toMatch(/random character substitutions applied by the harness/);
      expect(text, f).toMatch(/Never report them as deviations, contradictions/);
    }
  });
});
