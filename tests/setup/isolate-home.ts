/**
 * Vitest setup: sandbox the harness root for every test file.
 *
 * `HARNESS_ROOT` (and therefore the daemon lockfile, `config.json`, and the
 * instance DB directories) is derived from `os.homedir()` when
 * `src/config.ts` is first imported. Setup files run before test files import
 * any source module, so pointing `HOME` at a fresh temp directory here keeps
 * tests from reading the developer's real config or overwriting/deleting the
 * live daemon's `~/.panopticon-harness/panopticon.lock`.
 */

import { afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sandboxHome = mkdtempSync(join(tmpdir(), 'panopticon-test-home-'));

process.env['HOME'] = sandboxHome;
process.env['USERPROFILE'] = sandboxHome;

// Feature tests exercise every capability; tests of the defaults unset this.
process.env['PANOPTICON_CAPABILITIES'] = 'notices,tools,audits,enforcement';

// `panopticon start` normally creates this; lifecycle tests write into it.
mkdirSync(join(sandboxHome, '.panopticon-harness'), { recursive: true });

afterAll(() => {
  rmSync(sandboxHome, { recursive: true, force: true });
});
