/**
 * Process ancestry: how the MCP server finds the Claude Code session it
 * serves.
 *
 * Claude Code starts the SessionStart hook and the MCP server as descendants
 * of the same `claude` process (through `npx`/a shell). The hook sends its
 * ancestor PIDs with the event; the daemon maps each of them to the session.
 * The MCP server then takes the session of its *nearest* mapped ancestor,
 * which is that `claude` process: shells further up are mapped too, but
 * always farther away.
 *
 * One `ps` table read (macOS and Linux), `/proc` as the Linux fallback.
 *
 * @module process-ancestry
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { log } from './logger.js';

const slog = log.child('ancestry');

/** Most ancestors followed (guards against cycles in a bad table). */
const MAX_DEPTH = 32;

function parentTable(): Map<number, number> | null {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf-8', timeout: 2000 });
    const table = new Map<number, number>();
    for (const line of out.split('\n')) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (Number.isInteger(pid) && Number.isInteger(ppid)) table.set(pid!, ppid!);
    }
    return table.size > 0 ? table : null;
  } catch {
    return null;
  }
}

function procParent(pid: number): number | null {
  try {
    // /proc/<pid>/stat: "pid (comm) state ppid ..."; comm may contain spaces.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

/**
 * Ancestor PIDs of `pid`, nearest first, starting with its parent and
 * stopping before PID 1 (init/launchd is everyone's ancestor).
 *
 * @param pid - Process to start from (default: this process)
 * @returns Ancestor PIDs, nearest first; empty when none can be read
 */
export function ancestorPids(pid: number = process.pid): number[] {
  const table = parentTable();
  const parentOf = (p: number): number | null => (table ? table.get(p) ?? null : procParent(p));
  const chain: number[] = [];
  let current = pid === process.pid ? process.ppid : parentOf(pid);
  while (current !== null && current > 1 && chain.length < MAX_DEPTH && !chain.includes(current)) {
    chain.push(current);
    current = parentOf(current);
  }
  if (chain.length === 0) slog.warn(`no ancestors readable for pid ${pid}`);
  return chain;
}
