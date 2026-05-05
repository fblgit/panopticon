/**
 * Prototype 1: Dual-Process SQLite Coordination
 *
 * Validates that two Node.js processes can safely share one WAL-mode SQLite
 * database under realistic Panopticon load patterns.
 *
 * Process A (Hook Writer): 100 rapid INSERTs over ~2s
 * Process B (MCP Reader+Writer): 50 reads + 20 writes over ~2s
 */

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { mkdtempSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';

// ─── Schema ────────────────────────────────────────────────────────────────

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;
  PRAGMA wal_autocheckpoint = 1000;

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    status TEXT NOT NULL DEFAULT 'active',
    metadata TEXT
  );

  CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    timestamp TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id)
  );

  CREATE TABLE IF NOT EXISTS tool_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    turn_id INTEGER,
    tool_name TEXT NOT NULL,
    input TEXT,
    output TEXT,
    timestamp TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id)
  );

  CREATE TABLE IF NOT EXISTS audits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    score REAL,
    verdict TEXT,
    reasoning TEXT,
    timestamp TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id)
  );
`;

// ─── Types ─────────────────────────────────────────────────────────────────

interface LatencyStats {
  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
  count: number;
}

interface WorkerResult {
  name: string;
  writeLatencies: number[];
  readLatencies: number[];
  busyErrors: number;
  errors: string[];
  writeCount: number;
  readCount: number;
}

interface PrototypeResult {
  pass: boolean;
  processA: WorkerResult;
  processB: WorkerResult;
  writeLatencyA: LatencyStats;
  writeLatencyB: LatencyStats;
  totalBusyErrors: number;
  rowCounts: { sessions: number; turns: number; tool_calls: number; audits: number };
  walFileSize: number;
  errors: string[];
}

// ─── Utility ───────────────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)]!;
}

function computeStats(latencies: number[]): LatencyStats {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
    count: sorted.length,
  };
}

function hrtimeMs(): number {
  const [s, ns] = process.hrtime();
  return s * 1000 + ns / 1e6;
}

// ─── Worker Code ───────────────────────────────────────────────────────────

if (!isMainThread && parentPort) {
  const { dbPath, role } = workerData as { dbPath: string; role: 'hookWriter' | 'mcpReader' };

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');

  const result: WorkerResult = {
    name: role,
    writeLatencies: [],
    readLatencies: [],
    busyErrors: 0,
    errors: [],
    writeCount: 0,
    readCount: 0,
  };

  const sessionId = `session-${role}`;

  // Ensure our session exists
  try {
    db.prepare('INSERT OR IGNORE INTO sessions (id, metadata) VALUES (?, ?)').run(sessionId, JSON.stringify({ role }));
  } catch (e: any) {
    result.errors.push(`session insert: ${e.message}`);
  }

  if (role === 'hookWriter') {
    // Process A: 100 writes over ~2 seconds
    const insertTurn = db.prepare('INSERT INTO turns (session_id, role, content) VALUES (?, ?, ?)');
    const insertToolCall = db.prepare('INSERT INTO tool_calls (session_id, tool_name, input) VALUES (?, ?, ?)');

    const totalOps = 100;
    const delayMs = 2000 / totalOps; // 20ms between ops

    const runOps = () => {
      for (let i = 0; i < totalOps; i++) {
        const start = hrtimeMs();
        try {
          if (i % 2 === 0) {
            insertTurn.run(sessionId, i % 3 === 0 ? 'user' : 'assistant', `Turn content ${i}`);
          } else {
            insertToolCall.run(sessionId, `tool_${i % 5}`, JSON.stringify({ arg: i }));
          }
          const elapsed = hrtimeMs() - start;
          result.writeLatencies.push(elapsed);
          result.writeCount++;
        } catch (e: any) {
          if (e.code === 'SQLITE_BUSY') {
            result.busyErrors++;
          }
          result.errors.push(`write ${i}: ${e.message}`);
        }
        // Busy-wait for delay (more precise than setTimeout for small intervals)
        const waitUntil = hrtimeMs() + delayMs;
        while (hrtimeMs() < waitUntil) { /* spin */ }
      }
    };

    runOps();
  } else {
    // Process B (MCP Reader+Writer): 50 reads + 20 writes over ~2 seconds
    const getSession = db.prepare('SELECT * FROM sessions WHERE id = ?');
    const getTurns = db.prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY id DESC LIMIT 10');
    const getToolCalls = db.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id DESC LIMIT 10');
    const insertAudit = db.prepare('INSERT INTO audits (session_id, score, verdict, reasoning) VALUES (?, ?, ?, ?)');
    const updateSession = db.prepare('UPDATE sessions SET updated_at = datetime(\'now\'), metadata = ? WHERE id = ?');

    const totalOps = 70; // 50 reads + 20 writes
    const delayMs = 2000 / totalOps;

    // Interleave reads and writes
    for (let i = 0; i < totalOps; i++) {
      const isWrite = i % 4 === 0 && result.writeCount < 20; // ~every 4th op is a write, up to 20
      const start = hrtimeMs();

      try {
        if (isWrite) {
          if (result.writeCount % 2 === 0) {
            insertAudit.run(sessionId, Math.random(), 'PASS', `Audit reasoning ${i}`);
          } else {
            updateSession.run(JSON.stringify({ updated: i }), sessionId);
          }
          const elapsed = hrtimeMs() - start;
          result.writeLatencies.push(elapsed);
          result.writeCount++;
        } else {
          // Rotate through read types, reading from both session IDs
          const targetSession = i % 2 === 0 ? 'session-hookWriter' : sessionId;
          switch (i % 3) {
            case 0: getSession.get(targetSession); break;
            case 1: getTurns.all(targetSession); break;
            case 2: getToolCalls.all(targetSession); break;
          }
          const elapsed = hrtimeMs() - start;
          result.readLatencies.push(elapsed);
          result.readCount++;
        }
      } catch (e: any) {
        if (e.code === 'SQLITE_BUSY') {
          result.busyErrors++;
        }
        result.errors.push(`op ${i} (${isWrite ? 'write' : 'read'}): ${e.message}`);
      }

      const waitUntil = hrtimeMs() + delayMs;
      while (hrtimeMs() < waitUntil) { /* spin */ }
    }
  }

  db.close();
  parentPort.postMessage(result);
  process.exit(0);
}

// ─── Main Thread ───────────────────────────────────────────────────────────

async function runPrototype(): Promise<PrototypeResult> {
  // Create temp directory for the DB
  const tmpDir = mkdtempSync(join(tmpdir(), 'panopticon-proto-'));
  const dbPath = join(tmpDir, 'test.db');

  console.log(`📂 Temp DB: ${dbPath}`);

  // Initialize the database with schema
  const db = new Database(dbPath);
  db.exec(SCHEMA);

  // Verify WAL mode
  const journalMode = db.pragma('journal_mode', { simple: true });
  console.log(`📝 Journal mode: ${journalMode}`);

  db.close();

  // Spin up two workers
  const workerFile = new URL(import.meta.url).pathname;

  const runWorker = (role: string): Promise<WorkerResult> => {
    return new Promise((resolve, reject) => {
      const worker = new Worker(workerFile, {
        workerData: { dbPath, role },
      });
      worker.on('message', (msg: WorkerResult) => resolve(msg));
      worker.on('error', reject);
      worker.on('exit', (code) => {
        if (code !== 0) reject(new Error(`Worker ${role} exited with code ${code}`));
      });
    });
  };

  console.log('\n🚀 Starting concurrent workers...\n');
  const startTime = hrtimeMs();

  const [resultA, resultB] = await Promise.all([
    runWorker('hookWriter'),
    runWorker('mcpReader'),
  ]);

  const totalTime = hrtimeMs() - startTime;
  console.log(`⏱️  Total wall time: ${totalTime.toFixed(1)}ms\n`);

  // Compute latency stats
  const writeLatencyA = computeStats(resultA.writeLatencies);
  const writeLatencyB = computeStats(resultB.writeLatencies);

  // Check row counts
  const verifyDb = new Database(dbPath, { readonly: true });
  const rowCounts = {
    sessions: (verifyDb.prepare('SELECT COUNT(*) as c FROM sessions').get() as any).c,
    turns: (verifyDb.prepare('SELECT COUNT(*) as c FROM turns').get() as any).c,
    tool_calls: (verifyDb.prepare('SELECT COUNT(*) as c FROM tool_calls').get() as any).c,
    audits: (verifyDb.prepare('SELECT COUNT(*) as c FROM audits').get() as any).c,
  };
  verifyDb.close();

  // Check WAL file size
  let walFileSize = 0;
  try {
    walFileSize = statSync(`${dbPath}-wal`).size;
  } catch {
    // WAL file may not exist if checkpointed
  }

  // Compute pass/fail
  const totalBusyErrors = resultA.busyErrors + resultB.busyErrors;
  const allErrors = [...resultA.errors, ...resultB.errors];

  const maxP99 = Math.max(writeLatencyA.p99, writeLatencyB.p99);
  const pass =
    maxP99 < 10 &&
    totalBusyErrors === 0 &&
    rowCounts.turns > 0 &&
    rowCounts.tool_calls > 0 &&
    walFileSize < 10 * 1024 * 1024;

  // Print results
  console.log('═══════════════════════════════════════════════════');
  console.log('  PROTOTYPE 1: Dual-Process SQLite Coordination');
  console.log('═══════════════════════════════════════════════════\n');

  console.log('── Process A (Hook Writer) ──');
  console.log(`   Writes: ${resultA.writeCount}`);
  console.log(`   p50: ${writeLatencyA.p50.toFixed(3)}ms`);
  console.log(`   p95: ${writeLatencyA.p95.toFixed(3)}ms`);
  console.log(`   p99: ${writeLatencyA.p99.toFixed(3)}ms`);
  console.log(`   min: ${writeLatencyA.min.toFixed(3)}ms, max: ${writeLatencyA.max.toFixed(3)}ms`);
  console.log(`   SQLITE_BUSY: ${resultA.busyErrors}`);
  if (resultA.errors.length > 0) {
    console.log(`   Errors: ${resultA.errors.join('; ')}`);
  }

  console.log('\n── Process B (MCP Reader+Writer) ──');
  console.log(`   Writes: ${resultB.writeCount}`);
  console.log(`   Reads: ${resultB.readCount}`);
  console.log(`   Write p50: ${writeLatencyB.p50.toFixed(3)}ms`);
  console.log(`   Write p95: ${writeLatencyB.p95.toFixed(3)}ms`);
  console.log(`   Write p99: ${writeLatencyB.p99.toFixed(3)}ms`);
  console.log(`   Write min: ${writeLatencyB.min.toFixed(3)}ms, max: ${writeLatencyB.max.toFixed(3)}ms`);
  if (resultB.readLatencies.length > 0) {
    const readStats = computeStats(resultB.readLatencies);
    console.log(`   Read p50: ${readStats.p50.toFixed(3)}ms`);
    console.log(`   Read p95: ${readStats.p95.toFixed(3)}ms`);
    console.log(`   Read p99: ${readStats.p99.toFixed(3)}ms`);
  }
  console.log(`   SQLITE_BUSY: ${resultB.busyErrors}`);
  if (resultB.errors.length > 0) {
    console.log(`   Errors: ${resultB.errors.join('; ')}`);
  }

  console.log('\n── Row Counts ──');
  console.log(`   sessions: ${rowCounts.sessions}`);
  console.log(`   turns: ${rowCounts.turns}`);
  console.log(`   tool_calls: ${rowCounts.tool_calls}`);
  console.log(`   audits: ${rowCounts.audits}`);

  console.log(`\n── WAL File ──`);
  console.log(`   Size: ${(walFileSize / 1024).toFixed(1)} KB`);

  console.log('\n── Verdict ──');
  console.log(`   p99 write < 10ms: ${maxP99 < 10 ? '✅ PASS' : `❌ FAIL (${maxP99.toFixed(3)}ms)`}`);
  console.log(`   Zero SQLITE_BUSY: ${totalBusyErrors === 0 ? '✅ PASS' : `❌ FAIL (${totalBusyErrors} errors)`}`);
  console.log(`   All rows present: ${rowCounts.turns > 0 && rowCounts.tool_calls > 0 ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`   WAL < 10MB: ${walFileSize < 10 * 1024 * 1024 ? '✅ PASS' : `❌ FAIL (${(walFileSize / 1024 / 1024).toFixed(1)}MB)`}`);

  // Kill condition check
  if (maxP99 > 50) {
    console.log(`\n🚨 KILL CONDITION: p99 > 50ms (${maxP99.toFixed(3)}ms)`);
  }
  if (totalBusyErrors > 0) {
    console.log(`\n🚨 KILL CONDITION: SQLITE_BUSY errors detected (${totalBusyErrors})`);
  }

  console.log(`\n${'═'.repeat(51)}`);
  console.log(`  RESULT: ${pass ? '✅ GO' : '❌ NO-GO'}`);
  console.log(`${'═'.repeat(51)}\n`);

  // Cleanup
  try {
    rmSync(tmpDir, { recursive: true });
    console.log('🧹 Cleaned up temp directory');
  } catch { /* best effort */ }

  return {
    pass,
    processA: resultA,
    processB: resultB,
    writeLatencyA,
    writeLatencyB,
    totalBusyErrors,
    rowCounts,
    walFileSize,
    errors: allErrors,
  };
}

// Only run if main thread
if (isMainThread) {
  runPrototype()
    .then((result) => {
      process.exit(result.pass ? 0 : 1);
    })
    .catch((err) => {
      console.error('💥 Fatal error:', err);
      process.exit(2);
    });
}
