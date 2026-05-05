/**
 * Resolve the PID of a TCP client from /proc on Linux.
 *
 * When the HTTP daemon receives a hook request, we know the client's
 * ephemeral port (from `req.socket.remotePort`). This module maps that
 * port to socket inode (via /proc/net/tcp) to PID (via /proc/PID/fd/).
 *
 * Only used on SessionStart (once per session) - not on the hot path.
 * Falls back to `null` gracefully on non-Linux or permission errors.
 *
 * @module daemon/pid-resolver
 */

import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '../logger.js';

const slog = log.child('pid');

/**
 * Resolve the PID of a TCP peer given the connection's ports.
 *
 * Looks up the client-side socket entry in /proc/net/tcp (or tcp6)
 * where the local port matches the client's ephemeral port, then
 * scans /proc/PID/fd/ to find which process owns that socket inode.
 *
 * @param clientPort - The client's ephemeral port (req.socket.remotePort from the daemon)
 * @param serverPort - The daemon's listening port (for disambiguation)
 * @returns The client's PID, or null if resolution fails
 */
export function resolvePeerPid(clientPort: number, serverPort: number): number | null {
  try {
    const inode = findSocketInode(clientPort, serverPort);
    if (!inode) {
      slog.debug(`no inode for clientPort=${clientPort} serverPort=${serverPort}`);
      return null;
    }
    const pid = findPidByInode(inode);
    slog.debug(`resolved clientPort=${clientPort} → inode=${inode} → pid=${pid ?? 'null'}`);
    return pid;
  } catch (err) {
    slog.warn(`resolve failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Find the socket inode for a TCP connection by matching ports in /proc/net/tcp.
 *
 * /proc/net/tcp format (whitespace-separated):
 *   sl  local_address  rem_address  st  tx_queue:rx_queue  ...  inode  ...
 *
 * Addresses are hex-encoded: AABBCCDD:PORT where PORT is hex.
 * We match the entry where LOCAL port = clientPort (the client's ephemeral port)
 * and REMOTE port = serverPort (the daemon's listening port).
 *
 * This finds the CLIENT's socket entry (not the server's accept socket).
 */
function findSocketInode(clientPort: number, serverPort: number): number | null {
  const clientPortHex = clientPort.toString(16).toUpperCase().padStart(4, '0');
  const serverPortHex = serverPort.toString(16).toUpperCase().padStart(4, '0');

  for (const procFile of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      const content = readFileSync(procFile, 'utf-8');
      const lines = content.split('\n');

      // Skip header line
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i]!.trim();
        if (line.length === 0) continue;

        const parts = line.split(/\s+/);
        if (parts.length < 10) continue;

        // parts[1] = local_address (hex), parts[2] = rem_address (hex)
        const localAddr = parts[1]!;
        const remAddr = parts[2]!;

        const localPort = localAddr.split(':')[1]?.toUpperCase();
        const remPort = remAddr.split(':')[1]?.toUpperCase();

        // Match: client's local port = ephemeral port, remote port = daemon port
        if (localPort === clientPortHex && remPort === serverPortHex) {
          const inode = parseInt(parts[9]!, 10);
          if (inode > 0) return inode;
        }
      }
    } catch {
      // /proc/net/tcp might not exist (non-Linux) — try next
      continue;
    }
  }

  return null;
}

/**
 * Find which PID owns a socket inode by scanning /proc/PID/fd/.
 *
 * Each file descriptor in /proc/{pid}/fd/ is a symlink. Socket fds
 * point to `socket:[{inode}]`. We scan numeric PID directories
 * looking for a match.
 *
 * Optimized: skips non-numeric dirs, catches permission errors per-PID,
 * short-circuits on first match.
 */
function findPidByInode(targetInode: number): number | null {
  const socketLink = `socket:[${targetInode}]`;

  let procEntries: string[];
  try {
    procEntries = readdirSync('/proc');
  } catch {
    return null;
  }

  for (const entry of procEntries) {
    // Only numeric directories (PIDs)
    if (!/^\d+$/.test(entry)) continue;

    const fdDir = join('/proc', entry, 'fd');
    let fds: string[];
    try {
      fds = readdirSync(fdDir);
    } catch {
      // Permission denied or process exited — skip
      continue;
    }

    for (const fd of fds) {
      try {
        const link = readlinkSync(join(fdDir, fd));
        if (link === socketLink) {
          return parseInt(entry, 10);
        }
      } catch {
        // fd might have been closed between readdir and readlink
        continue;
      }
    }
  }

  return null;
}
