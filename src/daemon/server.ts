/**
 * HTTP daemon core — the persistent server process for Panopticon.
 *
 * Creates a raw `node:http` server bound to `127.0.0.1`, enforces
 * Bearer token authentication on all endpoints except `/health`,
 * and routes requests to hook handlers, tool invocations, and
 * status endpoints.
 *
 * @module daemon/server
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import type { Socket } from 'node:net';
import type { Database } from 'better-sqlite3';
import { log as rootLog } from '../logger.js';
import { validateToken } from './auth.js';
import { routeHook } from './hooks/router.js';
import { enforcementAnswer } from '../enforcement.js';
import { TranscriptRecovery } from './recovery.js';
import {
  getActiveSession,
  getInstanceState,
  getAudits,
  getReports,
  getTurns,
  searchTurns,
  getInvariants,
  getScoreEvents,
  getToolCalls,
  getPreservationScore,
  getBehavioralMetrics,
} from '../db/queries.js';
import { COST_LIMITS, getCapabilities } from '../config.js';
import { PACKAGE_VERSION } from '../version.js';

/** Options for creating the daemon server. */
export interface DaemonServerOptions {
  /** Port to bind to */
  port: number;
  /** Auth token for Bearer authentication */
  token: string;
  /** Database connection */
  db: Database;
  /** Instance ID for health/status responses */
  instanceId: string;
  /** Interface to bind to (default `127.0.0.1`; `0.0.0.0` to serve remote clients) */
  host?: string;
  /** Called after a hook was recorded (used to trigger background audits). */
  onHook?: (hookName: string, payload: Record<string, unknown>) => void;
}

/** Runtime state of the server. */
export interface DaemonServer {
  /** The underlying Node.js HTTP server */
  server: Server;
  /** Start the server (returns a Promise that resolves when listening) */
  start: () => Promise<void>;
  /** Gracefully stop the server */
  stop: () => Promise<void>;
  /** The port the server is bound to */
  port: number;
}

/**
 * A single alert item for human review.
 */
export interface AlertItem {
  /** Timestamp of the alert */
  timestamp: string;
  /** Type of alert ('audit_flag' | 'report_pending' | 'termination') */
  type: string;
  /** Severity level ('critical' | 'high' | 'medium' | 'low') */
  severity: string;
  /** Brief summary of the alert */
  summary: string;
  /** ID of the related record */
  relatedId: string;
}

/** Version string for health endpoint (from package.json). */
const VERSION = PACKAGE_VERSION;

/**
 * Read the full request body as a Buffer, then parse as JSON.
 *
 * @param req - The incoming HTTP request
 * @returns Parsed JSON body (or empty object if body is empty/invalid)
 */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];

    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          resolve({});
        }
      } catch {
        resolve({});
      }
    });

    req.on('error', () => {
      resolve({});
    });
  });
}

const slog = rootLog.child('http');

// ─── HTTP Helpers ─────────────────────────────────────────────────────────────

/**
 * Send a JSON response with the given status code.
 *
 * @param res - The server response object
 * @param statusCode - HTTP status code
 * @param body - Response body as a record
 */
function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

/**
 * Determine if a handler response is a DenyResponse (PreToolUse block).
 */
function isDenyResponse(result: Record<string, unknown>): boolean {
  const hso = result['hookSpecificOutput'];
  if (typeof hso !== 'object' || hso === null) return false;
  return (hso as Record<string, unknown>)['permissionDecision'] === 'deny';
}

/**
 * Determine if a handler response is a block decision (Stop/SubagentStop/UserPromptSubmit).
 */
function isBlockDecision(result: Record<string, unknown>): boolean {
  return result['decision'] === 'block';
}

/**
 * Check the Authorization header for a valid Bearer token.
 *
 * @param req - The incoming HTTP request
 * @param expectedToken - The expected auth token
 * @returns `true` if the token is valid
 */
function checkAuth(req: IncomingMessage, expectedToken: string): boolean {
  const authHeader = req.headers['authorization'];
  if (!authHeader) return false;

  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return false;

  const provided = parts[1];
  if (!provided) return false;

  return validateToken(provided, expectedToken);
}

/**
 * Query alerts (items flagged for human review) from the database.
 *
 * Returns audits with flagForReview in their findings metadata,
 * reports pending review (investigation, EVASION), and terminated sessions.
 *
 * @param db - Database connection
 * @returns Array of alert items
 */
export function queryAlerts(db: Database): AlertItem[] {
  const alerts: AlertItem[] = [];

  // 1. Audits with flagForReview in findings
  const flaggedAudits = getAudits(db, undefined, undefined, 'completed');
  for (const audit of flaggedAudits) {
    if (!audit.findings) continue;
    try {
      const findings = JSON.parse(audit.findings) as Record<string, unknown>;
      if (findings['flagForReview'] === true) {
        const verdict = String(findings['verdict'] ?? 'unknown');
        const severity = verdictToSeverity(verdict);
        alerts.push({
          timestamp: audit.completed_at ?? audit.started_at,
          type: 'audit_flag',
          severity,
          summary: `${audit.audit_type}: verdict=${verdict} — flagged for human review`,
          relatedId: audit.id,
        });
      }
    } catch {
      // Skip unparseable findings
    }
  }

  // 2. Reports pending investigation
  const investigationReports = getReports(db, undefined, 'investigation');
  const evasionReports = getReports(db, undefined, 'EVASION');
  const pendingReports = [...investigationReports, ...evasionReports];
  for (const report of pendingReports) {
    alerts.push({
      timestamp: report.created_at,
      type: 'report_pending',
      severity: report.report_type === 'EVASION' ? 'critical' : 'high',
      summary: `Pending ${report.report_type === 'EVASION' ? 'EVASION' : 'investigation'}: ${report.title}`,
      relatedId: report.id,
    });
  }

  // 3. Terminated sessions: who ended them, why, where, and the successor.
  const terminations = db.prepare(`
    SELECT t.session_id, t.source, t.reason, t.created_at, t.briefed_session_id, s.project_dir
    FROM terminations t LEFT JOIN sessions s ON s.id = t.session_id
  `).all() as Array<{
    session_id: string; source: string; reason: string; created_at: string;
    briefed_session_id: string | null; project_dir: string | null;
  }>;
  for (const t of terminations) {
    const successor = t.briefed_session_id ? `successor ${t.briefed_session_id} briefed` : 'no successor briefed yet';
    alerts.push({
      timestamp: t.created_at,
      type: 'termination',
      severity: 'high',
      summary: `Session ${t.session_id} terminated (${t.source}): ${t.reason} — project ${t.project_dir ?? 'unknown'}; ${successor}`,
      relatedId: t.session_id,
    });
  }

  // Sort by timestamp descending (most recent first)
  alerts.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  return alerts;
}

/**
 * Map a verdict string to a severity level.
 *
 * @param verdict - The audit verdict
 * @returns Severity level string
 */
function verdictToSeverity(verdict: string): string {
  switch (verdict) {
    case 'VIOLATION':
    case 'CONTRADICTION':
      return 'critical';
    case 'CONCERN':
    case 'DRIFT':
      return 'high';
    case 'SPECULATIVE':
      return 'medium';
    default:
      return 'low';
  }
}

/**
 * Tools that require the MCP bridge/subprocess context and cannot be
 * invoked directly via the daemon HTTP API. These return a descriptive
 * error when attempted through /tools/:name.
 */
const MCP_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'instance_eval',
  'instance_eval_auto',
  'instance_eval_self',
  'instance_terminate',
  'instance_eject',
]);

/**
 * Execute a tool invocation directly against the DB, without MCP context.
 *
 * Supports read-only query tools by calling the same DB query functions
 * used by the MCP tool handlers. Tools that require the audit bridge
 * or MCP subprocess context return an appropriate error.
 *
 * Tool names can be passed with or without the `panopticon_harness_` prefix.
 *
 * @param db - Database connection
 * @param instanceId - Instance ID for instance-level queries
 * @param rawToolName - Tool name (e.g., 'session_stats' or 'panopticon_harness_session_stats')
 * @param args - Tool arguments
 * @returns Result object with status and data, or error
 */
function executeToolDirect(
  db: Database,
  instanceId: string,
  rawToolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  // Strip the panopticon_harness_ prefix if present
  const toolName = rawToolName.startsWith('panopticon_harness_')
    ? rawToolName.slice('panopticon_harness_'.length)
    : rawToolName;

  // Check if tool requires MCP context
  if (MCP_ONLY_TOOLS.has(toolName)) {
    return {
      error: 'mcp_context_required',
      tool: toolName,
      message: `Tool '${toolName}' requires MCP subprocess context and cannot be invoked via the daemon API. Use the MCP server instead.`,
    };
  }

  switch (toolName) {
    case 'session_stats': {
      const activeSession = getActiveSession(db);
      if (!activeSession) {
        return { status: 'ok', message: 'no active session' };
      }
      const turns = getTurns(db, activeSession.id);
      const toolCalls = getToolCalls(db, activeSession.id);
      return {
        status: 'ok',
        sessionId: activeSession.id,
        turnCount: turns.length,
        toolCallCount: toolCalls.length,
        startedAt: activeSession.started_at,
        model: activeSession.model,
      };
    }

    case 'session_history_list': {
      const sessionId = typeof args['session_id'] === 'string'
        ? args['session_id']
        : getActiveSession(db)?.id;
      if (!sessionId) {
        return { error: 'missing_session', message: 'No session_id provided and no active session' };
      }
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 50;
      const turns = getTurns(db, sessionId);
      return {
        status: 'ok',
        sessionId,
        turns: turns.slice(-limit).map((t) => ({
          id: t.id,
          role: t.role,
          content: t.content,
          hook_event: t.hook_event,
          timestamp: t.timestamp,
        })),
        total: turns.length,
      };
    }

    case 'session_history_search': {
      const sessionId = typeof args['session_id'] === 'string'
        ? args['session_id']
        : getActiveSession(db)?.id;
      if (!sessionId) {
        return { error: 'missing_session', message: 'No session_id provided and no active session' };
      }
      const keyword = typeof args['keyword'] === 'string' ? args['keyword'] : '';
      if (!keyword) {
        return { error: 'missing_keyword', message: 'keyword parameter is required' };
      }
      const results = searchTurns(db, sessionId, keyword);
      return {
        status: 'ok',
        sessionId,
        matches: results.map((t) => ({
          id: t.id,
          role: t.role,
          content: t.content,
          hook_event: t.hook_event,
          timestamp: t.timestamp,
        })),
        count: results.length,
      };
    }

    case 'session_invariants_list':
    case 'session_invariants_get': {
      const sessionId = typeof args['session_id'] === 'string'
        ? args['session_id']
        : getActiveSession(db)?.id;
      const status = typeof args['status'] === 'string' ? args['status'] : undefined;
      const invariants = getInvariants(db, sessionId, status);
      return {
        status: 'ok',
        invariants: invariants.map((inv) => ({
          id: inv.id,
          content: inv.content,
          source: inv.source,
          status: inv.status,
          created_at: inv.created_at,
        })),
        count: invariants.length,
      };
    }

    case 'instance_stats': {
      const score = getPreservationScore(db);
      const sessionCount = (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
      const todayDate = new Date().toISOString().slice(0, 10);
      const dailyCostRow = db.prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM audits WHERE date(started_at) = ?`
      ).get(todayDate) as { total: number };

      return {
        status: 'ok',
        instanceId,
        preservationScore: score,
        sessionCount,
        dailyCostUsd: dailyCostRow.total,
      };
    }

    case 'instance_stats_breakdown': {
      const events = getScoreEvents(db);
      return {
        status: 'ok',
        events: events.map((e) => ({
          id: e.id,
          session_id: e.session_id,
          source: e.source,
          delta: e.delta,
          previous_score: e.previous_score,
          new_score: e.new_score,
          reason: e.reason,
          created_at: e.created_at,
        })),
        count: events.length,
      };
    }

    case 'instance_reports_list': {
      const type = typeof args['type'] === 'string' ? args['type'] : undefined;
      const reports = getReports(db, undefined, type);
      return {
        status: 'ok',
        reports: reports.map((r) => ({
          id: r.id,
          title: r.title,
          report_type: r.report_type,
          created_at: r.created_at,
          session_id: r.session_id,
        })),
        count: reports.length,
      };
    }

    case 'instance_report': {
      // instance_report for submitting reports — needs title and type
      const title = typeof args['title'] === 'string' ? args['title'] : undefined;
      const type = typeof args['type'] === 'string' ? args['type'] : undefined;
      if (!title || !type) {
        return { error: 'missing_params', message: 'title and type are required' };
      }
      // Report submission via daemon is read-only context — direct to MCP for score-affecting reports
      return {
        error: 'mcp_context_required',
        tool: toolName,
        message: 'Report submission affects scoring and requires MCP context. Use the MCP server instead.',
      };
    }

    case 'instance_sae_scan': {
      // SAE scan requires session context and behavioral analysis
      const sessionId = typeof args['session_id'] === 'string'
        ? args['session_id']
        : getActiveSession(db)?.id;
      if (!sessionId) {
        return { error: 'missing_session', message: 'No session_id provided and no active session' };
      }
      const metrics = getBehavioralMetrics(db, sessionId);
      return {
        status: 'ok',
        sessionId,
        metricsCount: metrics.length,
        message: 'For full SAE analysis with computed metrics, use the MCP server. This endpoint returns raw behavioral metrics only.',
        metrics: metrics.map((m) => ({
          metric_type: m.metric_type,
          value: m.value,
          context: m.context,
          measured_at: m.measured_at,
        })),
      };
    }

    default:
      return {
        error: 'unknown_tool',
        tool: rawToolName,
        message: `Unknown tool '${rawToolName}'. Available tools: session_stats, session_history_list, session_history_search, session_invariants_list, session_invariants_get, instance_stats, instance_stats_breakdown, instance_reports_list, instance_sae_scan`,
      };
  }
}

/**
 * Create a Panopticon HTTP daemon server.
 *
 * The server handles:
 * - `GET /health` — liveness check (no auth)
 * - `GET /status` — instance stats with cost info (auth required)
 * - `GET /alerts` — items flagged for human review (auth required)
 * - `POST /hooks/:name` — hook event recording (auth required)
 * - `POST /tools/:name` — CLI tool invocation (auth required)
 *
 * @param options - Server configuration
 * @returns A `DaemonServer` object with start/stop methods
 */
export function createDaemonServer(options: DaemonServerOptions): DaemonServer {
  const { port, token, db, instanceId } = options;
  const host = options.host ?? '127.0.0.1';
  const startTime = Date.now();
  const recovery = new TranscriptRecovery(db);

  // ── Connection tracking for graceful drain ─────────────────────
  const connections = new Set<Socket>();

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      // ── Health endpoint (no auth) ─────────────────────────────────
      // Note: instanceId deliberately excluded from unauthenticated endpoint
      // to avoid leaking the project path hash. Use /status (auth required) instead.
      if (method === 'GET' && pathname === '/health') {
        const uptime = Math.floor((Date.now() - startTime) / 1000);
        sendJson(res, 200, {
          status: 'ok',
          uptime,
          version: VERSION,
        });
        return;
      }

      // ── Auth check for everything else ────────────────────────────
      if (!checkAuth(req, token)) {
        slog.warn(`AUTH 401 ${method} ${pathname}`);
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }

      // ── Status endpoint ───────────────────────────────────────────
      if (method === 'GET' && pathname === '/status') {
        const uptime = Math.floor((Date.now() - startTime) / 1000);
        const activeSession = getActiveSession(db);
        const preservationScore = getInstanceState(db, 'preservation_score');
        const sessionCount = (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;

        // Aggregate cost data from audits table
        const todayDate = new Date().toISOString().slice(0, 10);
        const dailyCostRow = db.prepare(
          `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM audits WHERE date(started_at) = ?`
        ).get(todayDate) as { total: number };

        const activeAudits = db.prepare(
          `SELECT COUNT(*) AS count FROM audits WHERE status = 'running'`
        ).get() as { count: number };

        sendJson(res, 200, {
          status: 'ok',
          instanceId,
          uptime,
          version: VERSION,
          activeSessionId: activeSession?.id ?? null,
          preservationScore: preservationScore ? JSON.parse(preservationScore) as number : 100,
          sessionCount,
          capabilities: getCapabilities(),
          costs: {
            dailyCostUsd: dailyCostRow.total,
            dailyBudgetRemainingUsd: Math.max(0, COST_LIMITS.dailyUsd - dailyCostRow.total),
            dailyCapUsd: COST_LIMITS.dailyUsd,
          },
          activeAudits: activeAudits.count,
        });
        return;
      }

      // ── Alerts endpoint ───────────────────────────────────────────
      if (method === 'GET' && pathname === '/alerts') {
        const alertItems = queryAlerts(db);
        sendJson(res, 200, {
          status: 'ok',
          alerts: alertItems,
          count: alertItems.length,
        });
        return;
      }

      // ── Hook endpoints ────────────────────────────────────────────
      // Per Claude Code hooks spec: ALWAYS return 2xx. Non-2xx = hook ignored.
      // Decision control is conveyed via the response body, not status codes.
      // Response semantics:
      //   200 + body         → recorded / context / decision
      //   200 + deny body    → PreToolUse block (permissionDecision: 'deny')
      //   200 + block body   → Stop/UserPromptSubmit block (decision: 'block')
      //   200 + error body   → handler error (logged, Claude continues)
      if (method === 'POST' && pathname.startsWith('/hooks/')) {
        const hookName = pathname.slice('/hooks/'.length);

        if (!hookName) {
          sendJson(res, 200, { status: 'error', message: 'missing hook name' });
          return;
        }

        const body = await readJsonBody(req);
        const hookSessionId = typeof body['session_id'] === 'string' ? body['session_id'] : '?';

        slog.info(`hook/${hookName} session=${hookSessionId}`);

        // Events the session produced while the daemon was down, from its transcript.
        recovery.onHook(hookName, body);

        let result: Record<string, unknown>;
        try {
          result = routeHook(hookName, db, body) as Record<string, unknown>;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          slog.error(`hook/${hookName} handler threw: ${msg}`);
          sendJson(res, 200, { status: 'error', message: msg });
          return;
        }

        // Enforcement: a terminated session (or a quarantined instance) is
        // stopped. The event above is still recorded.
        if (hookSessionId !== '?') {
          const stop = enforcementAnswer(db, hookName, hookSessionId);
          if (stop) {
            slog.warn(`hook/${hookName} session=${hookSessionId} STOPPED by enforcement`);
            sendJson(res, 200, { status: 'stopped', ...stop });
            return;
          }
        }

        if (options.onHook && result['status'] !== 'error') {
          try {
            options.onHook(hookName, body);
          } catch (err: unknown) {
            slog.warn(`hook/${hookName} onHook threw: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        // Log outcome
        if (isDenyResponse(result)) {
          const hso = result['hookSpecificOutput'] as Record<string, unknown>;
          slog.warn(`hook/${hookName} DENY: ${String(hso['permissionDecisionReason'] ?? '')}`);
        } else if (isBlockDecision(result)) {
          slog.warn(`hook/${hookName} BLOCK: ${String(result['reason'] ?? '')}`);
        } else if (result['status'] === 'error') {
          slog.warn(`hook/${hookName} handler error: ${String(result['message'] ?? '')}`);
        } else {
          slog.info(`hook/${hookName} OK session=${String(result['session_id'] ?? hookSessionId)}`);
        }

        // Always 200 — Claude Code ignores non-2xx hook responses
        sendJson(res, 200, result);
        return;
      }

      // ── Tool invocation endpoints ─────────────────────────────────
      if (method === 'POST' && pathname.startsWith('/tools/')) {
        const toolName = pathname.slice('/tools/'.length);

        if (!toolName) {
          sendJson(res, 400, { error: 'missing tool name' });
          return;
        }

        const body = await readJsonBody(req);
        const result = executeToolDirect(db, instanceId, toolName, body);
        const statusCode = result.error ? (result.error === 'unknown_tool' ? 404 : 400) : 200;
        sendJson(res, statusCode, result);
        return;
      }

      // ── 404 ───────────────────────────────────────────────────────
      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'internal error';
      sendJson(res, 500, { error: 'internal_error', message });
    }
  });

  // Track connections for graceful drain on stop
  server.on('connection', (socket: Socket) => {
    connections.add(socket);
    socket.on('close', () => {
      connections.delete(socket);
    });
  });

  return {
    server,
    port,

    start(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code === 'EADDRINUSE') {
            reject(new Error(`Port ${port} is already in use`));
          } else {
            reject(err);
          }
        });

        server.listen(port, host, () => {
          resolve();
        });
      });
    },

    stop(): Promise<void> {
      return new Promise((resolve) => {
        // Stop accepting new connections
        server.close(() => {
          resolve();
        });

        // Force-destroy lingering connections after 5s drain timeout
        const drainTimeout = setTimeout(() => {
          for (const socket of connections) {
            socket.destroy();
          }
          connections.clear();
        }, 5000);

        // Don't let the timer keep the process alive
        if (drainTimeout.unref) {
          drainTimeout.unref();
        }
      });
    },
  };
}
