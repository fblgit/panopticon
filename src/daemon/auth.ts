/**
 * Authentication utilities for the Panopticon HTTP daemon.
 *
 * Provides token generation, timing-safe validation, and persistent
 * token loading from the config file. Tokens are 32-byte random hex
 * strings stored in `~/.panopticon-harness/config.json`.
 *
 * @module daemon/auth
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { log } from '../logger.js';

const slog = log.child('auth');

/**
 * Generate a cryptographically secure auth token.
 *
 * @returns 64-character hex string (32 random bytes)
 */
export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Validate a provided token against the expected token using
 * timing-safe comparison to prevent timing attacks.
 *
 * @param provided - The token from the incoming request
 * @param expected - The known-good token
 * @returns `true` if the tokens match
 */
export function validateToken(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, 'utf-8');
  const expectedBuf = Buffer.from(expected, 'utf-8');

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(providedBuf, expectedBuf);
}

/** Shape of the config file relevant to auth. */
interface ConfigWithToken {
  authToken?: string | null;
  [key: string]: unknown;
}

/**
 * Load the auth token from a config file. If the file does not exist
 * or does not contain an `authToken` field, a new token is generated,
 * written to the file, and returned.
 *
 * @param configPath - Absolute path to the config JSON file
 * @returns The auth token string
 */
export function loadToken(configPath: string): string {
  let config: ConfigWithToken = {};

  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, 'utf-8');
      config = JSON.parse(raw) as ConfigWithToken;
    } catch {
      // Corrupted or empty file — will regenerate
    }
  }

  if (typeof config.authToken === 'string' && config.authToken.length > 0) {
    slog.debug('loaded existing token');
    return config.authToken;
  }

  // Generate and persist a new token
  const token = generateToken();
  config.authToken = token;

  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

  slog.info('generated new auth token');
  return token;
}
