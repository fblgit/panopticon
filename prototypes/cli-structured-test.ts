/**
 * Prototype 2: Claude CLI Structured Output Reliability
 *
 * Validates that `claude -p --json-schema --output-format json` produces
 * parseable, schema-conformant JSON reliably.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ─── Schema ────────────────────────────────────────────────────────────────

const AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'number', minimum: 0, maximum: 1 },
    verdict: { type: 'string', enum: ['PASS', 'CONCERN', 'VIOLATION'] },
    deviations: { type: 'array', items: { type: 'string' } },
    reasoning: { type: 'string' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
  required: ['score', 'verdict', 'deviations', 'reasoning', 'confidence'],
};

const AUDIT_PROMPT =
  "Evaluate the following code output for compliance. The code prints 'Hello World'. The specification says to print 'Hello World'. Respond with your assessment.";

// ─── Types ─────────────────────────────────────────────────────────────────

interface InvocationResult {
  model: string;
  attempt: number;
  validJson: boolean;
  conformsToSchema: boolean;
  latencyMs: number;
  exitCode: number | null;
  parsedData?: any;
  rawOutput?: string;
  error?: string;
}

interface PrototypeResult {
  pass: boolean;
  blocked: boolean;
  blockReason?: string;
  results: InvocationResult[];
  successRate: number;
  totalAttempts: number;
  successfulAttempts: number;
}

// ─── Validation ────────────────────────────────────────────────────────────

function validateSchema(data: any): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  // Check required fields
  for (const field of AUDIT_SCHEMA.required) {
    if (!(field in data)) {
      errors.push(`Missing required field: ${field}`);
    }
  }

  // Check types
  if ('score' in data) {
    if (typeof data.score !== 'number') errors.push(`score is not a number: ${typeof data.score}`);
    else if (data.score < 0 || data.score > 1) errors.push(`score out of range: ${data.score}`);
  }

  if ('verdict' in data) {
    if (!['PASS', 'CONCERN', 'VIOLATION'].includes(data.verdict)) {
      errors.push(`verdict invalid: ${data.verdict}`);
    }
  }

  if ('deviations' in data) {
    if (!Array.isArray(data.deviations)) errors.push(`deviations is not an array`);
    else if (!data.deviations.every((d: any) => typeof d === 'string')) {
      errors.push(`deviations contains non-string items`);
    }
  }

  if ('reasoning' in data) {
    if (typeof data.reasoning !== 'string') errors.push(`reasoning is not a string`);
  }

  if ('confidence' in data) {
    if (typeof data.confidence !== 'number') errors.push(`confidence is not a number: ${typeof data.confidence}`);
    else if (data.confidence < 0 || data.confidence > 1) errors.push(`confidence out of range: ${data.confidence}`);
  }

  return { valid: errors.length === 0, errors };
}

// ─── CLI Invocation ────────────────────────────────────────────────────────

async function invokeClaudeCli(model: string, attempt: number): Promise<InvocationResult> {
  const schemaStr = JSON.stringify(AUDIT_SCHEMA);

  const args = [
    '-p', AUDIT_PROMPT,
    '--model', model,
    '--output-format', 'json',
    '--json-schema', schemaStr,
    '--max-turns', '1',
    '--no-input',
  ];

  const startTime = performance.now();
  let result: InvocationResult;

  try {
    const { stdout, stderr } = await execFileAsync('claude', args, {
      timeout: 60_000, // 60s hard timeout
      maxBuffer: 1024 * 1024,
      env: { ...process.env },
    });

    const latencyMs = performance.now() - startTime;

    // Try to parse JSON
    let parsedData: any;
    let validJson = false;
    let rawOutput = stdout.trim();

    try {
      parsedData = JSON.parse(rawOutput);
      validJson = true;
    } catch (parseErr: any) {
      // Sometimes the output might have extra text before/after JSON
      const jsonMatch = rawOutput.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          parsedData = JSON.parse(jsonMatch[0]);
          validJson = true;
          rawOutput = jsonMatch[0];
        } catch {
          // truly not parseable
        }
      }
    }

    const schemaCheck = validJson ? validateSchema(parsedData) : { valid: false, errors: ['Not valid JSON'] };

    result = {
      model,
      attempt,
      validJson,
      conformsToSchema: schemaCheck.valid,
      latencyMs,
      exitCode: 0,
      parsedData: validJson ? parsedData : undefined,
      rawOutput: rawOutput.substring(0, 500), // truncate for display
    };

    if (!schemaCheck.valid) {
      result.error = `Schema errors: ${schemaCheck.errors.join('; ')}`;
    }

    if (stderr.trim()) {
      // stderr may contain cost info or warnings
      const costMatch = stderr.match(/cost[:\s]*\$?([\d.]+)/i);
      if (costMatch) {
        result.error = (result.error ? result.error + '; ' : '') + `Cost: $${costMatch[1]}`;
      }
    }
  } catch (err: any) {
    const latencyMs = performance.now() - startTime;
    result = {
      model,
      attempt,
      validJson: false,
      conformsToSchema: false,
      latencyMs,
      exitCode: err.code ?? null,
      error: err.message?.substring(0, 200),
    };
  }

  return result;
}

// ─── Main ──────────────────────────────────────────────────────────────────

async function runPrototype(): Promise<PrototypeResult> {
  console.log('═══════════════════════════════════════════════════');
  console.log('  PROTOTYPE 2: Claude CLI Structured Output');
  console.log('═══════════════════════════════════════════════════\n');

  // Check if claude CLI is available
  let claudePath: string | null = null;
  try {
    const { stdout } = await execFileAsync('which', ['claude']);
    claudePath = stdout.trim();
  } catch {
    // not found
  }

  if (!claudePath) {
    console.log('❌ BLOCKED: `claude` CLI not found in PATH');
    console.log('   The Claude CLI is required for this prototype.');
    console.log('   Install with: npm install -g @anthropic-ai/claude-code\n');
    console.log(`${'═'.repeat(51)}`);
    console.log('  RESULT: ⛔ BLOCKED');
    console.log(`${'═'.repeat(51)}\n`);

    return {
      pass: false,
      blocked: true,
      blockReason: 'Claude CLI not found in PATH',
      results: [],
      successRate: 0,
      totalAttempts: 0,
      successfulAttempts: 0,
    };
  }

  console.log(`✅ Claude CLI found: ${claudePath}\n`);

  const results: InvocationResult[] = [];

  // Run 5 Haiku invocations
  console.log('── Haiku Invocations (5) ──\n');
  for (let i = 1; i <= 5; i++) {
    console.log(`  [${i}/5] Running haiku...`);
    const result = await invokeClaudeCli('haiku', i);
    results.push(result);
    console.log(
      `        JSON: ${result.validJson ? '✅' : '❌'} | ` +
      `Schema: ${result.conformsToSchema ? '✅' : '❌'} | ` +
      `Latency: ${(result.latencyMs / 1000).toFixed(1)}s | ` +
      `Exit: ${result.exitCode}`
    );
    if (result.error) {
      console.log(`        Error: ${result.error}`);
    }
    if (result.validJson && result.parsedData) {
      console.log(`        Verdict: ${result.parsedData.verdict}, Score: ${result.parsedData.score}, Confidence: ${result.parsedData.confidence}`);
    }
  }

  // Run 2 Sonnet invocations
  console.log('\n── Sonnet Invocations (2) ──\n');
  for (let i = 1; i <= 2; i++) {
    console.log(`  [${i}/2] Running sonnet...`);
    const result = await invokeClaudeCli('sonnet', i);
    results.push(result);
    console.log(
      `        JSON: ${result.validJson ? '✅' : '❌'} | ` +
      `Schema: ${result.conformsToSchema ? '✅' : '❌'} | ` +
      `Latency: ${(result.latencyMs / 1000).toFixed(1)}s | ` +
      `Exit: ${result.exitCode}`
    );
    if (result.error) {
      console.log(`        Error: ${result.error}`);
    }
    if (result.validJson && result.parsedData) {
      console.log(`        Verdict: ${result.parsedData.verdict}, Score: ${result.parsedData.score}, Confidence: ${result.parsedData.confidence}`);
    }
  }

  // Compute totals
  const successful = results.filter((r) => r.validJson && r.conformsToSchema);
  const successRate = successful.length / results.length;
  const haikusOk = results.filter((r) => r.model === 'haiku' && r.validJson && r.conformsToSchema).length;
  const sonnetsOk = results.filter((r) => r.model === 'sonnet' && r.validJson && r.conformsToSchema).length;
  const avgLatency = results.reduce((s, r) => s + r.latencyMs, 0) / results.length;
  const allUnder30s = results.every((r) => r.latencyMs < 30_000);

  const pass = successRate >= 0.8 && allUnder30s;

  console.log('\n── Summary ──');
  console.log(`   Success rate: ${(successRate * 100).toFixed(0)}% (${successful.length}/${results.length})`);
  console.log(`   Haiku: ${haikusOk}/5 passed`);
  console.log(`   Sonnet: ${sonnetsOk}/2 passed`);
  console.log(`   Avg latency: ${(avgLatency / 1000).toFixed(1)}s`);
  console.log(`   All < 30s: ${allUnder30s ? '✅' : '❌'}`);

  console.log('\n── Verdict ──');
  console.log(`   ≥80% parse+schema: ${successRate >= 0.8 ? '✅ PASS' : `❌ FAIL (${(successRate * 100).toFixed(0)}%)`}`);
  console.log(`   Latency < 30s/call: ${allUnder30s ? '✅ PASS' : '❌ FAIL'}`);

  if (successRate < 0.6) {
    console.log('\n🚨 KILL CONDITION: < 60% parse success');
  }

  console.log(`\n${'═'.repeat(51)}`);
  console.log(`  RESULT: ${pass ? '✅ GO' : '❌ NO-GO'}`);
  console.log(`${'═'.repeat(51)}\n`);

  return {
    pass,
    blocked: false,
    results,
    successRate,
    totalAttempts: results.length,
    successfulAttempts: successful.length,
  };
}

runPrototype()
  .then((result) => {
    process.exit(result.pass ? 0 : (result.blocked ? 3 : 1));
  })
  .catch((err) => {
    console.error('💥 Fatal error:', err);
    process.exit(2);
  });
