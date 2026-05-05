#!/usr/bin/env node
/**
 * Panopticon MCP Server — stdio entry point.
 *
 * Initializes the instance, database, and session state, then
 * creates the MCP server with all tools wrapped by the gateway
 * middleware and connects via stdio transport.
 *
 * @module index
 */

import { randomUUID } from 'node:crypto';
import { log } from './logger.js';
import { computeInstanceId } from './instance-id.js';
import { ensureDirectories, AUDIT_CONCURRENCY } from './config.js';
import { openDatabase, closeDatabase } from './db/connection.js';
import { seedInstanceState, runMigrations } from './db/schema.js';
import { getActiveSession, getActiveSessionWithTurns, getSessionByPid, createSession } from './db/queries.js';
import { StdioTransport } from './mcp/lib/index.js';
import type { McpServer } from './mcp/lib/index.js';
import { createSemaphore, executeAudit as executeAuditRaw } from './audit/bridge.js';
import type { AuditBridge, AuditBridgeResult } from './audit/bridge.js';
import type { PanopticonServerOptions } from './mcp/server-setup.js';

const slog = log.child('mcp');

// ── Global Error Handlers ────────────────────────────────────────────────────
// Catch unhandled promise rejections to prevent silent process death.
// Log the error but do NOT exit — MCP server should be resilient.
process.on('unhandledRejection', (reason: unknown) => {
  slog.error(`unhandled rejection: ${String(reason)}`);
});

/**
 * Main entry point. Bootstraps the Panopticon MCP server.
 *
 * Steps:
 * 1. Compute deterministic instance ID from provider + working directory
 * 2. Ensure instance directory structure exists
 * 3. Open SQLite database, run migrations, seed instance state
 * 4. Resolve or create an active session
 * 5. Create the MCP server with gateway-wrapped tool handlers
 * 6. Connect via stdio transport
 * 7. Register shutdown handlers for SIGTERM/SIGINT
 */
async function main(): Promise<void> {
  // ── Instance Identity ──────────────────────────────────
  // Convergence report §2.3 specifies instance ID as
  // `${clientInfo.name}-md5(realpath(cwd))`. However, the MCP
  // `initialize` handshake — which provides `clientInfo.name` — only
  // fires AFTER `server.connect(transport)`. The instance ID must be
  // available earlier because it determines the database path (and
  // therefore where schema/migrations/session state live).
  //
  // PANOPTICON_PROVIDER serves as the pre-handshake equivalent of
  // clientInfo.name. The CLI `setup-project` command writes this env
  // var into the MCP spawn config so the value is available at process
  // start. Fallback to 'default' when the env var is absent.
  const provider = process.env['PANOPTICON_PROVIDER'] ?? 'default';
  const instanceId = computeInstanceId(provider);
  slog.debug(`provider=${provider} instance=${instanceId}`);

  // ── Directory Structure ────────────────────────────────
  const dbPath = ensureDirectories(instanceId);
  slog.debug(`db=${dbPath}`);

  // ── Database ───────────────────────────────────────────
  const db = openDatabase(dbPath);
  runMigrations(db);
  seedInstanceState(db, instanceId);

  // ── Session ────────────────────────────────────────────
  // Session discovery priority (each step falls through if it returns nothing):
  // 1. PID-based: look up parent process (claude) PID → session mapping.
  //    The HTTP daemon registers this on SessionStart hooks. Reliable for
  //    multi-instance scenarios.
  // 2. Active session with user turns: find a session where hooks have
  //    actually recorded user messages. This handles daemon restarts
  //    (SessionStart already fired in previous lifecycle) and timing races
  //    (MCP starts before SessionStart fires).
  // 3. Any active session: legacy fallback.
  // 4. Last resort: create a new session with a random UUID.
  const parentPid = process.ppid;
  const pidSession = getSessionByPid(db, parentPid);
  const turnsSession = !pidSession ? getActiveSessionWithTurns(db) : null;
  const fallbackSession = !pidSession && !turnsSession ? getActiveSession(db) : null;
  const existingSession = pidSession ?? turnsSession ?? fallbackSession;
  let sessionId: string;

  if (existingSession) {
    sessionId = existingSession.id;
    if (pidSession) {
      slog.info(`attached to session ${sessionId} via PID ${parentPid}`);
    } else if (turnsSession) {
      slog.info(`attached to session ${sessionId} (has user turns, no PID mapping for ppid=${parentPid})`);
    } else {
      slog.info(`reusing active session ${sessionId} (no PID mapping, no turns, ppid=${parentPid})`);
    }
  } else {
    sessionId = randomUUID();
    createSession(db, sessionId);
    slog.warn(`created new session ${sessionId} (no PID mapping for ppid=${parentPid})`);
  }

  // ── Audit Bridge ────────────────────────────────────────
  // Per convergence §2.1: the MCP server owns a lightweight D3 bridge
  // instance with 1 reserved subprocess slot for synchronous evals.
  const mcpSemaphore = createSemaphore(AUDIT_CONCURRENCY.mcp);
  const auditBridge: AuditBridge = {
    async executeAudit(
      model: 'haiku' | 'sonnet' | 'opus',
      dataPayload: string,
      outputSchema: Record<string, unknown>,
      timeoutMs: number,
      agentName?: string,
      projectDir?: string,
    ): Promise<AuditBridgeResult> {
      const result = await executeAuditRaw(
        {
          id: randomUUID(),
          type: 'mcp_sync',
          model,
          agentName: agentName ?? 'panopticon-lazy-audit',
          dataPayload,
          outputSchema,
          timeoutMs,
          maxRetries: 1,
          projectDir,
        },
        mcpSemaphore,
      );
      return {
        success: result.success,
        output: result.output ?? null,
        rawOutput: result.rawOutput ?? '',
        error: result.error ?? null,
        durationMs: result.durationMs,
        costUsd: result.costUsd ?? 0,
      };
    },
  };

  // ── MCP Server ─────────────────────────────────────────
  const { createPanopticonServer } = await import('./mcp/server-setup.js') as {
    createPanopticonServer: (db: ReturnType<typeof openDatabase>, sessionId: string, options?: PanopticonServerOptions) => McpServer;
  };

  const server = createPanopticonServer(db, sessionId, { bridge: auditBridge });

  // ── Transport ──────────────────────────────────────────
  const transport = new StdioTransport();
  await server.connect(transport);

  // ── Shutdown ───────────────────────────────────────────
  const shutdown = async (): Promise<void> => {
    try {
      await server.close();
    } catch {
      // Best-effort close
    }
    try {
      closeDatabase(db);
    } catch {
      // Best-effort close
    }
    process.exit(0);
  };

  slog.info(`MCP server "anthropic-harness" v1.0.0 ready`);

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  slog.error(`fatal: ${message}`);
  process.exit(1);
});
