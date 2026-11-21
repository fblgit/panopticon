// Regenerate plugin/hooks/hooks.json from the CLI's hook generator, so the
// plugin and `panopticon setup-project` never drift. Run after `npm run build`.
import { readFileSync, writeFileSync } from 'node:fs';
import { generateHookConfig } from '../dist/src/cli.js';

const { version } = JSON.parse(readFileSync('package.json', 'utf-8'));
const cli = `npx -y --allow-scripts=better-sqlite3 --package @juanako/panopticon@${version} -- panopticon`;

const out = {
  description:
    'Forward Claude Code lifecycle events to Panopticon on http://127.0.0.1:8419 (the local daemon, or the local relay in remote mode). ' +
    'SessionStart is a command hook: Claude Code does not run HTTP hooks for SessionStart.',
  hooks: generateHookConfig(8419, undefined, cli),
};
writeFileSync('plugin/hooks/hooks.json', JSON.stringify(out, null, 2) + '\n');

// Keep the plugin's MCP server pinned to the same package version.
const manifestPath = 'plugin/.claude-plugin/plugin.json';
const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
const args = manifest.mcpServers['panopticon-harness'].args;
args[args.indexOf('--package') + 1] = `@juanako/panopticon@${version}`;
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

console.log(`plugin hooks + manifest pinned to @juanako/panopticon@${version}`);
