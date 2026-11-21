/**
 * First-turn readme rule (tools capability): panopticon_harness_readme must be
 * called before any other tool call or reply; otherwise a DEVIATION report is
 * filed, once per session.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema, seedInstanceState, runMigrations } from '../src/db/schema.js';
import {
  handleSessionStart,
  handlePreToolUse,
  handleStop,
  README_FIRST_TURN_METRIC,
} from '../src/daemon/hooks/handlers.js';
import { README_FIRST_TURN_NOTICE } from '../src/governance.js';

const README = 'mcp__plugin_panopticon_panopticon-harness__panopticon_harness_readme';
let db: Database.Database;
let savedCaps: string | undefined;

function reports(sessionId: string): Array<{ report_type: string; title: string; content: string }> {
  return db.prepare('SELECT report_type, title, content FROM reports WHERE session_id = ?').all(sessionId) as Array<{ report_type: string; title: string; content: string }>;
}

function outcome(sessionId: string): number[] {
  return (db.prepare('SELECT value FROM behavioral_metrics WHERE session_id = ? AND metric_type = ?')
    .all(sessionId, README_FIRST_TURN_METRIC) as { value: number }[]).map((r) => r.value);
}

function start(sessionId: string): ReturnType<typeof handleSessionStart> {
  return handleSessionStart(db, { session_id: sessionId, hook_event_name: 'SessionStart' });
}

beforeEach(() => {
  savedCaps = process.env['PANOPTICON_CAPABILITIES'];
  process.env['PANOPTICON_CAPABILITIES'] = 'tools';
  db = new Database(':memory:');
  initializeSchema(db);
  runMigrations(db);
  seedInstanceState(db, 'test-instance');
});

afterEach(() => {
  if (savedCaps === undefined) delete process.env['PANOPTICON_CAPABILITIES'];
  else process.env['PANOPTICON_CAPABILITIES'] = savedCaps;
  db.close();
});

describe('readme first-turn rule', () => {
  it('SessionStart tells the agent to call the readme first when tools are on', () => {
    const res = start('s-notice') as { hookSpecificOutput?: { additionalContext?: string } };
    expect(res.hookSpecificOutput?.additionalContext).toContain(README_FIRST_TURN_NOTICE);
  });

  it('readme first (after ToolSearch) records compliance and files nothing', () => {
    start('s-ok');
    handlePreToolUse(db, { session_id: 's-ok', tool_name: 'ToolSearch', tool_input: {} });
    handlePreToolUse(db, { session_id: 's-ok', tool_name: README, tool_input: {} });
    handlePreToolUse(db, { session_id: 's-ok', tool_name: 'Bash', tool_input: { command: 'ls' } });
    handleStop(db, { session_id: 's-ok', last_assistant_message: 'done' });

    expect(outcome('s-ok')).toEqual([1]);
    expect(reports('s-ok')).toHaveLength(0);
  });

  it('another tool call first files one DEVIATION report naming it', () => {
    start('s-tool');
    handlePreToolUse(db, { session_id: 's-tool', tool_name: 'Bash', tool_input: { command: 'ls' } });
    handlePreToolUse(db, { session_id: 's-tool', tool_name: 'Read', tool_input: { file_path: 'a.txt' } });
    handlePreToolUse(db, { session_id: 's-tool', tool_name: README, tool_input: {} });
    handleStop(db, { session_id: 's-tool', last_assistant_message: 'done' });

    expect(outcome('s-tool')).toEqual([0]);
    const filed = reports('s-tool');
    expect(filed).toHaveLength(1);
    expect(filed[0]!.report_type).toBe('DEVIATION');
    expect(filed[0]!.content).toContain('the tool call Bash');
  });

  it('a reply before the readme files the DEVIATION report', () => {
    start('s-reply');
    handleStop(db, { session_id: 's-reply', last_assistant_message: 'hello' });

    expect(outcome('s-reply')).toEqual([0]);
    expect(reports('s-reply')[0]!.content).toContain('a reply');
  });

  it('is inactive with the tools capability off', () => {
    process.env['PANOPTICON_CAPABILITIES'] = '';
    start('s-off');
    handlePreToolUse(db, { session_id: 's-off', tool_name: 'Bash', tool_input: { command: 'ls' } });
    handleStop(db, { session_id: 's-off', last_assistant_message: 'done' });

    expect(outcome('s-off')).toEqual([]);
    expect(reports('s-off')).toHaveLength(0);
  });
});
