import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  diffSchemas,
  formatMarkdownSummary,
  inferSchema,
  normalizeBaselineSchema,
} from './schema.js';

const CONTRACTWATCH_INGEST_URL = 'https://contractwatch.iafri.com/api/ci/runs';

function timestamp() {
  return new Date().toISOString().slice(11, 19);
}

function log(message) {
  process.stdout.write(`[${timestamp()}] [contractwatch] ${message}\n`);
}

function warn(message) {
  process.stderr.write(`[${timestamp()}] [contractwatch] WARN: ${message}\n`);
}

/**
 * Read a GitHub Action input from environment variables.
 * GitHub Actions converts input names to uppercase and preserves hyphens
 * (e.g. `endpoint-url` -> `INPUT_ENDPOINT-URL`). We also check underscore
 * variants for local CLI convenience.
 */
function getInput(name, env, defaultValue = '') {
  const upperHyphen = `INPUT_${name.toUpperCase()}`;
  const upperUnderscore = `INPUT_${name.toUpperCase().replace(/-/g, '_')}`;
  const raw = env[upperHyphen] ?? env[upperUnderscore];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  return raw.trim();
}

function parseBool(value, defaultValue = true) {
  if (value === undefined || value === '') return defaultValue;
  return !['false', '0', 'no', 'off'].includes(String(value).toLowerCase());
}

/**
 * Append a key=value output to $GITHUB_OUTPUT safely (handles multiline values).
 */
function writeGitHubOutput(outputPath, key, value) {
  if (!outputPath) return;
  const str = String(value);
  if (str.includes('\n')) {
    const delimiter = `CONTRACTWATCH_EOF_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    fs.appendFileSync(outputPath, `${key}<<${delimiter}\n${str}\n${delimiter}\n`, 'utf8');
  } else {
    fs.appendFileSync(outputPath, `${key}=${str}\n`, 'utf8');
  }
}

/**
 * Optionally report the CI run to ContractWatch Cloud when an API key is provided.
 * Non-fatal: logs a warning if unreachable so CI results are never corrupted by network issues.
 */
async function reportToContractWatch({
  apiKey,
  endpointUrl,
  baselinePath,
  breakingCount,
  nonBreakingCount,
  changes,
  inferredSchema,
  env,
  fetchImpl,
}) {
  if (!apiKey) return { sent: false };

  const ingestUrl = env.CONTRACTWATCH_INGEST_URL || CONTRACTWATCH_INGEST_URL;
  log(`Reporting CI schema check to ContractWatch Cloud (${ingestUrl})...`);

  try {
    const res = await fetchImpl(ingestUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'User-Agent': 'contractwatch-action/1.0.0',
      },
      body: JSON.stringify({
        source: 'github-action',
        repository: env.GITHUB_REPOSITORY || null,
        ref: env.GITHUB_REF || null,
        sha: env.GITHUB_SHA || null,
        endpointUrl,
        baselinePath,
        breakingChangesCount: breakingCount,
        nonBreakingChangesCount: nonBreakingCount,
        changes,
        inferredSchema,
        timestamp: new Date().toISOString(),
      }),
    });

    if (!res.ok) {
      warn(
        `ContractWatch Cloud returned HTTP ${res.status}; continuing with local CI verdict.`,
      );
      return { sent: false, status: res.status };
    }

    log(`ContractWatch Cloud acknowledged run (HTTP ${res.status}).`);
    return { sent: true, status: res.status };
  } catch (err) {
    warn(`Failed to report run to ContractWatch Cloud: ${err.message}`);
    return { sent: false, error: err.message };
  }
}

/**
 * Execute the ContractWatch GitHub Action.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.cwd]
 * @returns {Promise<{
 *   exitCode: number,
 *   breakingCount: number,
 *   nonBreakingCount: number,
 *   changes: Array<object>,
 *   markdownSummary: string,
 *   inferredSchema: object,
 * }>}
 */
export async function runAction({
  env = process.env,
  fetchImpl = globalThis.fetch,
  cwd = process.cwd(),
} = {}) {
  const endpointUrl = getInput('endpoint-url', env);
  const baselineSchemaInput = getInput(
    'baseline-schema',
    env,
    '.contractwatch/schema.json',
  );
  const headersJsonRaw = getInput('headers-json', env, '{}');
  const failOnBreaking = parseBool(getInput('fail-on-breaking', env, 'true'), true);
  const apiKey = getInput('contractwatch-api-key', env, '');

  if (!endpointUrl) {
    throw new Error('Missing required input: "endpoint-url".');
  }

  let customHeaders = {};
  if (headersJsonRaw) {
    try {
      const parsed = JSON.parse(headersJsonRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        customHeaders = parsed;
      } else {
        throw new Error('headers-json must be a JSON object.');
      }
    } catch (err) {
      throw new Error(`Invalid "headers-json" input: ${err.message}`);
    }
  }

  const resolvedBaselinePath = path.isAbsolute(baselineSchemaInput)
    ? baselineSchemaInput
    : path.resolve(cwd, baselineSchemaInput);

  log(`Loading baseline schema from ${resolvedBaselinePath}...`);
  if (!fs.existsSync(resolvedBaselinePath)) {
    throw new Error(
      `Baseline schema file not found at "${resolvedBaselinePath}". Commit a baseline JSON schema or response snapshot first.`,
    );
  }

  let baselineRaw;
  try {
    baselineRaw = JSON.parse(fs.readFileSync(resolvedBaselinePath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Failed to parse baseline schema JSON at "${resolvedBaselinePath}": ${err.message}`,
    );
  }
  const baselineSchema = normalizeBaselineSchema(baselineRaw);

  log(`Fetching live JSON endpoint: ${endpointUrl}...`);
  const startMs = Date.now();
  const response = await fetchImpl(endpointUrl, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'contractwatch-action/1.0.0',
      ...customHeaders,
    },
  });
  const latencyMs = Date.now() - startMs;

  if (!response.ok) {
    throw new Error(
      `Endpoint ${endpointUrl} returned HTTP ${response.status} ${response.statusText} (${latencyMs}ms).`,
    );
  }

  let livePayload;
  try {
    livePayload = await response.json();
  } catch (err) {
    throw new Error(
      `Endpoint ${endpointUrl} did not return valid JSON: ${err.message}`,
    );
  }
  log(`Received valid JSON response (HTTP ${response.status}) in ${latencyMs}ms.`);

  const inferredSchema = inferSchema(livePayload);
  const changes = diffSchemas(baselineSchema, inferredSchema);
  const breakingChanges = changes.filter((c) => c.severity === 'BREAKING');
  const nonBreakingChanges = changes.filter((c) => c.severity === 'NON_BREAKING');

  const breakingCount = breakingChanges.length;
  const nonBreakingCount = nonBreakingChanges.length;

  const markdownSummary = formatMarkdownSummary({
    endpointUrl,
    baselinePath: baselineSchemaInput,
    changes,
    breakingCount,
    nonBreakingCount,
    statusCode: response.status,
    latencyMs,
  });

  // Write $GITHUB_STEP_SUMMARY if configured
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdownSummary}\n`, 'utf8');
    log(`Wrote Markdown diff table to GITHUB_STEP_SUMMARY (${Buffer.byteLength(markdownSummary, 'utf8')} bytes).`);
  }

  // Write $GITHUB_OUTPUT if configured
  if (env.GITHUB_OUTPUT) {
    writeGitHubOutput(env.GITHUB_OUTPUT, 'breaking-changes-count', breakingCount);
    writeGitHubOutput(env.GITHUB_OUTPUT, 'diff-summary', markdownSummary);
    writeGitHubOutput(
      env.GITHUB_OUTPUT,
      'inferred-schema-json',
      JSON.stringify(inferredSchema),
    );
    log('Wrote action outputs to GITHUB_OUTPUT.');
  }

  // Optional ContractWatch Cloud telemetry
  if (apiKey) {
    await reportToContractWatch({
      apiKey,
      endpointUrl,
      baselinePath: baselineSchemaInput,
      breakingCount,
      nonBreakingCount,
      changes,
      inferredSchema,
      env,
      fetchImpl,
    });
  }

  // Print summary to stdout for build logs
  log(
    `Schema diff complete: ${breakingCount} breaking, ${nonBreakingCount} non-breaking change(s).`,
  );
  for (const change of changes) {
    const prefix = change.severity === 'BREAKING' ? '::error::' : '::notice::';
    process.stdout.write(
      `${prefix}[ContractWatch ${change.severity}] ${change.path} (${change.kind}): expected ${change.expected}, got ${change.actual}\n`,
    );
  }

  const exitCode = breakingCount > 0 && failOnBreaking ? 1 : 0;
  if (exitCode === 1) {
    log('Failing CI because fail-on-breaking is true and breaking changes were detected.');
  } else {
    log('Passing CI check.');
  }

  return {
    exitCode,
    breakingCount,
    nonBreakingCount,
    changes,
    markdownSummary,
    inferredSchema,
  };
}

// Run automatically when invoked directly as the GitHub Action entrypoint
const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  runAction()
    .then(({ exitCode }) => {
      process.exit(exitCode);
    })
    .catch((err) => {
      process.stderr.write(`::error::[ContractWatch] ${err.message}\n`);
      process.exit(1);
    });
}
