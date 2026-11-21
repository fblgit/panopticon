/**
 * Deterministic instance identity computation.
 *
 * An instance ID is a pure function of two inputs:
 *   1. **Provider** — the client identity (e.g. `claude-code`, `cursor`)
 *   2. **Home directory** — canonical, symlink-resolved path of the user's home
 *
 * Format: `${normalizedProvider}-${md5(resolvedHome)}`
 *
 * One instance (one database) per user and provider, whatever the project
 * folder: the single daemon and every project's MCP server open the same
 * record, and data is scoped by session ID (sessions carry their project
 * folder as `project_dir`). No stored ID needed.
 *
 * @module instance-id
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * Normalize a provider string to a stable, filesystem-safe form.
 *
 * Transformations applied:
 * 1. Lowercase
 * 2. Replace whitespace with hyphens
 * 3. Strip all characters except `a-z`, `0-9`, and `-`
 * 4. Collapse consecutive hyphens
 * 5. Trim leading/trailing hyphens
 *
 * @param provider - Raw provider string (e.g. `"Claude Code"`, `"my--editor!"`)
 * @returns Normalized provider (e.g. `"claude-code"`, `"my-editor"`)
 */
function normalizeProvider(provider: string): string {
  const normalized = provider
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
  return normalized || 'default';
}

/**
 * Compute the deterministic instance ID for this user.
 *
 * Provider fallback chain:
 *   1. Explicit `provider` argument
 *   2. `PANOPTICON_PROVIDER` environment variable
 *   3. `"default"`
 *
 * The home directory is resolved to its canonical, symlink-free form via
 * `realpathSync(homedir())` before hashing. The working directory is not
 * an input: a session in any project folder lands in the same instance.
 *
 * MD5 is used for content hashing only (not cryptographic security).
 * Collision risk is negligible for the expected instance count (< 10,000).
 *
 * @param provider - Optional client identity string. Falls back to env / `"default"`.
 * @returns Instance ID in the form `${normalizedProvider}-${md5hex}`
 *
 * @example
 * ```ts
 * // For /home/user, from any project folder:
 * computeInstanceId('claude-code')
 * // → "claude-code-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"
 * ```
 */
export function computeInstanceId(provider?: string): string {
  const rawProvider = provider ?? process.env['PANOPTICON_PROVIDER'] ?? 'default';
  const normalized = normalizeProvider(rawProvider);

  const canonicalPath = realpathSync(homedir());
  const hash = createHash('md5').update(canonicalPath).digest('hex');

  return `${normalized}-${hash}`;
}

/**
 * Abbreviation map for common provider names → short display codes.
 *
 * Unknown providers use first 3 characters of the normalized name.
 */
const PROVIDER_ABBREVIATIONS: Record<string, string> = {
  'claude-code': 'cc',
  'cursor': 'cur',
  'default': 'def',
};

/**
 * Compute a human-readable display ID from a full instance ID.
 *
 * Format: `inst_${providerAbbrev}_${first8hex}`
 *
 * The provider is extracted from the instance ID (everything before the
 * last 32-character hex hash), then abbreviated using known mappings.
 * Unknown providers use their first 3 characters.
 *
 * @param instanceId - Full instance ID from `computeInstanceId()`
 * @returns Display-friendly ID (e.g. `"inst_cc_a1b2c3d4"`)
 *
 * @example
 * ```ts
 * computeDisplayId('claude-code-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')
 * // → "inst_cc_a1b2c3d4"
 * ```
 */
export function computeDisplayId(instanceId: string): string {
  // Instance ID format: `${provider}-${32-char-hex}`
  // The hash is always 32 hex chars. Split at the last `-` followed by 32 hex.
  const hashMatch = instanceId.match(/-([a-f0-9]{32})$/);

  if (!hashMatch) {
    // Fallback for malformed IDs
    return `inst_unknown_${instanceId.slice(0, 8)}`;
  }

  const hash = hashMatch[1]!;
  const provider = instanceId.slice(0, instanceId.length - 33); // strip `-${hash}`

  const abbrev = PROVIDER_ABBREVIATIONS[provider] ?? provider.slice(0, 3);

  return `inst_${abbrev}_${hash.slice(0, 8)}`;
}
