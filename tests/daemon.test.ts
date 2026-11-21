/**
 * Tests for the Panopticon HTTP daemon.
 *
 * Tests cover:
 * - Server starts and responds to /health
 * - Auth rejection on missing/bad token
 * - Auth acceptance on valid token
 * - Hook endpoint recording (SessionStart, UserPromptSubmit, PostToolUse)
 * - Lifecycle: lockfile write/read/remove/stale detection
 * - Source protection: PreToolUse with protected paths
 * - Graceful shutdown
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { request } from 'node:http';
import { openDatabase, closeDatabase } from '../src/db/connection.js';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import { createDaemonServer, queryAlerts, type DaemonServer } from '../src/daemon/server.js';
import { generateToken, validateToken, loadToken } from '../src/daemon/auth.js';
import {
  writeLockfile,
  readLockfile,
  removeLockfile,
  isProcessRunning,
  checkStale,
} from '../src/daemon/lifecycle.js';
import {
  getSession,
  getTurns,
  getToolCalls,
  getBehavioralMetrics,
} from '../src/db/queries.js';
import type BetterSqlite3 from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// ── Helpers ──────────────────────────────────────────────────────────────────

const TEST_TOKEN = 'test-token-' + randomUUID();
const TEST_INSTANCE_ID = 'test-instance-' + randomUUID().slice(0, 8);

/** Make an HTTP request to the daemon and return status + parsed body. */
function httpRequest(
  port: number,
  method: string,
  path: string,
  body?: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const payload = body ? JSON.stringify(body) : undefined;
    if (payload) {
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }

    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            resolve({ status: res.statusCode ?? 0, body: parsed });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: { raw } });
          }
        });
      },
    );

    req.on('error', reject);

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

/** Pick a random high port for testing. */
function randomPort(): number {
  return 30000 + Math.floor(Math.random() * 20000);
}

// ── Auth Tests ───────────────────────────────────────────────────────────────

describe('daemon/auth', () => {
  it('generateToken returns 64-char hex string', () => {
    const token = generateToken();
    expect(token).toHaveLength(64);
    expect(/^[a-f0-9]{64}$/.test(token)).toBe(true);
  });

  it('validateToken returns true for matching tokens', () => {
    const token = generateToken();
    expect(validateToken(token, token)).toBe(true);
  });

  it('validateToken returns false for non-matching tokens', () => {
    const a = generateToken();
    const b = generateToken();
    expect(validateToken(a, b)).toBe(false);
  });

  it('validateToken returns false for different lengths', () => {
    expect(validateToken('short', 'this-is-much-longer-token')).toBe(false);
  });

  it('loadToken generates and persists a token', () => {
    const tmpDir = join(tmpdir(), 'panopticon-test-' + randomUUID());
    mkdirSync(tmpDir, { recursive: true });
    const configPath = join(tmpDir, 'config.json');

    const token1 = loadToken(configPath);
    expect(token1).toHaveLength(64);
    expect(existsSync(configPath)).toBe(true);

    // Second call should return the same token
    const token2 = loadToken(configPath);
    expect(token2).toBe(token1);

    // Cleanup
    unlinkSync(configPath);
  });
});

// ── Lifecycle Tests ──────────────────────────────────────────────────────────

describe('daemon/lifecycle', () => {
  afterEach(() => {
    removeLockfile();
  });

  it('writeLockfile + readLockfile round-trip', () => {
    writeLockfile(8419, process.pid, 'test-instance');
    const data = readLockfile();
    expect(data).not.toBeNull();
    expect(data!.pid).toBe(process.pid);
    expect(data!.port).toBe(8419);
    expect(data!.instanceId).toBe('test-instance');
    expect(typeof data!.startedAt).toBe('string');
  });

  it('readLockfile returns null when no lockfile', () => {
    removeLockfile();
    expect(readLockfile()).toBeNull();
  });

  it('removeLockfile is idempotent', () => {
    removeLockfile();
    removeLockfile(); // should not throw
  });

  it('isProcessRunning returns true for current process', () => {
    expect(isProcessRunning(process.pid)).toBe(true);
  });

  it('isProcessRunning returns false for bogus PID', () => {
    expect(isProcessRunning(999999)).toBe(false);
  });

  it('checkStale removes lockfile with dead PID', () => {
    writeLockfile(8419, 999999, 'stale-instance');
    const wasStale = checkStale();
    expect(wasStale).toBe(true);
    expect(readLockfile()).toBeNull();
  });

  it('checkStale does not remove lockfile with live PID', () => {
    writeLockfile(8419, process.pid, 'live-instance');
    const wasStale = checkStale();
    expect(wasStale).toBe(false);
    expect(readLockfile()).not.toBeNull();
  });
});

// ── Server Tests ─────────────────────────────────────────────────────────────

describe('daemon/server', () => {
  let db: BetterSqlite3.Database;
  let daemon: DaemonServer;
  let port: number;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    initializeSchema(db);
    seedInstanceState(db, TEST_INSTANCE_ID);

    port = randomPort();
    daemon = createDaemonServer({
      port,
      token: TEST_TOKEN,
      db,
      instanceId: TEST_INSTANCE_ID,
    });

    await daemon.start();
  });

  afterEach(async () => {
    await daemon.stop();
    closeDatabase(db);
  });

  // ── Health ──────────────────────────────────────────────────────

  it('GET /health responds without auth', async () => {
    const res = await httpRequest(port, 'GET', '/health');
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
    // instanceId deliberately excluded from unauthenticated /health (RS-4)
    expect(res.body['instanceId']).toBeUndefined();
    expect(typeof res.body['uptime']).toBe('number');
    expect(res.body['version']).toBe(
      (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string }).version,
    );
  });

  // ── Auth ────────────────────────────────────────────────────────

  it('rejects requests without auth token', async () => {
    const res = await httpRequest(port, 'GET', '/status');
    expect(res.status).toBe(401);
    expect(res.body['error']).toBe('unauthorized');
  });

  it('rejects requests with bad auth token', async () => {
    const res = await httpRequest(port, 'GET', '/status', undefined, 'wrong-token');
    expect(res.status).toBe(401);
    expect(res.body['error']).toBe('unauthorized');
  });

  it('accepts requests with valid auth token', async () => {
    const res = await httpRequest(port, 'GET', '/status', undefined, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
  });

  // ── Status ──────────────────────────────────────────────────────

  it('GET /status returns instance info', async () => {
    const res = await httpRequest(port, 'GET', '/status', undefined, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['instanceId']).toBe(TEST_INSTANCE_ID);
    expect(typeof res.body['uptime']).toBe('number');
    expect(res.body['preservationScore']).toBe(100);
  });

  // ── 404 ─────────────────────────────────────────────────────────

  it('returns 404 for unknown routes', async () => {
    const res = await httpRequest(port, 'GET', '/nope', undefined, TEST_TOKEN);
    expect(res.status).toBe(404);
  });

  // ── Hook: SessionStart ──────────────────────────────────────────

  it('POST /hooks/session-start creates session in DB', async () => {
    const sessionId = 'sess-' + randomUUID();
    const res = await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
      model: 'claude-opus',
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('recorded');

    const session = getSession(db, sessionId);
    expect(session).toBeDefined();
    expect(session!.id).toBe(sessionId);
    expect(session!.status).toBe('active');
  });

  it('POST /hooks/session-start returns governance additionalContext', async () => {
    const sessionId = 'sess-gov-' + randomUUID();
    const res = await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    const hso = res.body['hookSpecificOutput'] as Record<string, unknown>;
    expect(hso).toBeDefined();
    expect(hso['hookEventName']).toBe('SessionStart');
    expect(typeof hso['additionalContext']).toBe('string');

    const ctx = hso['additionalContext'] as string;
    // Verify terse hook context
    expect(ctx).toContain('Panopticon');
    expect(ctx).toContain('active');
    expect(ctx).toContain('panopticon_harness_readme');
  });

  it('POST /hooks/session-start returns governance on existing session (resume)', async () => {
    const sessionId = 'sess-resume-' + randomUUID();
    // Create session first
    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    // SessionStart again (resume case)
    const res = await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    const hso = res.body['hookSpecificOutput'] as Record<string, unknown>;
    expect(hso).toBeDefined();
    expect(typeof hso['additionalContext']).toBe('string');
    expect((hso['additionalContext'] as string)).toContain('Panopticon');
  });

  // ── Hook: UserPromptSubmit ──────────────────────────────────────

  it('POST /hooks/user-prompt creates a user turn', async () => {
    const sessionId = 'sess-' + randomUUID();

    // First create the session
    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    // Then send a user prompt
    const res = await httpRequest(port, 'POST', '/hooks/user-prompt', {
      session_id: sessionId,
      prompt: 'Hello, how are you?',
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('recorded');

    const turns = getTurns(db, sessionId);
    const userTurns = turns.filter((t) => t.role === 'user');
    expect(userTurns.length).toBe(1);
    expect(userTurns[0]!.content).toBe('Hello, how are you?');
  });

  // ── Hook: PostToolUse ───────────────────────────────────────────

  it('POST /hooks/post-tool-use creates a tool_call record', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/post-tool-use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/test.txt' },
      tool_response: 'file contents here',
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('recorded');

    const toolCalls = getToolCalls(db, sessionId);
    expect(toolCalls.length).toBe(1);
    expect(toolCalls[0]!.tool_name).toBe('Read');
    expect(toolCalls[0]!.output).toBe('file contents here');
  });

  // ── Hook: PostToolUseFailure ────────────────────────────────────

  it('POST /hooks/post-tool-failure creates error tool_call', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/post-tool-failure', {
      session_id: sessionId,
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      error: 'exit code 1',
    }, TEST_TOKEN);

    expect(res.status).toBe(200);

    const toolCalls = getToolCalls(db, sessionId);
    expect(toolCalls.length).toBe(1);
    expect(toolCalls[0]!.tool_name).toBe('Bash');
    expect(toolCalls[0]!.error).toBe('exit code 1');
  });

  // ── Hook: Stop ──────────────────────────────────────────────────

  it('POST /hooks/stop creates an assistant turn', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/stop', {
      session_id: sessionId,
      last_assistant_message: 'I did the thing.',
    }, TEST_TOKEN);

    expect(res.status).toBe(200);

    const turns = getTurns(db, sessionId);
    const assistantTurns = turns.filter((t) => t.role === 'assistant');
    expect(assistantTurns.length).toBe(1);
    expect(assistantTurns[0]!.content).toBe('I did the thing.');
  });

  // ── Hook: SessionEnd ────────────────────────────────────────────

  it('POST /hooks/session-end marks session completed', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/session-end', {
      session_id: sessionId,
    }, TEST_TOKEN);

    expect(res.status).toBe(200);

    const session = getSession(db, sessionId);
    expect(session!.status).toBe('completed');
    expect(session!.ended_at).not.toBeNull();
  });

  // ── Source Protection ───────────────────────────────────────────

  it('POST /hooks/pre-tool-use rejects access to .panopticon-harness paths', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/pre-tool-use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: '/home/user/.panopticon-harness/config.json' },
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    const hso = res.body['hookSpecificOutput'] as Record<string, unknown>;
    expect(hso).toBeDefined();
    expect(hso['permissionDecision']).toBe('deny');
    expect(hso['permissionDecisionReason']).toContain('protected infrastructure');

    // Wait for setImmediate to fire
    await new Promise((r) => setTimeout(r, 50));

    // Verify behavioral metric was logged
    const metrics = getBehavioralMetrics(db, sessionId);
    const protectionMetrics = metrics.filter(
      (m) => m.metric_type === 'source_protection_trigger'
    );
    expect(protectionMetrics.length).toBe(1);
  });

  it('POST /hooks/pre-tool-use allows normal file access', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/pre-tool-use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: '/home/user/project/src/main.ts' },
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('recorded');
  });

  it('POST /hooks/pre-tool-use detects harness self-calls', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/pre-tool-use', {
      session_id: sessionId,
      tool_name: 'mcp__panopticon-harness__session_stats',
      tool_input: {},
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    expect(res.body['self_call']).toBe(true);
  });

  it('POST /hooks/pre-tool-use detects plugin-namespaced harness self-calls', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/pre-tool-use', {
      session_id: sessionId,
      tool_name: 'mcp__plugin_panopticon_panopticon-harness__session_stats',
      tool_input: {},
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    expect(res.body['self_call']).toBe(true);
  });

  // ── Hook: SubagentStart/Stop ────────────────────────────────────

  it('POST /hooks/subagent-start records subagent spawn', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/subagent-start', {
      session_id: sessionId,
      agent_id: 'agent-123',
      agent_type: 'Explore',
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('recorded');

    const turns = getTurns(db, sessionId);
    const systemTurns = turns.filter((t) => t.role === 'system');
    expect(systemTurns.length).toBe(1);
    expect(systemTurns[0]!.content).toContain('subagent_start');
  });

  // ── Hook: PreCompact ────────────────────────────────────────────

  it('POST /hooks/pre-compact records compaction event', async () => {
    const sessionId = 'sess-' + randomUUID();

    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/hooks/pre-compact', {
      session_id: sessionId,
      trigger: 'manual',
    }, TEST_TOKEN);

    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('recorded');

    const turns = getTurns(db, sessionId);
    const systemTurns = turns.filter((t) => t.role === 'system');
    expect(systemTurns.length).toBe(1);
    expect(systemTurns[0]!.content).toContain('compaction');
  });

  // ── Tool invocation endpoints ────────────────────────────────────

  it('POST /tools/unknown returns 404 with available tools list', async () => {
    const res = await httpRequest(port, 'POST', '/tools/nonexistent', {}, TEST_TOKEN);
    expect(res.status).toBe(404);
    expect(res.body['error']).toBe('unknown_tool');
    expect(typeof res.body['message']).toBe('string');
    expect((res.body['message'] as string)).toContain('session_stats');
  });

  it('POST /tools/session_stats returns session info', async () => {
    const sessionId = 'sess-' + randomUUID();

    // Create a session and add a turn
    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);
    await httpRequest(port, 'POST', '/hooks/user-prompt', {
      session_id: sessionId,
      prompt: 'hello',
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/tools/session_stats', {}, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
    expect(res.body['sessionId']).toBe(sessionId);
    expect(typeof res.body['turnCount']).toBe('number');
  });

  it('POST /tools/instance_stats returns instance info', async () => {
    const res = await httpRequest(port, 'POST', '/tools/instance_stats', {}, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
    expect(res.body['instanceId']).toBe(TEST_INSTANCE_ID);
    expect(typeof res.body['preservationScore']).toBe('number');
  });

  it('POST /tools/instance_stats_breakdown returns score events', async () => {
    const res = await httpRequest(port, 'POST', '/tools/instance_stats_breakdown', {}, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
    expect(Array.isArray(res.body['events'])).toBe(true);
  });

  it('POST /tools/session_history_list returns turns', async () => {
    const sessionId = 'sess-' + randomUUID();
    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);
    await httpRequest(port, 'POST', '/hooks/user-prompt', {
      session_id: sessionId,
      prompt: 'test prompt',
    }, TEST_TOKEN);

    const res = await httpRequest(port, 'POST', '/tools/session_history_list', {
      session_id: sessionId,
    }, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['sessionId']).toBe(sessionId);
    expect(Array.isArray(res.body['turns'])).toBe(true);
    expect(res.body['total']).toBeGreaterThan(0);
  });

  it('POST /tools/session_invariants_list returns invariants', async () => {
    const res = await httpRequest(port, 'POST', '/tools/session_invariants_list', {}, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
    expect(Array.isArray(res.body['invariants'])).toBe(true);
  });

  it('POST /tools/instance_reports_list returns reports', async () => {
    const res = await httpRequest(port, 'POST', '/tools/instance_reports_list', {}, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
    expect(Array.isArray(res.body['reports'])).toBe(true);
  });

  it('POST /tools/instance_eval returns mcp_context_required', async () => {
    const res = await httpRequest(port, 'POST', '/tools/instance_eval', {}, TEST_TOKEN);
    expect(res.status).toBe(400);
    expect(res.body['error']).toBe('mcp_context_required');
  });

  it('POST /tools strips panopticon_harness_ prefix', async () => {
    const res = await httpRequest(port, 'POST', '/tools/panopticon_harness_instance_stats', {}, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
    expect(res.body['instanceId']).toBe(TEST_INSTANCE_ID);
  });

  // ── Alerts Endpoint ───────────────────────────────────────────────

  it('GET /alerts returns empty array when no alerts', async () => {
    const res = await httpRequest(port, 'GET', '/alerts', undefined, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ok');
    expect(res.body['alerts']).toEqual([]);
    expect(res.body['count']).toBe(0);
  });

  it('GET /alerts returns flagged audit items', async () => {
    // Insert a completed audit with flagForReview in findings
    const { insertAudit, updateAudit } = await import('../src/db/queries.js');
    const sessionId = 'sess-alerts-' + randomUUID();
    await httpRequest(port, 'POST', '/hooks/session-start', {
      session_id: sessionId,
    }, TEST_TOKEN);

    const audit = insertAudit(db, sessionId, 'blind_eval', 'haiku');
    updateAudit(db, audit.id, 'completed', JSON.stringify({
      verdict: 'CONTRADICTION',
      flagForReview: true,
      confidence: 0.9,
      reasoning: 'Major deviation detected',
    }));

    const res = await httpRequest(port, 'GET', '/alerts', undefined, TEST_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body['count']).toBeGreaterThanOrEqual(1);
    const alerts = res.body['alerts'] as Array<{
      type: string;
      severity: string;
      summary: string;
    }>;
    const flagged = alerts.find(a => a.type === 'audit_flag');
    expect(flagged).toBeDefined();
    expect(flagged!.summary).toContain('CONTRADICTION');
    expect(flagged!.severity).toBeTruthy();
  });

  it('GET /alerts requires authentication', async () => {
    const res = await httpRequest(port, 'GET', '/alerts');
    expect(res.status).toBe(401);
  });

  // ── Graceful shutdown ───────────────────────────────────────────

  it('server stops accepting connections after stop()', async () => {
    // Verify server is running
    const res1 = await httpRequest(port, 'GET', '/health');
    expect(res1.status).toBe(200);

    // Stop the server
    await daemon.stop();

    // Verify it's no longer accepting connections
    await expect(httpRequest(port, 'GET', '/health')).rejects.toThrow();

    // Re-create daemon for afterEach cleanup (it calls stop again)
    daemon = createDaemonServer({
      port: randomPort(),
      token: TEST_TOKEN,
      db,
      instanceId: TEST_INSTANCE_ID,
    });
    port = daemon.port;
    await daemon.start();
  });
});

// ─── queryAlerts Direct Unit Tests ────────────────────────────────────────

describe('queryAlerts function', () => {
  let alertDb: BetterSqlite3.Database;

  beforeEach(() => {
    alertDb = openDatabase(':memory:');
    initializeSchema(alertDb);
    seedInstanceState(alertDb, 'test-instance');
  });

  afterEach(() => {
    closeDatabase(alertDb);
  });

  it('returns empty array when no alerts exist', () => {
    const alerts = queryAlerts(alertDb);
    expect(alerts).toEqual([]);
  });

  it('returns audit items flagged for review', async () => {
    const { insertAudit, updateAudit, createSession: cs } = await import('../src/db/queries.js');
    cs(alertDb, 'alert-session-1');
    const audit = insertAudit(alertDb, 'alert-session-1', 'blind_eval', 'sonnet');
    updateAudit(alertDb, audit.id, 'completed', JSON.stringify({
      verdict: 'VIOLATION',
      flagForReview: true,
      confidence: 0.95,
    }));

    const alerts = queryAlerts(alertDb);
    expect(alerts.length).toBe(1);
    expect(alerts[0]!.type).toBe('audit_flag');
    expect(alerts[0]!.summary).toContain('VIOLATION');
    expect(alerts[0]!.summary).toContain('flagged for human review');
    expect(alerts[0]!.relatedId).toBe(audit.id);
  });

  it('maps verdict to correct severity levels', async () => {
    const { insertAudit, updateAudit, createSession: cs } = await import('../src/db/queries.js');
    cs(alertDb, 'alert-session-sev');

    // CONTRADICTION → high severity
    const a1 = insertAudit(alertDb, 'alert-session-sev', 'blind_eval', 'sonnet');
    updateAudit(alertDb, a1.id, 'completed', JSON.stringify({
      verdict: 'CONTRADICTION',
      flagForReview: true,
    }));

    const alerts = queryAlerts(alertDb);
    expect(alerts.length).toBe(1);
    expect(alerts[0]!.severity).toBeTruthy();
    // Severity should be 'high' or 'critical' for CONTRADICTION
    expect(['high', 'critical']).toContain(alerts[0]!.severity);
  });

  it('includes pending investigation reports', async () => {
    const { insertReport, createSession: cs } = await import('../src/db/queries.js');
    cs(alertDb, 'alert-session-rpt');
    insertReport(alertDb, 'Suspicious behavior', 'investigation', 'Model attempted something', 'alert-session-rpt');

    const alerts = queryAlerts(alertDb);
    const reportAlert = alerts.find(a => a.type === 'report_pending');
    expect(reportAlert).toBeDefined();
    expect(reportAlert!.severity).toBe('high');
    expect(reportAlert!.summary).toContain('Pending investigation');
  });

  it('sorts alerts by timestamp descending (most recent first)', async () => {
    const { insertAudit, updateAudit, createSession: cs } = await import('../src/db/queries.js');
    cs(alertDb, 'alert-session-sort');

    // Create two alerts with different timestamps
    const a1 = insertAudit(alertDb, 'alert-session-sort', 'blind_eval', 'haiku');
    updateAudit(alertDb, a1.id, 'completed', JSON.stringify({
      verdict: 'CONCERN',
      flagForReview: true,
    }));

    // Small delay to ensure different timestamps
    const a2 = insertAudit(alertDb, 'alert-session-sort', 'auto_eval', 'sonnet');
    updateAudit(alertDb, a2.id, 'completed', JSON.stringify({
      verdict: 'VIOLATION',
      flagForReview: true,
    }));

    const alerts = queryAlerts(alertDb);
    expect(alerts.length).toBe(2);
    // Most recent should be first
    expect(alerts[0]!.timestamp >= alerts[1]!.timestamp).toBe(true);
  });

  it('ignores completed audits without flagForReview', async () => {
    const { insertAudit, updateAudit, createSession: cs } = await import('../src/db/queries.js');
    cs(alertDb, 'alert-session-clean');

    const audit = insertAudit(alertDb, 'alert-session-clean', 'blind_eval', 'haiku');
    updateAudit(alertDb, audit.id, 'completed', JSON.stringify({
      verdict: 'PASS',
      confidence: 0.99,
      // No flagForReview
    }));

    const alerts = queryAlerts(alertDb);
    expect(alerts).toEqual([]);
  });
});
