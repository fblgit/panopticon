/**
 * Database connection manager for Panopticon.
 *
 * Uses better-sqlite3 (synchronous API) with WAL mode for optimal
 * concurrent read/write performance. Single connection per process —
 * no pooling needed for the expected write volume.
 *
 * @module connection
 */

import Database from 'better-sqlite3';
import { log } from '../logger.js';
import { DB_PRAGMAS } from '../config.js';

const slog = log.child('db');

/** Re-export the Database type for consumers. */
export type { Database };

/**
 * Opens a SQLite database connection and applies WAL pragmas.
 *
 * Applies the following pragmas for performance and safety:
 * - `journal_mode = WAL` — concurrent reads don't block writes
 * - `synchronous = NORMAL` — safe against process crash in WAL mode
 * - `foreign_keys = ON` — enforce referential integrity
 * - `busy_timeout = 5000` — wait up to 5s if another process holds a lock
 * - `cache_size = -8000` — 8MB page cache
 * - `mmap_size = 67108864` — 64MB memory-mapped I/O
 *
 * Works with `:memory:` for tests (WAL is silently ignored for in-memory DBs).
 *
 * @param dbPath - Path to the SQLite database file, or `:memory:` for in-memory
 * @returns Configured database connection
 */
export function openDatabase(dbPath: string): Database.Database {
  slog.debug(`opening ${dbPath}`);
  const db = new Database(dbPath);

  // Apply performance and safety pragmas from canonical config
  for (const [key, value] of Object.entries(DB_PRAGMAS)) {
    db.pragma(`${key} = ${value}`);
  }

  slog.info(`opened ${dbPath}`);
  return db;
}

/**
 * Cleanly shuts down a database connection.
 *
 * Ensures all pending WAL transactions are flushed before closing.
 *
 * @param db - The database connection to close
 */
export function closeDatabase(db: Database.Database): void {
  slog.debug('closing database');
  db.close();
}
