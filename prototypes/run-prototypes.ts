/**
 * Run all Panopticon Phase 0 prototypes sequentially.
 * Prints a summary at the end.
 */

import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface ProtoResult {
  name: string;
  exitCode: number;
  status: 'GO' | 'NO-GO' | 'BLOCKED' | 'ERROR';
  durationMs: number;
}

function runProto(name: string, file: string): ProtoResult {
  const fullPath = resolve(__dirname, file);
  const start = performance.now();
  let exitCode: number;

  try {
    execFileSync('npx', ['tsx', fullPath], {
      stdio: 'inherit',
      cwd: resolve(__dirname, '..'),
      timeout: 120_000,
    });
    exitCode = 0;
  } catch (err: any) {
    exitCode = err.status ?? 2;
  }

  const durationMs = performance.now() - start;
  let status: ProtoResult['status'];

  switch (exitCode) {
    case 0: status = 'GO'; break;
    case 3: status = 'BLOCKED'; break;
    case 1: status = 'NO-GO'; break;
    default: status = 'ERROR'; break;
  }

  return { name, exitCode, status, durationMs };
}

console.log('╔═══════════════════════════════════════════════════╗');
console.log('║    PANOPTICON PHASE 0 — PROTOTYPE VALIDATION     ║');
console.log('╚═══════════════════════════════════════════════════╝\n');

const results: ProtoResult[] = [];

console.log('━'.repeat(51));
console.log('Running Prototype 1: Dual-Process SQLite...');
console.log('━'.repeat(51) + '\n');
results.push(runProto('Dual-Process SQLite', 'dual-sqlite-test.ts'));

console.log('\n' + '━'.repeat(51));
console.log('Running Prototype 2: CLI Structured Output...');
console.log('━'.repeat(51) + '\n');
results.push(runProto('CLI Structured Output', 'cli-structured-test.ts'));

// Summary
console.log('\n╔═══════════════════════════════════════════════════╗');
console.log('║              PHASE 0 SUMMARY                     ║');
console.log('╠═══════════════════════════════════════════════════╣');
for (const r of results) {
  const icon = r.status === 'GO' ? '✅' : r.status === 'BLOCKED' ? '⛔' : '❌';
  const dur = (r.durationMs / 1000).toFixed(1);
  console.log(`║ ${icon} ${r.name.padEnd(30)} ${r.status.padEnd(8)} (${dur}s) ║`);
}
console.log('╚═══════════════════════════════════════════════════╝');

const allGo = results.every((r) => r.status === 'GO');
const anyFail = results.some((r) => r.status === 'NO-GO' || r.status === 'ERROR');
console.log(`\nOverall: ${allGo ? '✅ ALL GO — proceed to Phase 1' : anyFail ? '❌ GATE FAILED' : '⚠️  PARTIAL — review blocked items'}\n`);

process.exit(allGo ? 0 : 1);
