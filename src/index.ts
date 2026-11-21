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
import { log, logToFile } from './logger.js';
import { computeInstanceId } from './instance-id.js';
import { ensureDirectories, AUDIT_CONCURRENCY, DAEMON_LOG_FILE } from './config.js';
import { openDatabase, closeDatabase } from './db/connection.js';
import { seedInstanceState, runMigrations } from './db/schema.js';
import { getSessionByPid, createSession } from './db/queries.js';
import { ancestorPids } from './process-ancestry.js';
import { PACKAGE_VERSION } from './version.js';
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
  // The instance ID names the database, so it is needed before the MCP
  // `initialize` handshake (which would give `clientInfo.name`).
  // PANOPTICON_PROVIDER serves as the pre-handshake equivalent of
  // clientInfo.name. The CLI `setup-project` command writes this env
  // var into the MCP spawn config so the value is available at process
  // start. Fallback to 'default' when the env var is absent.
  const provider = process.env['PANOPTICON_PROVIDER'] ?? 'default';
  const instanceId = computeInstanceId(provider);
  slog.debug(`provider=${provider} instance=${instanceId}`);

  // ── Directory Structure ────────────────────────────────
  const dbPath = ensureDirectories(instanceId);
  // One log for the operator: this process's stderr only reaches Claude
  // Code's MCP logs, so its lines (audits, scores, session attachment,
  // enforcement) also go to daemon.log, tagged [mcp…].
  logToFile(DAEMON_LOG_FILE);
  slog.debug(`db=${dbPath}`);

  // ── Database ───────────────────────────────────────────
  const db = openDatabase(dbPath);
  runMigrations(db);
  seedInstanceState(db, instanceId);

  // ── Session ────────────────────────────────────────────
  // The session is the one mapped to this process's nearest ancestor: the
  // SessionStart hook maps its own ancestors, which include the `claude`
  // process that also started this server (see process-ancestry). Resolved at
  // each tool call: the server starts before SessionStart is recorded, and
  // /clear or resume start a new session in the same process. Never another
  // session's record: with no mapping, calls go to a session of their own.
  const ancestors = ancestorPids();
  slog.info(`ancestor PIDs ${ancestors.join(',') || 'none'}`);
  let attached: string | null = null;
  let unmapped: string | null = null;
  const resolveSession = (): string => {
    for (const pid of ancestors) {
      const session = getSessionByPid(db, pid);
      if (session) {
        if (session.id !== attached) slog.info(`attached to session ${session.id} via ancestor PID ${pid}`);
        attached = session.id;
        return session.id;
      }
    }
    if (!unmapped) {
      unmapped = randomUUID();
      createSession(db, unmapped);
      slog.warn(`no session mapped to ancestor PIDs ${ancestors.join(',') || 'none'}; recording under new session ${unmapped}`);
    }
    return unmapped;
  };

  // ── Audit Bridge ────────────────────────────────────────
  // The MCP server runs its synchronous audits itself, through its own
  // auditor bridge with 1 subprocess slot.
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
          sessionId: resolveSession(),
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
    createPanopticonServer: (db: ReturnType<typeof openDatabase>, session: string | (() => string), options?: PanopticonServerOptions) => McpServer;
  };

  const server = createPanopticonServer(db, resolveSession, { bridge: auditBridge });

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

  slog.info(`MCP server "panopticon-harness" v${PACKAGE_VERSION} ready (pid ${process.pid})`);

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  slog.error(`fatal: ${message}`);
  process.exit(1);
});
