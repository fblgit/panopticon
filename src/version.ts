/**
 * Package version, read from the nearest `package.json` named
 * `@juanako/panopticon` (works from `src/` in tests and `dist/src/` when
 * installed), so `/health`, `/status` and the MCP server never report a
 * stale hardcoded version.
 *
 * @module version
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function findVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, 'utf-8')) as { name?: string; version?: string };
        if (parsed.name === '@juanako/panopticon' && parsed.version) return parsed.version;
      } catch {
        // keep walking up
      }
    }
    dir = dirname(dir);
  }
  return 'unknown';
}

/** The running package's version, e.g. `0.3.0`. */
export const PACKAGE_VERSION: string = findVersion();
