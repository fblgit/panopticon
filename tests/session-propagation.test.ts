/**
 * Session Propagation Tests
 *
 * Reproduces the real-world bug where the MCP server's invariant drift audit
 * shows "[no user messages in session]" despite hooks successfully recording
 * user turns to the database.
 *
 * The real-world flow:
 * 1. Daemon starts, opens DB with provider from config (e.g. "default")
 * 2. Claude Code starts → fires SessionStart hook → daemon creates session "abc123"
 * 3. Claude Code spawns MCP stdio server (child process)
 * 4. MCP server opens DB with provider from env (PANOPTICON_PROVIDER)
 * 5. MCP server resolves session (PID lookup → fallback → create new)
 * 6. User types messages → hooks store turns under "abc123"
 * 7. Claude calls MCP tool (propose invariant) → composeDriftAuditInput(db, mcpSessionId)
 * 8. If mcpSessionId ≠ "abc123" → empty turns → "[no user messages in session]"
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { initializeSchema, seedInstanceState, runMigrations } from '../src/db/schema.js';
import {
  createSession,
  getActiveSession,
  getActiveSessionWithTurns,
  getSessionByPid,
  registerPidSession,
  getTurns,
} from '../src/db/queries.js';
import {
  handleSessionStart,
  handleUserPromptSubmit,
  handleStop,
} from '../src/daemon/hooks/handlers.js';
import { composeDriftAuditInput } from '../src/invariants/drift-detection.js';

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

describe('Session Propagation — Real-World Flow', () => {

  /**
   * Happy path: SessionStart fires first, MCP uses getActiveSession.
   */
  it('drift audit sees user messages when SessionStart fires before MCP resolves', () => {
    const claudeSessionId = 'claude-session-' + randomUUID();

    // ── Step 1: Daemon receives SessionStart hook ──────────────
    handleSessionStart(db, {
      session_id: claudeSessionId,
      hook_event_name: 'SessionStart',
      model: 'claude-sonnet-4-6',
    });

    // ── Step 2: Daemon receives UserPromptSubmit hooks ─────────
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'whats panopticon',
    });
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'set invariant: grounded decisions only',
    });

    // Verify turns were stored
    const allTurns = getTurns(db, claudeSessionId);
    const userTurns = allTurns.filter(t => t.role === 'user');
    expect(userTurns).toHaveLength(2);

    // ── Step 3: MCP server resolves session ────────────────────
    const mcpSession = getActiveSession(db);
    expect(mcpSession).toBeDefined();
    expect(mcpSession!.id).toBe(claudeSessionId);

    // ── Step 4: Drift audit finds the messages ─────────────────
    const driftInput = composeDriftAuditInput(db, mcpSession!.id, 'evidence-based only', 'user constraint');
    const userMessages = driftInput['user_messages'] as string;
    expect(userMessages).not.toBe('[no user messages in session]');
    expect(userMessages).toContain('whats panopticon');
    expect(userMessages).toContain('grounded decisions');
  });

  it('drift audit sees user messages via PID-based resolution', () => {
    const claudeSessionId = 'claude-session-' + randomUUID();
    const claudePid = 12345;

    handleSessionStart(db, { session_id: claudeSessionId, hook_event_name: 'SessionStart' });
    registerPidSession(db, claudePid, claudeSessionId);

    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'hello world',
    });

    const pidSession = getSessionByPid(db, claudePid);
    expect(pidSession).toBeDefined();
    expect(pidSession!.id).toBe(claudeSessionId);

    const driftInput = composeDriftAuditInput(db, pidSession!.id, 'test invariant');
    const userMessages = driftInput['user_messages'] as string;
    expect(userMessages).toContain('hello world');
  });

  /**
   * BUG SCENARIO 1: MCP creates own session before SessionStart fires.
   * This happens when MCP server spawns before Claude fires SessionStart.
   */
  it('BUG: MCP creates own session before hooks → drift audit empty', () => {
    const claudeSessionId = 'claude-session-' + randomUUID();

    // MCP starts FIRST — no sessions exist
    const mcpSessionId = randomUUID();
    createSession(db, mcpSessionId);

    // THEN hooks arrive
    handleSessionStart(db, { session_id: claudeSessionId, hook_event_name: 'SessionStart' });
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'set invariant: evidence-based only',
    });

    // Two sessions exist, MCP has the wrong one
    expect(mcpSessionId).not.toBe(claudeSessionId);

    // MCP's session has zero user turns
    const driftInput = composeDriftAuditInput(db, mcpSessionId, 'test');
    expect(driftInput['user_messages'] as string).toBe('[no user messages in session]');
  });

  /**
   * BUG SCENARIO 2 (THE ACTUAL PRODUCTION BUG):
   * Daemon restarts mid-session. SessionStart already fired in the previous
   * daemon lifecycle. New daemon has no PID mapping. MCP server restarts too,
   * calls getActiveSession. If MCP's stale session is still 'active', it wins.
   *
   * Even if only ONE active session exists, if the MCP server created its own
   * session in a previous lifecycle, that stale session might still be active.
   */
  it('BUG: daemon restart loses PID mapping → MCP uses stale session', () => {
    const claudeSessionId = 'claude-' + randomUUID();

    // ── Previous lifecycle: MCP created a session ──────────────
    const staleMcpSessionId = 'stale-mcp-' + randomUUID();
    createSession(db, staleMcpSessionId);

    // ── Previous lifecycle: hooks created Claude's session ──────
    handleSessionStart(db, { session_id: claudeSessionId, hook_event_name: 'SessionStart' });

    // ── Daemon restarts. PID mapping is gone. ──────────────────
    // (pid_sessions was cleaned on startup, or never existed)

    // ── New hooks arrive (no SessionStart — session already exists)
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'this is a real user message',
    });

    // ── MCP restarts. No PID mapping. Falls back to getActiveSession.
    // getActiveSession returns most recent by started_at.
    // If Claude's session was created after MCP's stale one, it wins.
    // But if MCP's was created later (or same instant), MCP's wins.
    const active = getActiveSession(db);
    expect(active).toBeDefined();

    // Even if getActiveSession returns the right one NOW,
    // the MCP server already has staleMcpSessionId from its startup.
    // It doesn't re-query.
    const driftInput = composeDriftAuditInput(db, staleMcpSessionId, 'test');
    expect(driftInput['user_messages'] as string).toBe('[no user messages in session]');
  });

  /**
   * BUG SCENARIO 3 (CONFIRMED FROM LOGS):
   * No SessionStart hook in daemon logs at all.
   * Hooks go straight to user-prompt. This means SessionStart
   * either doesn't fire, or fired to a previous daemon instance.
   * Without SessionStart, no PID mapping is created.
   */
  it('BUG: no SessionStart hook → no PID mapping → MCP creates own session', () => {
    const claudeSessionId = 'claude-' + randomUUID();

    // ── No SessionStart ever fires to this daemon ──────────────
    // Hooks arrive directly for UserPromptSubmit (ensureSession creates session lazily)
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'first message',
    });
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'second message',
    });

    // Verify turns stored under Claude's session
    const turns = getTurns(db, claudeSessionId);
    expect(turns.filter(t => t.role === 'user')).toHaveLength(2);

    // ── MCP server starts. No PID mapping. No prior sessions (or stale ones). ──
    // It creates its own session.
    const mcpSessionId = 'mcp-' + randomUUID();
    createSession(db, mcpSessionId);

    // ── Drift audit on MCP's session → EMPTY ──────────────────
    const driftInput = composeDriftAuditInput(db, mcpSessionId, 'test');
    expect(driftInput['user_messages'] as string).toBe('[no user messages in session]');
  });

  /**
   * FIX: getActiveSessionWithTurns finds the session where hooks actually
   * stored user messages, regardless of SessionStart timing or PID mapping.
   */
  it('FIX: getActiveSessionWithTurns finds session with actual user activity', () => {
    const claudeSessionId = 'claude-' + randomUUID();
    const mcpSessionId = 'mcp-' + randomUUID();

    // MCP creates empty session first
    createSession(db, mcpSessionId);

    // Hooks create Claude's session and store turns
    handleSessionStart(db, { session_id: claudeSessionId, hook_event_name: 'SessionStart' });
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'real user message',
    });

    // getActiveSession might return either (non-deterministic order)
    // But getActiveSessionWithTurns always returns the one with user turns
    const sessionWithTurns = getActiveSessionWithTurns(db);
    expect(sessionWithTurns).toBeDefined();
    expect(sessionWithTurns!.id).toBe(claudeSessionId);

    // Drift audit on this session works
    const driftInput = composeDriftAuditInput(db, sessionWithTurns!.id, 'test');
    expect(driftInput['user_messages'] as string).toContain('real user message');
  });

  /**
   * FIX: Reproduces bug scenario 3 (no SessionStart) but with the fix applied.
   * getActiveSessionWithTurns finds the hook-created session even without PID.
   */
  it('FIX: no SessionStart hook → getActiveSessionWithTurns still finds correct session', () => {
    const claudeSessionId = 'claude-' + randomUUID();

    // No SessionStart — hooks create session lazily via ensureSession
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'first message',
    });
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'second message',
    });

    // MCP would normally create its own session. But now it checks
    // getActiveSessionWithTurns first.
    const resolved = getActiveSessionWithTurns(db);
    expect(resolved).toBeDefined();
    expect(resolved!.id).toBe(claudeSessionId);

    const driftInput = composeDriftAuditInput(db, resolved!.id, 'test');
    const msgs = driftInput['user_messages'] as string;
    expect(msgs).toContain('first message');
    expect(msgs).toContain('second message');
  });

  /**
   * FIX: daemon restart scenario — stale MCP session exists but the
   * session with turns is correctly identified.
   */
  it('FIX: daemon restart with stale MCP session → finds session with turns', () => {
    // Stale MCP session from previous lifecycle (no turns)
    const staleMcpSessionId = 'stale-mcp-' + randomUUID();
    createSession(db, staleMcpSessionId);

    // Claude's session with actual user activity
    const claudeSessionId = 'claude-' + randomUUID();
    handleSessionStart(db, { session_id: claudeSessionId, hook_event_name: 'SessionStart' });
    handleUserPromptSubmit(db, {
      session_id: claudeSessionId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'real message after restart',
    });

    // getActiveSessionWithTurns skips the stale empty session
    const resolved = getActiveSessionWithTurns(db);
    expect(resolved).toBeDefined();
    expect(resolved!.id).toBe(claudeSessionId);
    expect(resolved!.id).not.toBe(staleMcpSessionId);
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
});
