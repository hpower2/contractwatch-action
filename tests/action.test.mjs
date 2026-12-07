import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  diffSchemas,
  formatMarkdownSummary,
  inferSchema,
  normalizeBaselineSchema,
} from '../src/schema.js';
import { runAction } from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('inferSchema: recursively infers objects, nested properties, array item shapes, required keys, and nullability', () => {
  const sample = {
    user_id: 'usr_1',
    score: 99.5,
    active: true,
    nickname: null,
    meta: { region: 'us-east' },
    items: [
      { id: 1, label: 'alpha', note: 'first' },
      { id: 2, label: null },
    ],
    emptyList: [],
  };

  const schema = inferSchema(sample);

  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.required, [
    'active',
    'emptyList',
    'items',
    'meta',
    'nickname',
    'score',
    'user_id',
  ]);
  assert.equal(schema.properties.user_id.type, 'string');
  assert.equal(schema.properties.score.type, 'number');
  assert.equal(schema.properties.active.type, 'boolean');
  assert.deepEqual(schema.properties.nickname, { type: 'null', nullable: true });
  assert.equal(schema.properties.meta.properties.region.type, 'string');

  // Array items merged: `id` and `label` in both, `note` only in first -> required = ['id', 'label']
  assert.equal(schema.properties.items.type, 'array');
  assert.deepEqual(schema.properties.items.items.required, ['id', 'label']);
  assert.equal(schema.properties.items.items.properties.label.type, 'string');
  assert.equal(schema.properties.items.items.properties.label.nullable, true);
  assert.equal(schema.properties.items.items.properties.note.type, 'string');

  // Empty array
  assert.equal(schema.properties.emptyList.items.type, 'unknown');
});

test('diffSchemas: detects breaking field removal (e.g. user_id renamed to userId)', () => {
  const baseline = inferSchema({ user_id: 'usr_123', email: 'a@b.com' });
  const current = inferSchema({ userId: 'usr_123', email: 'a@b.com' });

  const changes = diffSchemas(baseline, current);
  const breaking = changes.filter((c) => c.severity === 'BREAKING');
  const nonBreaking = changes.filter((c) => c.severity === 'NON_BREAKING');

  assert.equal(breaking.length, 1);
  assert.equal(breaking[0].path, '$.user_id');
  assert.equal(breaking[0].kind, 'FIELD_REMOVED');
  assert.equal(breaking[0].expected, 'string');
  assert.equal(breaking[0].actual, 'missing');

  assert.equal(nonBreaking.length, 1);
  assert.equal(nonBreaking[0].path, '$.userId');
  assert.equal(nonBreaking[0].kind, 'FIELD_ADDED');
});

test('diffSchemas: detects breaking type changes (number -> string and array -> object)', () => {
  const baseline = inferSchema({
    price: 49,
    tags: ['api', 'monitoring'],
  });
  const current = inferSchema({
    price: '49.00',
    tags: { primary: 'api' },
  });

  const changes = diffSchemas(baseline, current);
  assert.equal(changes.length, 2);
  assert.ok(changes.every((c) => c.severity === 'BREAKING'));

  const priceChange = changes.find((c) => c.path === '$.price');
  assert.equal(priceChange.kind, 'TYPE_CHANGED');
  assert.equal(priceChange.expected, 'number');
  assert.equal(priceChange.actual, 'string');

  const tagsChange = changes.find((c) => c.path === '$.tags');
  assert.equal(tagsChange.kind, 'TYPE_CHANGED');
  assert.equal(tagsChange.expected, 'array<string>');
  assert.equal(tagsChange.actual, 'object');
});

test('diffSchemas: detects breaking string -> null regression and non-nullable -> nullable array regression', () => {
  const baseline = inferSchema({
    email: 'ada@example.com',
    users: [{ name: 'Ada' }, { name: 'Grace' }],
  });
  const current = inferSchema({
    email: null,
    users: [{ name: 'Ada' }, { name: null }],
  });

  const changes = diffSchemas(baseline, current);
  const breaking = changes.filter((c) => c.severity === 'BREAKING');

  assert.equal(breaking.length, 2);

  const emailChange = breaking.find((c) => c.path === '$.email');
  assert.equal(emailChange.kind, 'NULL_REGRESSION');
  assert.equal(emailChange.expected, 'string');
  assert.equal(emailChange.actual, 'null');

  const arrayItemChange = breaking.find((c) => c.path === '$.users[].name');
  assert.equal(arrayItemChange.kind, 'NULL_REGRESSION');
  assert.equal(arrayItemChange.expected, 'string');
  assert.equal(arrayItemChange.actual, 'string | null');
});

test('diffSchemas: classifies new optional fields as NON_BREAKING', () => {
  const baseline = inferSchema({
    user_id: 'usr_123',
    profile: { name: 'Ada' },
  });
  const current = inferSchema({
    user_id: 'usr_123',
    plan_tier: 'pro',
    profile: { name: 'Ada', bio: 'Mathematician' },
  });

  const changes = diffSchemas(baseline, current);
  const breaking = changes.filter((c) => c.severity === 'BREAKING');
  const nonBreaking = changes.filter((c) => c.severity === 'NON_BREAKING');

  assert.equal(breaking.length, 0);
  assert.equal(nonBreaking.length, 2);
  assert.deepEqual(
    nonBreaking.map((c) => c.path).sort(),
    ['$.plan_tier', '$.profile.bio'],
  );
});

test('normalizeBaselineSchema: accepts both committed inferred schema JSON and raw JSON snapshots', () => {
  const raw = { user_id: 'usr_1', count: 3 };
  const inferred = inferSchema(raw);

  assert.deepEqual(normalizeBaselineSchema(raw), inferred);
  assert.deepEqual(normalizeBaselineSchema(inferred), inferred);
});

test('runAction: writes Markdown diff table to GITHUB_STEP_SUMMARY, populates GITHUB_OUTPUT, and fails CI on breaking example', async () => {
  const breakingPayload = fs.readFileSync(
    path.join(REPO_ROOT, 'examples/mock-api-breaking.json'),
    'utf8',
  );
  let capturedAuth = null;

  const mock = await startMockServer((req, res) => {
    capturedAuth = req.headers.authorization || null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(breakingPayload);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-action-test-'));
  const summaryFile = path.join(tmpDir, 'step-summary.md');
  const outputFile = path.join(tmpDir, 'github-output.txt');

  try {
    const result = await runAction({
      cwd: REPO_ROOT,
      env: {
        'INPUT_ENDPOINT-URL': `${mock.url}/api/users`,
        'INPUT_BASELINE-SCHEMA': 'examples/baseline.json',
        'INPUT_HEADERS-JSON': JSON.stringify({ Authorization: 'Bearer test-token' }),
        'INPUT_FAIL-ON-BREAKING': 'true',
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_OUTPUT: outputFile,
      },
    });

    assert.equal(capturedAuth, 'Bearer test-token');
    assert.equal(result.exitCode, 1);
    assert.equal(result.breakingCount, 2); // $.user_id removed + $.email string->null
    assert.equal(result.nonBreakingCount, 1); // $.userId added

    // Verify GITHUB_STEP_SUMMARY Markdown table
    const summaryContent = fs.readFileSync(summaryFile, 'utf8');
    assert.match(summaryContent, /ContractWatch: 2 Breaking API Schema Changes Detected/);
    assert.match(summaryContent, /\| Severity \| Field Path \| Change \| Expected \(Baseline\) \| Actual \(Live\) \|/);
    assert.match(summaryContent, /🔴 BREAKING \| `\$\.user_id` \| FIELD_REMOVED \| `string` \| `missing`/);
    assert.match(summaryContent, /🔴 BREAKING \| `\$\.email` \| NULL_REGRESSION \| `string` \| `null`/);
    assert.match(summaryContent, /🟢 NON-BREAKING \| `\$\.userId` \| FIELD_ADDED \| `—` \| `string`/);
    assert.match(summaryContent, /https:\/\/contractwatch\.iafri\.com/);

    // Verify GITHUB_OUTPUT
    const outputContent = fs.readFileSync(outputFile, 'utf8');
    assert.match(outputContent, /breaking-changes-count=2/);
    assert.match(outputContent, /inferred-schema-json=/);
    assert.match(outputContent, /diff-summary<<CONTRACTWATCH_EOF_/);
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runAction: passes CI when fail-on-breaking is false or only non-breaking fields are added, and posts to ContractWatch Cloud when API key is provided', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-action-cloud-'));
  const baselineFile = path.join(tmpDir, 'baseline.json');
  fs.writeFileSync(
    baselineFile,
    JSON.stringify({ user_id: 'usr_1', email: 'a@b.com' }),
    'utf8',
  );

  const cloudPayloads = [];
  const mockFetch = async (url, init) => {
    if (String(url).includes('contractwatch.iafri.com')) {
      cloudPayloads.push({
        url,
        auth: init.headers.Authorization,
        body: JSON.parse(init.body),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ user_id: 'usr_1', email: 'a@b.com', new_optional: 42 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  try {
    const result = await runAction({
      cwd: tmpDir,
      fetchImpl: mockFetch,
      env: {
        'INPUT_ENDPOINT-URL': 'https://api.example.com/v1/user',
        'INPUT_BASELINE-SCHEMA': baselineFile,
        'INPUT_FAIL-ON-BREAKING': 'true',
        'INPUT_CONTRACTWATCH-API-KEY': 'cw_test_key_123',
        GITHUB_REPOSITORY: 'acme/api',
      },
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.breakingCount, 0);
    assert.equal(result.nonBreakingCount, 1);
    assert.equal(cloudPayloads.length, 1);
    assert.equal(cloudPayloads[0].auth, 'Bearer cw_test_key_123');
    assert.equal(cloudPayloads[0].body.repository, 'acme/api');
    assert.equal(cloudPayloads[0].body.breakingChangesCount, 0);
    assert.equal(cloudPayloads[0].body.nonBreakingChangesCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatMarkdownSummary: renders clean pass message when schema matches baseline', () => {
  const md = formatMarkdownSummary({
    endpointUrl: 'https://api.example.com/health',
    baselinePath: '.contractwatch/schema.json',
    changes: [],
    breakingCount: 0,
    nonBreakingCount: 0,
    statusCode: 200,
    latencyMs: 38,
  });

  assert.match(md, /## ✅ ContractWatch: API Schema Matches Baseline/);
  assert.match(md, /All fields, types, and nullability match/);
});
