#!/usr/bin/env node
// Query the Panopticon instance DB inside the e2e container.
//
//   node /opt/e2e/q.mjs "<SQL>" [param...]
//
// Opens the DB of the running daemon's instance (from /status) read-only and
// prints the rows as JSON lines. better-sqlite3 is loaded from the npx cache
// the plugin installed, so the container needs nothing extra.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const root = '/root/.panopticon-harness';
const cfg = JSON.parse(readFileSync(join(root, 'config.json'), 'utf-8'));

const status = await fetch('http://127.0.0.1:8419/status', {
  headers: { Authorization: `Bearer ${cfg.authToken}` },
}).then((r) => r.json());

const npx = '/root/.npm/_npx';
const dir = readdirSync(npx).map((d) => join(npx, d, 'node_modules'))
  .find((d) => existsSync(join(d, 'better-sqlite3')));
if (!dir) throw new Error('better-sqlite3 not found in the npx cache');
const Database = createRequire(join(dir, 'x.js'))('better-sqlite3');

const dbPath = join(cfg.dbRoot ?? join(root, 'instances'), status.instanceId, 'harness.db');
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const [sql, ...params] = process.argv.slice(2);
for (const row of db.prepare(sql).all(...params)) console.log(JSON.stringify(row));
