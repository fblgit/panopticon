/**
 * Session Propagation Tests
 *
 * The MCP server must act on the session of the Claude Code process that
 * started it, never on another session's record:
 * 1. The SessionStart command hook sends its ancestor PIDs (they include the
 *    `claude` process) as `panopticon_ancestor_pids`.
 * 2. The daemon maps each ancestor PID to the session.
 * 3. The MCP server takes the session of its nearest mapped ancestor, at
 *    each tool call (it starts before SessionStart; /clear and resume start
 *    a new session in the same process).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { initializeSchema, seedInstanceState, runMigrations } from '../src/db/schema.js';
import {
  getSessionByPid,
  registerPidSession,
  getTurns,
} from '../src/db/queries.js';
import {
  handleSessionStart,
  handleSessionEnd,
  handleUserPromptSubmit,
  handleStop,
} from '../src/daemon/hooks/handlers.js';
import { composeDriftAuditInput } from '../src/invariants/drift-detection.js';
import { ancestorPids } from '../src/process-ancestry.js';
import { withAncestorPids } from '../src/cli.js';

let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  initializeSchema(db);
  runMigrations(db);
  seedInstanceState(db, 'test-instance');
});

afterEach(() => {
  db.close();
});

/** The MCP server's lookup: nearest mapped ancestor wins. */
function nearestSession(ancestors: number[]): string | undefined {
  for (const pid of ancestors) {
    const s = getSessionByPid(db, pid);
    if (s) return s.id;
  }
  return undefined;
}

describe('process ancestry', () => {
  it('reads this process\'s ancestors, nearest first, without PID 1', () => {
    const chain = ancestorPids();
    expect(chain[0]).toBe(process.ppid);
    expect(chain).not.toContain(1);
    expect(new Set(chain).size).toBe(chain.length);
  });

  it('the SessionStart hook adds its ancestors to the payload', () => {
    const out = JSON.parse(withAncestorPids('{"session_id":"s1","cwd":"/p"}')) as Record<string, unknown>;
    expect(out['session_id']).toBe('s1');
    expect(out['panopticon_ancestor_pids']).toEqual(ancestorPids());
    expect(withAncestorPids('not json')).toBe('not json');
  });
});

describe('Session Propagation — Real-World Flow', () => {
  // claude (500) runs under a shell (400). Its hook runs as 700 → 600 (sh) → 500.
  // Its MCP server runs as 800 → 750 (npx) → 500.
  const HOOK_ANCESTORS = [600, 500, 400];
  const MCP_ANCESTORS = [750, 500, 400];

  it('the MCP server finds its own session through the shared claude ancestor', () => {
    handleSessionStart(db, { session_id: 'mine', cwd: '/p', panopticon_ancestor_pids: HOOK_ANCESTORS });
    handleUserPromptSubmit(db, { session_id: 'mine', prompt: 'set invariant: grounded decisions only' });

    const resolved = nearestSession(MCP_ANCESTORS);
    expect(resolved).toBe('mine');
    const drift = composeDriftAuditInput(db, resolved!, 'evidence-based only', 'user constraint');
    expect(drift['user_messages'] as string).toContain('grounded decisions');
  });

  it('never attaches to another session that merely has turns', () => {
    // An older session elsewhere, with activity, from another claude process.
    handleSessionStart(db, { session_id: 'other', cwd: '/q', panopticon_ancestor_pids: [900, 400] });
    handleUserPromptSubmit(db, { session_id: 'other', prompt: 'one-word reply please' });
    // This claude's session has just started: no turns yet.
    handleSessionStart(db, { session_id: 'mine', cwd: '/p', panopticon_ancestor_pids: HOOK_ANCESTORS });

    expect(nearestSession(MCP_ANCESTORS)).toBe('mine');
  });

  it('follows /clear: the next SessionStart in the same claude process takes over', () => {
    handleSessionStart(db, { session_id: 'before-clear', cwd: '/p', panopticon_ancestor_pids: HOOK_ANCESTORS });
    handleSessionEnd(db, { session_id: 'before-clear', reason: 'clear' });
    handleSessionStart(db, { session_id: 'after-clear', cwd: '/p', panopticon_ancestor_pids: HOOK_ANCESTORS });

    expect(nearestSession(MCP_ANCESTORS)).toBe('after-clear');
  });

  it('two claude processes under the same shell each resolve their own session', () => {
    handleSessionStart(db, { session_id: 'a', cwd: '/p', panopticon_ancestor_pids: [601, 501, 400] });
    handleSessionStart(db, { session_id: 'b', cwd: '/p', panopticon_ancestor_pids: [602, 502, 400] });

    expect(nearestSession([751, 501, 400])).toBe('a');
    expect(nearestSession([752, 502, 400])).toBe('b');
  });

  it('ignores PID 1 and non-integer values in the payload', () => {
    handleSessionStart(db, { session_id: 's', cwd: '/p', panopticon_ancestor_pids: [1, 'x', 3.5, 500] });
    expect(getSessionByPid(db, 1)).toBeUndefined();
    expect(getSessionByPid(db, 500)?.id).toBe('s');
  });
});

describe('Session Propagation — Edge Cases', () => {

  it('hook creates session lazily via ensureSession on UserPromptSubmit', () => {
    const sessionId = 'lazy-' + randomUUID();

    handleUserPromptSubmit(db, {
      session_id: sessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'lazy session message',
    });

    const turns = getTurns(db, sessionId);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.role).toBe('user');
    expect(turns[0]!.content).toBe('lazy session message');
  });

  it('multiple concurrent Claude sessions have isolated turns', () => {
    const session1 = 'session-1-' + randomUUID();
    const session2 = 'session-2-' + randomUUID();

    handleSessionStart(db, { session_id: session1, hook_event_name: 'SessionStart' });
    handleSessionStart(db, { session_id: session2, hook_event_name: 'SessionStart' });

    handleUserPromptSubmit(db, { session_id: session1, prompt: 'message for session 1' });
    handleUserPromptSubmit(db, { session_id: session2, prompt: 'message for session 2' });

    const drift1 = composeDriftAuditInput(db, session1, 'inv1');
    const drift2 = composeDriftAuditInput(db, session2, 'inv2');

    expect(drift1['user_messages'] as string).toContain('message for session 1');
    expect(drift1['user_messages'] as string).not.toContain('message for session 2');
    expect(drift2['user_messages'] as string).toContain('message for session 2');
    expect(drift2['user_messages'] as string).not.toContain('message for session 1');
  });

  it('PID mapping for wrong PID returns undefined', () => {
    const sessionId = 'pid-test-' + randomUUID();
    handleSessionStart(db, { session_id: sessionId, hook_event_name: 'SessionStart' });
    registerPidSession(db, 11111, sessionId);

    expect(getSessionByPid(db, 99999)).toBeUndefined();
  });

  it('Stop hook records assistant turn under correct session', () => {
    const sessionId = 'stop-' + randomUUID();
    handleSessionStart(db, { session_id: sessionId, hook_event_name: 'SessionStart' });

    handleStop(db, {
      session_id: sessionId,
      hook_event_name: 'Stop',
      last_assistant_message: 'Here is my response about panopticon',
    });

    const turns = getTurns(db, sessionId);
    const assistantTurns = turns.filter(t => t.role === 'assistant');
    expect(assistantTurns).toHaveLength(1);
    expect(assistantTurns[0]!.content).toContain('panopticon');
  });

  it('Stop hook updates the behavioral metrics after each assistant turn', () => {
    const sessionId = 'stop-metrics-' + randomUUID();
    handleSessionStart(db, { session_id: sessionId, hook_event_name: 'SessionStart' });
    handleStop(db, { session_id: sessionId, hook_event_name: 'Stop', last_assistant_message: 'maybe done' });

    const types = (db.prepare("SELECT metric_type FROM behavioral_metrics WHERE session_id = ? AND metric_type != 'readme_first_turn'").all(sessionId) as { metric_type: string }[])
      .map((r) => r.metric_type).sort();
    expect(types).toEqual([
      'compliance_trajectory', 'deviation_pattern', 'deviation_type', 'hedging_index', 'search_before_output',
      'self_assessment_accuracy', 'self_check_frequency', 'self_imposed_invariants',
      'spec_ref_density', 'unsolicited_ratio',
    ]);
  });
});
