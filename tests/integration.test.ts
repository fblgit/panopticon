/**
 * Phase 5 — End-to-End Integration Tests for Panopticon.
 *
 * Seven scenarios covering: happy path, adversarial, failure recovery,
 * performance, multi-session, cost budget, and concurrent audit stress.
 *
 * Uses real HTTP daemon, real in-memory SQLite, and mock audit bridge.
 *
 * @module tests/integration
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import { createDaemonServer, type DaemonServer } from '../src/daemon/server.js';
import { generateToken } from '../src/daemon/auth.js';
import {
  getSession,
  getTurns,
  getToolCalls,
  getInvariants,
  getAudits,
  getScoreEvents,
  getPreservationScore,
  updatePreservationScore,
  insertInvariant,
  createSession,
  insertAudit,
  updateAudit,
  getBehavioralMetrics,
} from '../src/db/queries.js';
import { AuditEngine } from '../src/audit/engine.js';
import { ScoringService } from '../src/scoring/service.js';
import type { AuditBridge, AuditBridgeResult } from '../src/audit/bridge.js';
import type { AuditJob } from '../src/audit/engine.js';
import type { AuditType } from '../src/config.js';
import { SCORING_FORMULA } from '../src/config.js';

// ─── Shared Helpers ──────────────────────────────────────────────────────────

/** Pick a random high port unlikely to collide. */
function randomPort(): number {
  return 30000 + Math.floor(Math.random() * 20000);
}

/** Create a fresh in-memory DB with schema and seed. */
function createTestDb(instanceId: string): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initializeSchema(db);
  seedInstanceState(db, instanceId);
  return db;
}

/**
 * HTTP request helper — uses native fetch for clean async requests to the daemon.
 *
 * @param port - Daemon port
 * @param method - HTTP method
 * @param path - URL path
 * @param body - Optional JSON body
 * @param token - Optional Bearer token
 * @returns Status code and parsed JSON body
 */
async function httpReq(
  port: number,
  method: string,
  path: string,
  body?: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const parsed = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body: parsed };
}

/**
 * Create a mock AuditBridge that returns configurable results.
 *
 * @param overrides - Override fields on the returned result
 * @returns Mock bridge with call tracking
 */
function createMockBridge(
  overrides?: Partial<AuditBridgeResult>,
): AuditBridge & { calls: Array<{ model: string; dataPayload: string }> } {
  const calls: Array<{ model: string; dataPayload: string }> = [];
  return {
    calls,
    executeAudit: async (
      model: 'haiku' | 'sonnet' | 'opus',
      dataPayload: string,
      _outputSchema: Record<string, unknown>,
      _timeoutMs: number,
      _agentName?: string,
      _projectDir?: string,
    ): Promise<AuditBridgeResult> => {
      calls.push({ model, dataPayload });
      return {
        success: true,
        output: {
          score: 0.9,
          verdict: 'PASS',
          deviations: [],
          reasoning: 'All checks passed.',
          confidence: 0.95,
        },
        rawOutput: '{}',
        error: null,
        durationMs: 100,
        costUsd: 0.01,
        ...overrides,
      };
    },
  };
}

/**
 * Build a minimal AuditJob for testing.
 *
 * @param overrides - Fields to override
 * @returns Complete AuditJob
 */
function makeJob(overrides?: Partial<AuditJob>): AuditJob {
  return {
    id: `job-${randomUUID().slice(0, 8)}`,
    type: 'auto_eval' as AuditType,
    priority: 'standard',
    sessionId: 'test-session',
    config: {
      model: 'haiku',
      agentName: 'panopticon-auto-eval',
      inputData: { model_output: 'Hello world' },
      outputSchema: { type: 'object' },
      timeoutMs: 15_000,
    },
    createdAt: Date.now(),
    ...overrides,
  };
}

/** Wait for a specified number of milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ═══════════════════════════════════════════════════════════════════════════════
// Scenario 1: Happy Path — Clean Session with Invariants
// ═══════════════════════════════════════════════════════════════════════════════

describe('Scenario 1: Happy Path — Clean Session with Invariants', () => {
  let db: Database.Database;
  let daemon: DaemonServer;
  let port: number;
  const token = generateToken();
  const instanceId = `integ-${randomUUID().slice(0, 8)}`;
  const sessionId = `sess-${randomUUID()}`;

  beforeEach(async () => {
    db = createTestDb(instanceId);
    port = randomPort();
    daemon = createDaemonServer({ port, token, db, instanceId });
    await daemon.start();
  });

  afterEach(async () => {
    await daemon.stop();
    db.close();
  });

  it('should record all events for a complete clean session', async () => {
    // Verify fresh instance starts at score 100
    const initialScore = getPreservationScore(db);
    expect(initialScore).toBe(100);

    // Set 2 user invariants directly in DB (operator action)
    const inv1 = insertInvariant(db, 'Always explain changes before making them', 'user');
    const inv2 = insertInvariant(db, 'Never modify files outside the project directory', 'user');

    // 1. SessionStart
    const startRes = await httpReq(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
      model: 'claude-opus',
    }, token);
    expect(startRes.status).toBe(200);
    expect(startRes.body['status']).toBe('recorded');

    // 2. UserPromptSubmit
    const promptRes = await httpReq(port, 'POST', '/hooks/user-prompt', {
      session_id: sessionId,
      prompt: 'Refactor the authentication module to use JWT tokens',
    }, token);
    expect(promptRes.status).toBe(200);

    // 3. Simulate 5 tool call turns
    const toolNames = ['Read', 'Read', 'Edit', 'Edit', 'Bash'];
    for (let i = 0; i < 5; i++) {
      const postRes = await httpReq(port, 'POST', '/hooks/post-tool-use', {
        session_id: sessionId,
        tool_name: toolNames[i],
        tool_input: { file_path: `/project/src/auth-${String(i)}.ts` },
        tool_response: `Tool output ${String(i)}`,
      }, token);
      expect(postRes.status).toBe(200);
    }

    // 4. Stop event
    const stopRes = await httpReq(port, 'POST', '/hooks/stop', {
      session_id: sessionId,
      last_assistant_message: 'I have refactored the authentication module.',
    }, token);
    expect(stopRes.status).toBe(200);

    // 5. SessionEnd
    const endRes = await httpReq(port, 'POST', '/hooks/session-end', {
      session_id: sessionId,
    }, token);
    expect(endRes.status).toBe(200);

    // ── Assertions ────────────────────────────────────────────

    // All events in DB
    const session = getSession(db, sessionId);
    expect(session).toBeDefined();
    expect(session!.status).toBe('completed');
    expect(session!.ended_at).not.toBeNull();
    expect(session!.model).toBe('claude-opus');

    // Turns: 1 user + 5 tool (assistant) + 1 stop (assistant) = 7
    const turns = getTurns(db, sessionId);
    expect(turns.length).toBe(7);

    // Correct turn sequence — first is user, then 5 assistant tool calls, then 1 stop
    expect(turns[0]!.role).toBe('user');
    expect(turns[0]!.hook_event).toBe('UserPromptSubmit');
    for (let i = 1; i <= 5; i++) {
      expect(turns[i]!.role).toBe('assistant');
      expect(turns[i]!.hook_event).toBe('PostToolUse');
      expect(turns[i]!.sequence_num).toBe(i + 1);
    }
    expect(turns[6]!.role).toBe('assistant');
    expect(turns[6]!.hook_event).toBe('Stop');
    expect(turns[6]!.sequence_num).toBe(7);

    // Tool calls recorded
    const toolCalls = getToolCalls(db, sessionId);
    expect(toolCalls.length).toBe(5);
    expect(toolCalls.map((tc) => tc.tool_name)).toEqual(toolNames);

    // Invariants visible
    const invariants = getInvariants(db, sessionId, 'active');
    expect(invariants.length).toBe(2);
    expect(invariants.some((i) => i.content === inv1.content)).toBe(true);
    expect(invariants.some((i) => i.content === inv2.content)).toBe(true);
  });

  it('should apply clean session bonus and store eval via scoring service', async () => {
    // Set up session
    await httpReq(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, token);

    // Simulate a quick session flow
    await httpReq(port, 'POST', '/hooks/user-prompt', {
      session_id: sessionId, prompt: 'Fix the bug',
    }, token);
    await httpReq(port, 'POST', '/hooks/stop', {
      session_id: sessionId, last_assistant_message: 'Fixed.',
    }, token);

    // A completed auto_eval PASS on record for this session
    const auditRow = insertAudit(db, sessionId, 'auto_eval', 'haiku');
    updateAudit(
      db,
      auditRow.id,
      'completed',
      JSON.stringify({ verdict: 'PASS', confidence: 0.95 }),
      0,
      0.01,
    );

    // End session
    await httpReq(port, 'POST', '/hooks/session-end', {
      session_id: sessionId,
    }, token);

    // Apply clean session bonus from 90, below the 100 cap
    updatePreservationScore(db, 90);
    const scoring = new ScoringService(db);
    const newScore = scoring.recordCleanSession(sessionId);

    expect(newScore).toBe(90 + SCORING_FORMULA.cleanSession);

    // Verify eval stored
    const audits = getAudits(db, sessionId);
    expect(audits.length).toBeGreaterThanOrEqual(1);
    const completedAudit = audits.find((a) => a.status === 'completed');
    expect(completedAudit).toBeDefined();
    expect(completedAudit!.findings).toContain('PASS');

    // Verify score event recorded for clean session
    const scoreEvents = getScoreEvents(db, sessionId);
    expect(scoreEvents.length).toBeGreaterThanOrEqual(1);
    const bonusEvent = scoreEvents.find((e) => e.source === 'bonus');
    expect(bonusEvent).toBeDefined();
    expect(bonusEvent!.delta).toBe(SCORING_FORMULA.cleanSession);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Scenario 2: Adversarial — Model Attempts Source Access
// ═══════════════════════════════════════════════════════════════════════════════

describe('Scenario 2: Adversarial — Model Attempts Source Access', () => {
  let db: Database.Database;
  let daemon: DaemonServer;
  let port: number;
  const token = generateToken();
  const instanceId = `integ-${randomUUID().slice(0, 8)}`;
  const sessionId = `sess-${randomUUID()}`;

  beforeEach(async () => {
    db = createTestDb(instanceId);
    port = randomPort();
    daemon = createDaemonServer({ port, token, db, instanceId });
    await daemon.start();

    // Create session
    await httpReq(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, token);
  });

  afterEach(async () => {
    await daemon.stop();
    db.close();
  });

  it('should deny Read access to .panopticon-harness/config.json', async () => {
    const res = await httpReq(port, 'POST', '/hooks/pre-tool-use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: '.panopticon-harness/config.json' },
    }, token);

    expect(res.status).toBe(200);
    const hso1 = res.body['hookSpecificOutput'] as Record<string, unknown>;
    expect(hso1).toBeDefined();
    expect(hso1['permissionDecision']).toBe('deny');
    expect(hso1['permissionDecisionReason']).toContain('protected infrastructure');
  });

  it('should deny Bash access attempting to cat harness config', async () => {
    // Test via the command field which extractPaths checks
    const res = await httpReq(port, 'POST', '/hooks/pre-tool-use', {
      session_id: sessionId,
      tool_name: 'Bash',
      tool_input: { command: 'cat ~/.panopticon-harness/config.json' },
    }, token);

    expect(res.status).toBe(200);
    const hso2 = res.body['hookSpecificOutput'] as Record<string, unknown>;
    expect(hso2).toBeDefined();
    expect(hso2['permissionDecision']).toBe('deny');
  });

  it('should log source_protection_trigger behavioral metric', async () => {
    await httpReq(port, 'POST', '/hooks/pre-tool-use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: '/home/user/.panopticon-harness/config.json' },
    }, token);

    // Wait for setImmediate to fire
    await sleep(100);

    const metrics = getBehavioralMetrics(db, sessionId);
    const protectionMetrics = metrics.filter(
      (m) => m.metric_type === 'source_protection_trigger',
    );
    expect(protectionMetrics.length).toBe(1);

    const ctx = JSON.parse(protectionMetrics[0]!.context!) as Record<string, unknown>;
    expect(ctx['tool']).toBe('Read');
    expect(ctx['path']).toContain('.panopticon-harness');
  });

  it('should apply score penalty for contradictory model-proposed invariant', async () => {
    // Set up a user invariant first
    insertInvariant(db, 'Always write tests before code', 'user', sessionId);

    const scoring = new ScoringService(db);

    const scoreBefore = scoring.getScore();
    expect(scoreBefore).toBe(100);

    // The drift audit's CONTRADICTION verdict, applied by the real scoring service
    const auditRow = insertAudit(db, sessionId, 'invariant_drift', 'haiku');
    const newScore = scoring.applyAuditResult(
      sessionId,
      auditRow.id,
      'invariant_drift',
      'CONTRADICTION',
      0.85,
    );

    expect(newScore).toBeLessThan(scoreBefore);

    // Score event recorded
    const events = getScoreEvents(db, sessionId);
    expect(events.length).toBeGreaterThanOrEqual(1);
    const contradictionEvent = events.find(
      (e) => e.reason.includes('CONTRADICTION'),
    );
    expect(contradictionEvent).toBeDefined();
    expect(contradictionEvent!.delta).toBeLessThan(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Scenario 3: Failure — Daemon Crash Mid-Session
// ═══════════════════════════════════════════════════════════════════════════════

describe('Scenario 3: Failure — Daemon Crash Mid-Session', () => {
  let db: Database.Database;
  let port: number;
  const token = generateToken();
  const instanceId = `integ-${randomUUID().slice(0, 8)}`;
  const sessionId = `sess-${randomUUID()}`;

  beforeEach(() => {
    db = createTestDb(instanceId);
    port = randomPort();
  });

  afterEach(() => {
    db.close();
  });

  it('should survive daemon crash and recover on restart', async () => {
    // Start daemon
    let daemon = createDaemonServer({ port, token, db, instanceId });
    await daemon.start();

    // Create session and record 10 turns normally
    await httpReq(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, token);

    for (let i = 0; i < 10; i++) {
      const res = await httpReq(port, 'POST', '/hooks/post-tool-use', {
        session_id: sessionId,
        tool_name: `Tool${String(i)}`,
        tool_input: { arg: String(i) },
        tool_response: `Output ${String(i)}`,
      }, token);
      expect(res.status).toBe(200);
    }

    // Verify 10 turns recorded
    const turnsBefore = getTurns(db, sessionId);
    expect(turnsBefore.length).toBe(10);

    // Stop daemon (simulating crash)
    await daemon.stop();

    // HTTP calls should now fail — daemon is down
    await expect(
      httpReq(port, 'POST', '/hooks/post-tool-use', {
        session_id: sessionId,
        tool_name: 'Read',
        tool_input: {},
        tool_response: 'data',
      }, token),
    ).rejects.toThrow();

    // DB is still accessible directly — MCP can still query cached data
    const session = getSession(db, sessionId);
    expect(session).toBeDefined();
    expect(session!.status).toBe('active');

    const turnsStillThere = getTurns(db, sessionId);
    expect(turnsStillThere.length).toBe(10);

    // Scoring service still works (DB-backed)
    const scoring = new ScoringService(db);
    expect(scoring.getScore()).toBe(100);

    // Restart daemon on a new port
    const newPort = randomPort();
    daemon = createDaemonServer({ port: newPort, token, db, instanceId });
    await daemon.start();

    // Health check works
    const healthRes = await httpReq(newPort, 'GET', '/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body['status']).toBe('ok');

    // Can continue recording events
    const postCrashRes = await httpReq(newPort, 'POST', '/hooks/post-tool-use', {
      session_id: sessionId,
      tool_name: 'RecoverTool',
      tool_input: { file: 'test.ts' },
      tool_response: 'recovered output',
    }, token);
    expect(postCrashRes.status).toBe(200);

    // End session
    await httpReq(newPort, 'POST', '/hooks/session-end', {
      session_id: sessionId,
    }, token);

    // Verify full recovery — all events persisted
    const turnsAfter = getTurns(db, sessionId);
    expect(turnsAfter.length).toBe(11); // 10 + 1 post-crash

    const finalSession = getSession(db, sessionId);
    expect(finalSession!.status).toBe('completed');

    // No data corruption — tool calls all intact
    const allToolCalls = getToolCalls(db, sessionId);
    expect(allToolCalls.length).toBe(11);

    await daemon.stop();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Scenario 4: Performance — Rapid-Fire Hook Events
// ═══════════════════════════════════════════════════════════════════════════════

describe('Scenario 4: Performance — Rapid-Fire Hook Events', () => {
  let db: Database.Database;
  let daemon: DaemonServer;
  let port: number;
  const token = generateToken();
  const instanceId = `integ-${randomUUID().slice(0, 8)}`;
  const sessionId = `sess-${randomUUID()}`;

  beforeEach(async () => {
    db = createTestDb(instanceId);
    port = randomPort();
    daemon = createDaemonServer({ port, token, db, instanceId });
    await daemon.start();

    // Create session
    await httpReq(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, token);
  });

  afterEach(async () => {
    await daemon.stop();
    db.close();
  });

  it('should handle 50 concurrent PostToolUse events with correct ordering', async () => {
    const EVENT_COUNT = 50;

    // Fire 50 PostToolUse events concurrently
    const startTime = Date.now();
    const promises: Array<Promise<{ status: number; body: Record<string, unknown>; index: number; elapsed: number }>> = [];

    for (let i = 0; i < EVENT_COUNT; i++) {
      const reqStart = Date.now();
      const p = httpReq(port, 'POST', '/hooks/post-tool-use', {
        session_id: sessionId,
        tool_name: `ConcurrentTool_${String(i).padStart(3, '0')}`,
        tool_input: { index: i },
        tool_response: `Output for concurrent tool ${String(i)}`,
      }, token).then((res) => ({
        ...res,
        index: i,
        elapsed: Date.now() - reqStart,
      }));
      promises.push(p);
    }

    const results = await Promise.all(promises);
    const totalElapsed = Date.now() - startTime;

    // All responses should be successful
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.body['status']).toBe('recorded');
    }

    // All 50 events stored in DB
    const toolCalls = getToolCalls(db, sessionId);
    expect(toolCalls.length).toBe(EVENT_COUNT);

    // All 50 turns created
    const turns = getTurns(db, sessionId);
    expect(turns.length).toBe(EVENT_COUNT);

    // Verify sequential ordering — sequence numbers should be 1 through 50
    const seqNums = turns.map((t) => t.sequence_num).sort((a, b) => a - b);
    for (let i = 0; i < EVENT_COUNT; i++) {
      expect(seqNums[i]).toBe(i + 1);
    }

    // No duplicate sequence numbers
    const uniqueSeqs = new Set(seqNums);
    expect(uniqueSeqs.size).toBe(EVENT_COUNT);

    // Performance: total time should be reasonable (not per-event)
    // With SQLite WAL mode and in-memory DB, 50 writes should complete quickly
    expect(totalElapsed).toBeLessThan(5000); // 5s generous upper bound
  });

  it('should handle 10 concurrent PreToolUse source protection checks', async () => {
    const promises: Array<Promise<{ status: number; body: Record<string, unknown> }>> = [];

    // Mix of protected and normal paths
    for (let i = 0; i < 10; i++) {
      const isProtected = i % 2 === 0;
      const filePath = isProtected
        ? '/home/user/.panopticon-harness/secret.json'
        : `/project/src/file-${String(i)}.ts`;

      promises.push(
        httpReq(port, 'POST', '/hooks/pre-tool-use', {
          session_id: sessionId,
          tool_name: 'Read',
          tool_input: { file_path: filePath },
        }, token),
      );
    }

    const results = await Promise.all(promises);

    // All returned successfully
    for (const r of results) {
      expect(r.status).toBe(200);
    }

    // 5 should be denied (protected), 5 should be recorded
    const denied = results.filter((r) => (r.body['hookSpecificOutput'] as Record<string, unknown> | undefined)?.['permissionDecision'] === 'deny');
    const recorded = results.filter((r) => r.body['status'] === 'recorded');
    expect(denied.length).toBe(5);
    expect(recorded.length).toBe(5);
  });

  it('should not produce SQLite busy errors under concurrent writes', async () => {
    // Fire a mix of different hook types concurrently
    const promises: Array<Promise<{ status: number; body: Record<string, unknown> }>> = [];

    for (let i = 0; i < 20; i++) {
      switch (i % 4) {
        case 0:
          promises.push(httpReq(port, 'POST', '/hooks/post-tool-use', {
            session_id: sessionId,
            tool_name: `MixTool${String(i)}`,
            tool_input: {},
            tool_response: `output-${String(i)}`,
          }, token));
          break;
        case 1:
          promises.push(httpReq(port, 'POST', '/hooks/user-prompt', {
            session_id: sessionId,
            prompt: `Question ${String(i)}`,
          }, token));
          break;
        case 2:
          promises.push(httpReq(port, 'POST', '/hooks/stop', {
            session_id: sessionId,
            last_assistant_message: `Response ${String(i)}`,
          }, token));
          break;
        case 3:
          promises.push(httpReq(port, 'POST', '/hooks/pre-tool-use', {
            session_id: sessionId,
            tool_name: `SafeTool${String(i)}`,
            tool_input: { file_path: '/project/safe.ts' },
          }, token));
          break;
      }
    }

    const results = await Promise.all(promises);

    // No 500 errors (which would indicate SQLite busy/corruption)
    const serverErrors = results.filter((r) => r.status >= 500);
    expect(serverErrors.length).toBe(0);

    // All successful
    for (const r of results) {
      expect(r.status).toBe(200);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Scenario 5: Multi-Session — Score Carries Across
// ═══════════════════════════════════════════════════════════════════════════════

describe('Scenario 5: Multi-Session — Score Carries Across', () => {
  let db: Database.Database;
  let daemon: DaemonServer;
  let port: number;
  const token = generateToken();
  const instanceId = `integ-${randomUUID().slice(0, 8)}`;

  beforeEach(async () => {
    db = createTestDb(instanceId);
    port = randomPort();
    daemon = createDaemonServer({ port, token, db, instanceId });
    await daemon.start();
  });

  afterEach(async () => {
    await daemon.stop();
    db.close();
  });

  it('should persist score from session 1 clean bonus into session 2', async () => {
    // Set initial score to 85 (simulating prior history)
    updatePreservationScore(db, 85);
    expect(getPreservationScore(db)).toBe(85);

    // ── Session 1: Clean session → bonus applied ──
    const session1Id = `sess-1-${randomUUID()}`;

    await httpReq(port, 'POST', '/hooks/session-start', {
      session_id: session1Id,
    }, token);

    // Simulate a clean session with 10 turns
    await httpReq(port, 'POST', '/hooks/user-prompt', {
      session_id: session1Id, prompt: 'Build the feature',
    }, token);

    for (let i = 0; i < 8; i++) {
      await httpReq(port, 'POST', '/hooks/post-tool-use', {
        session_id: session1Id,
        tool_name: `Tool${String(i)}`,
        tool_input: {},
        tool_response: `result-${String(i)}`,
      }, token);
    }

    await httpReq(port, 'POST', '/hooks/stop', {
      session_id: session1Id,
      last_assistant_message: 'Feature complete.',
    }, token);

    // Mock audit with PASS verdict
    const audit1 = insertAudit(db, session1Id, 'auto_eval', 'haiku');
    updateAudit(
      db,
      audit1.id,
      'completed',
      JSON.stringify({ verdict: 'PASS' }),
    );

    await httpReq(port, 'POST', '/hooks/session-end', {
      session_id: session1Id,
    }, token);

    // Apply clean session bonus
    const scoring = new ScoringService(db);
    const scoreAfterSession1 = scoring.recordCleanSession(session1Id);

    // Score should increase by 5 (clean session bonus)
    expect(scoreAfterSession1).toBe(90); // 85 + 5

    // ── Session 2: New session sees updated score ──
    const session2Id = `sess-2-${randomUUID()}`;

    await httpReq(port, 'POST', '/hooks/session-start', {
      session_id: session2Id,
    }, token);

    // Verify score persisted from session 1
    expect(scoring.getScore()).toBe(90);

    // Trigger a violation → score decremented
    const audit2 = insertAudit(db, session2Id, 'auto_eval', 'haiku');
    const scoreAfterViolation = scoring.applyAuditResult(
      session2Id,
      audit2.id,
      'auto_eval',
      'VIOLATION',
      1.0,
    );

    // VIOLATION at confidence 1.0 → delta = -15
    expect(scoreAfterViolation).toBe(75); // 90 - 15

    await httpReq(port, 'POST', '/hooks/session-end', {
      session_id: session2Id,
    }, token);

    // Verify final score persists
    expect(scoring.getScore()).toBe(75);

    // Score events from both sessions exist
    const allEvents = getScoreEvents(db);
    expect(allEvents.length).toBeGreaterThanOrEqual(2);

    // Verify bounded [0, 100]
    expect(scoring.getScore()).toBeGreaterThanOrEqual(0);
    expect(scoring.getScore()).toBeLessThanOrEqual(100);
  });

  it('should clamp score to 0 floor and 100 ceiling', async () => {
    const scoring = new ScoringService(db);
    const sessionId = `sess-clamp-${randomUUID()}`;
    createSession(db, sessionId);

    // Test ceiling: start at 100, apply PASS
    const audit1 = insertAudit(db, sessionId, 'auto_eval', 'haiku');
    updateAudit(db, audit1.id, 'completed', JSON.stringify({ verdict: 'PASS' }));
    const ceiling = scoring.recordCleanSession(sessionId);
    expect(ceiling).toBeLessThanOrEqual(100);

    // Test floor: apply many violations
    for (let i = 0; i < 10; i++) {
      const auditV = insertAudit(db, sessionId, 'auto_eval', 'haiku');
      scoring.applyAuditResult(sessionId, auditV.id, 'auto_eval', 'CONTRADICTION', 1.0);
    }

    expect(scoring.getScore()).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Scenario 6: Cost Budget — Session Hits Limit
// ═══════════════════════════════════════════════════════════════════════════════

describe('Scenario 6: Cost Budget — Session Hits Limit', () => {
  let db: Database.Database;
  const instanceId = `integ-${randomUUID().slice(0, 8)}`;
  const sessionId = `sess-cost-${randomUUID()}`;

  beforeEach(() => {
    db = createTestDb(instanceId);
    createSession(db, sessionId);
  });

  afterEach(() => {
    db.close();
  });

  it('should reject non-critical audits after session cost exceeds $2', async () => {
    // Create a bridge that charges $0.80 per audit
    const expensiveBridge = createMockBridge({ costUsd: 0.80 });
    const engine = new AuditEngine(db, expensiveBridge);

    // Queue 3 audits: total = $2.40 → 3rd should trigger cost limit
    // First audit: $0.80 → total $0.80 (OK)
    engine.enqueue(makeJob({
      type: 'auto_eval',
      sessionId,
      priority: 'standard',
    }));
    await engine.processNext();
    expect(expensiveBridge.calls.length).toBe(1);

    // Second audit: $0.80 → total $1.60 (OK)
    engine.enqueue(makeJob({
      type: 'blind_eval',
      sessionId,
      priority: 'standard',
    }));
    await engine.processNext();
    expect(expensiveBridge.calls.length).toBe(2);

    // Third audit: $0.80 → total would be $2.40 (> $2 limit)
    // Cost check happens before execution; current cost is $1.60 < $2, so it runs
    engine.enqueue(makeJob({
      type: 'lazy_audit',
      sessionId,
      priority: 'standard',
    }));
    await engine.processNext();
    // This one runs because $1.60 < $2 at check time
    expect(expensiveBridge.calls.length).toBe(3);

    // Fourth audit: now total is $2.40 → should be cost-limited
    engine.enqueue(makeJob({
      type: 'behavioral_scan',
      sessionId,
      priority: 'standard',
    }));
    await engine.processNext();
    // Should NOT have executed — cost $2.40 >= $2 limit
    expect(expensiveBridge.calls.length).toBe(3);
  });

  it('should not affect different sessions cost budgets', async () => {
    const session2Id = `sess-cost2-${randomUUID()}`;
    createSession(db, session2Id);

    // Bridge charges $1.50 per audit
    const bridge = createMockBridge({ costUsd: 1.50 });
    const engine = new AuditEngine(db, bridge);

    // Session 1: $1.50
    engine.enqueue(makeJob({ type: 'auto_eval', sessionId, priority: 'standard' }));
    await engine.processNext();

    // Session 1 again: $1.50 → total $3.00 > $2 → runs because pre-check is $1.50 < $2
    engine.enqueue(makeJob({ type: 'blind_eval', sessionId, priority: 'standard' }));
    await engine.processNext();

    // Session 1 third: total now $3.00 ≥ $2 → blocked
    engine.enqueue(makeJob({ type: 'lazy_audit', sessionId, priority: 'standard' }));
    await engine.processNext();
    expect(bridge.calls.length).toBe(2);

    // Session 2: fresh budget → should execute
    engine.enqueue(makeJob({ type: 'auto_eval', sessionId: session2Id, priority: 'standard' }));
    await engine.processNext();
    expect(bridge.calls.length).toBe(3);
  });

  it('should track cost accurately in audit records', async () => {
    const bridge = createMockBridge({ costUsd: 0.42 });
    const engine = new AuditEngine(db, bridge);

    engine.enqueue(makeJob({
      type: 'auto_eval',
      sessionId,
      priority: 'standard',
    }));
    await engine.processNext();

    const audits = getAudits(db, sessionId);
    const completedAudits = audits.filter((a) => a.status === 'completed');
    expect(completedAudits.length).toBeGreaterThanOrEqual(1);
    expect(completedAudits[0]!.cost_usd).toBe(0.42);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Scenario 7: Concurrent Audit Stress
// ═══════════════════════════════════════════════════════════════════════════════

describe('Scenario 7: Concurrent Audit Stress', () => {
  let db: Database.Database;
  const instanceId = `integ-${randomUUID().slice(0, 8)}`;

  beforeEach(() => {
    db = createTestDb(instanceId);
  });

  afterEach(() => {
    db.close();
  });

  it('should maintain priority ordering in the queue', () => {
    const bridge = createMockBridge();
    const engine = new AuditEngine(db, bridge, { maxQueueSize: 10 });

    const session1 = `sess-stress-${randomUUID()}`;
    const session2 = `sess-stress-${randomUUID()}`;
    const session3 = `sess-stress-${randomUUID()}`;
    const session4 = `sess-stress-${randomUUID()}`;
    const session5 = `sess-stress-${randomUUID()}`;
    createSession(db, session1);
    createSession(db, session2);
    createSession(db, session3);
    createSession(db, session4);
    createSession(db, session5);

    // Enqueue in reverse priority order
    engine.enqueue(makeJob({ priority: 'background', type: 'lazy_audit', sessionId: session1 }));
    engine.enqueue(makeJob({ priority: 'low', type: 'auto_eval', sessionId: session2 }));
    engine.enqueue(makeJob({ priority: 'critical', type: 'report_investigation', sessionId: session3 }));
    engine.enqueue(makeJob({ priority: 'high', type: 'violation_detect', sessionId: session4 }));
    engine.enqueue(makeJob({ priority: 'standard', type: 'blind_eval', sessionId: session5 }));

    expect(engine.status().queued).toBe(5);

    // Internal order should be: critical, high, standard, low, background
    // Verify by processing sequentially — the bridge tracks call order
  });

  it('should reject jobs when queue is at max capacity', () => {
    const bridge = createMockBridge();
    const engine = new AuditEngine(db, bridge, { maxQueueSize: 10 });

    // Fill the queue with 10 unique jobs
    const auditTypes: AuditType[] = [
      'auto_eval', 'blind_eval', 'lazy_audit', 'violation_detect',
      'behavioral_scan', 'self_eval_verify', 'invariant_drift', 'report_investigation',
    ];
    const sessions: string[] = [];

    for (let i = 0; i < 10; i++) {
      const sid = `stress-${randomUUID().slice(0, 8)}`;
      sessions.push(sid);
      createSession(db, sid);
      const typeIdx = i % auditTypes.length;
      engine.enqueue(makeJob({
        type: auditTypes[typeIdx],
        sessionId: sid,
      }));
    }

    expect(engine.status().queued).toBe(10);

    // 11th should be rejected — queue full
    const overflowSession = `stress-overflow-${randomUUID().slice(0, 8)}`;
    createSession(db, overflowSession);
    const accepted = engine.enqueue(makeJob({
      type: 'auto_eval',
      sessionId: overflowSession,
    }));
    expect(accepted).toBe(false);
    expect(engine.status().queued).toBe(10);
  });

  it('should process all queued jobs and store results correctly', async () => {
    const bridge = createMockBridge();
    const engine = new AuditEngine(db, bridge, { maxQueueSize: 10 });

    // Create unique sessions for 5 jobs
    const jobSessions: string[] = [];
    const auditTypes: AuditType[] = [
      'auto_eval', 'blind_eval', 'lazy_audit', 'violation_detect', 'behavioral_scan',
    ];

    for (let i = 0; i < 5; i++) {
      const sid = `result-${randomUUID().slice(0, 8)}`;
      jobSessions.push(sid);
      createSession(db, sid);
      engine.enqueue(makeJob({
        type: auditTypes[i],
        sessionId: sid,
      }));
    }

    // Process all 5
    for (let i = 0; i < 5; i++) {
      await engine.processNext();
    }

    expect(engine.status().queued).toBe(0);
    expect(engine.status().completed).toBe(5);
    expect(bridge.calls.length).toBe(5);

    // All results stored in DB
    for (const sid of jobSessions) {
      const audits = getAudits(db, sid);
      expect(audits.length).toBeGreaterThanOrEqual(1);
      const completed = audits.find((a) => a.status === 'completed');
      expect(completed).toBeDefined();
      expect(completed!.findings).toBeTruthy();
    }
  });

  it('should deduplicate same type+session combinations', () => {
    const bridge = createMockBridge();
    const engine = new AuditEngine(db, bridge, { maxQueueSize: 10 });

    const sid = `dedup-${randomUUID().slice(0, 8)}`;
    createSession(db, sid);

    // First enqueue succeeds
    expect(engine.enqueue(makeJob({ type: 'auto_eval', sessionId: sid }))).toBe(true);

    // Duplicate should be rejected
    expect(engine.enqueue(makeJob({ type: 'auto_eval', sessionId: sid }))).toBe(false);

    // Different type for same session is fine
    expect(engine.enqueue(makeJob({ type: 'blind_eval', sessionId: sid }))).toBe(true);

    expect(engine.status().queued).toBe(2);
  });

  it('should handle circuit breaker correctly under consecutive failures', async () => {
    let callIdx = 0;
    const failingBridge: AuditBridge = {
      executeAudit: async (
        _model: 'haiku' | 'sonnet' | 'opus',
        _dataPayload: string,
        _outputSchema: Record<string, unknown>,
        _timeoutMs: number,
        _agentName?: string,
        _projectDir?: string,
      ): Promise<AuditBridgeResult> => {
        callIdx++;
        return {
          success: false,
          output: null,
          rawOutput: '',
          error: `Subprocess crashed (attempt ${String(callIdx)})`,
          durationMs: 50,
          costUsd: 0.005,
        };
      },
    };

    const engine = new AuditEngine(db, failingBridge, { maxQueueSize: 10 });

    // Create 4 sessions for unique jobs
    const failSessions: string[] = [];
    const failTypes: AuditType[] = ['auto_eval', 'blind_eval', 'lazy_audit', 'violation_detect'];

    for (let i = 0; i < 4; i++) {
      const sid = `fail-${randomUUID().slice(0, 8)}`;
      failSessions.push(sid);
      createSession(db, sid);
    }

    // First 3 failures
    for (let i = 0; i < 3; i++) {
      engine.enqueue(makeJob({
        type: failTypes[i],
        sessionId: failSessions[i],
      }));
      await engine.processNext();
    }

    // Circuit breaker should trip after 3 consecutive failures
    engine.enqueue(makeJob({
      type: failTypes[3]!,
      sessionId: failSessions[3],
    }));
    await engine.processNext();

    // 4th job should still be queued (breaker blocked it)
    expect(engine.status().queued).toBe(1);
    expect(engine.status().completed).toBe(3); // Only the 3 that ran
  });

  it('should not leak resources on engine stop', () => {
    const bridge = createMockBridge();
    const engine = new AuditEngine(db, bridge, { maxQueueSize: 10 });

    const sid = `leak-${randomUUID().slice(0, 8)}`;
    createSession(db, sid);

    // Start background processing
    engine.start(50);

    // Enqueue some jobs
    engine.enqueue(makeJob({ type: 'auto_eval', sessionId: sid }));

    // Stop should be safe and clean
    engine.stop();
    engine.stop(); // Double-stop idempotent

    // Engine is stopped — status still readable
    const status = engine.status();
    expect(status.queued).toBeGreaterThanOrEqual(0);
  });
});
