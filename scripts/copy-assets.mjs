// Copy non-TypeScript runtime assets into dist/ after `tsc`.
// The audit agent prompts (src/audit/agents/*.md) are read at runtime by
// the audit bridge and by `panopticon setup-project`.
import { cpSync } from 'node:fs';

cpSync('src/audit/agents', 'dist/src/audit/agents', { recursive: true });
