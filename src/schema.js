/**
 * ContractWatch recursive JSON schema inference, diff engine, and Markdown formatter.
 * Zero external dependencies — pure Node.js 20+.
 */

const VALID_SCHEMA_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'boolean',
  'null',
  'union',
  'unknown',
]);

const SCHEMA_META_KEYS = new Set([
  'type',
  'nullable',
  'required',
  'properties',
  'items',
  'anyOf',
  '$schema',
  'version',
]);

/**
 * Check if a parsed JSON value is already a ContractWatch schema object
 * (as opposed to a raw JSON API response sample).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSchemaObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  if (typeof value.type !== 'string' || !VALID_SCHEMA_TYPES.has(value.type)) {
    return false;
  }
  const keys = Object.keys(value);
  if (!keys.every((k) => SCHEMA_META_KEYS.has(k))) {
    return false;
  }
  if (value.type === 'object' && value.properties !== undefined) {
    if (
      typeof value.properties !== 'object' ||
      value.properties === null ||
      Array.isArray(value.properties)
    ) {
      return false;
    }
  }
  if (value.type === 'array' && value.items !== undefined) {
    if (!isSchemaObject(value.items)) {
      return false;
    }
  }
  return true;
}

/**
 * Accept either an inferred ContractWatch schema or a raw JSON response snapshot.
 * @param {unknown} raw
 * @returns {object}
 */
export function normalizeBaselineSchema(raw) {
  if (isSchemaObject(raw)) {
    return raw;
  }
  return inferSchema(raw);
}

/**
 * Recursively infer a deterministic JSON schema from any JSON value.
 * @param {unknown} value
 * @returns {object}
 */
export function inferSchema(value) {
  if (value === null) {
    return { type: 'null', nullable: true };
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return {
        type: 'array',
        nullable: false,
        items: { type: 'unknown', nullable: false },
      };
    }
    const elementSchemas = value.map((item) => inferSchema(item));
    return {
      type: 'array',
      nullable: false,
      items: mergeSchemas(elementSchemas),
    };
  }

  const primitiveType = typeof value;
  if (primitiveType === 'object') {
    const sortedKeys = Object.keys(value).sort();
    const properties = {};
    for (const key of sortedKeys) {
      properties[key] = inferSchema(value[key]);
    }
    return {
      type: 'object',
      nullable: false,
      required: sortedKeys,
      properties,
    };
  }

  if (
    primitiveType === 'string' ||
    primitiveType === 'number' ||
    primitiveType === 'boolean'
  ) {
    return { type: primitiveType, nullable: false };
  }

  return { type: 'unknown', nullable: false };
}

/**
 * Merge multiple inferred schemas (e.g. from array elements) into a single schema.
 * @param {object[]} schemas
 * @returns {object}
 */
export function mergeSchemas(schemas) {
  if (schemas.length === 0) {
    return { type: 'unknown', nullable: false };
  }
  return schemas.reduce((acc, next) => mergeTwoSchemas(acc, next));
}

function mergeTwoSchemas(a, b) {
  if (a.type === 'unknown') return b;
  if (b.type === 'unknown') return a;

  if (a.type === 'null' && b.type === 'null') {
    return { type: 'null', nullable: true };
  }
  if (a.type === 'null') {
    return { ...b, nullable: true };
  }
  if (b.type === 'null') {
    return { ...a, nullable: true };
  }

  const nullable = Boolean(a.nullable || b.nullable);

  if (a.type === b.type) {
    if (a.type === 'object') {
      const aProps = a.properties || {};
      const bProps = b.properties || {};
      const allKeys = Array.from(
        new Set([...Object.keys(aProps), ...Object.keys(bProps)]),
      ).sort();
      const aReq = new Set(a.required || []);
      const bReq = new Set(b.required || []);
      const required = allKeys.filter((k) => aReq.has(k) && bReq.has(k));

      const properties = {};
      for (const key of allKeys) {
        if (key in aProps && key in bProps) {
          properties[key] = mergeTwoSchemas(aProps[key], bProps[key]);
        } else if (key in aProps) {
          properties[key] = aProps[key];
        } else {
          properties[key] = bProps[key];
        }
      }
      return { type: 'object', nullable, required, properties };
    }

    if (a.type === 'array') {
      return {
        type: 'array',
        nullable,
        items: mergeTwoSchemas(
          a.items || { type: 'unknown', nullable: false },
          b.items || { type: 'unknown', nullable: false },
        ),
      };
    }

    if (a.type === 'union') {
      const combined = Array.from(
        new Set([...(a.anyOf || []), ...(b.anyOf || [])]),
      ).sort();
      return { type: 'union', nullable, anyOf: combined };
    }

    return { type: a.type, nullable };
  }

  // Different non-null types -> union
  const aTypes = a.type === 'union' ? a.anyOf || [] : [a.type];
  const bTypes = b.type === 'union' ? b.anyOf || [] : [b.type];
  const anyOf = Array.from(new Set([...aTypes, ...bTypes])).sort();
  return { type: 'union', nullable, anyOf };
}

/**
 * Produce a concise human-readable type label for Markdown tables.
 * @param {object} schema
 * @returns {string}
 */
export function describeType(schema) {
  if (!schema) return 'unknown';
  let base = schema.type || 'unknown';

  if (schema.type === 'array' && schema.items) {
    base = `array<${describeType(schema.items)}>`;
  } else if (schema.type === 'union' && Array.isArray(schema.anyOf)) {
    base = schema.anyOf.join(' | ');
  }

  if (schema.nullable && schema.type !== 'null') {
    return `${base} | null`;
  }
  return base;
}

/**
 * Diff a live schema against a baseline schema.
 *
 * BREAKING changes:
 *  - Removed field
 *  - Required field became optional across array elements
 *  - Type changed (e.g. string -> number, array -> object)
 *  - Null regression (e.g. string -> null or non-nullable -> nullable)
 *
 * NON-BREAKING changes:
 *  - New optional/additional field added
 *  - Previously unknown empty-array item type resolved
 *
 * @param {object} baseline
 * @param {object} current
 * @param {string} [path='$']
 * @returns {Array<{path: string, severity: 'BREAKING'|'NON_BREAKING', kind: string, expected: string, actual: string, message: string}>}
 */
export function diffSchemas(baseline, current, path = '$') {
  const changes = [];

  if (!baseline || !current) {
    return changes;
  }

  // Baseline was unknown (e.g. previously empty array)
  if (baseline.type === 'unknown') {
    if (current.type !== 'unknown') {
      changes.push({
        path,
        severity: 'NON_BREAKING',
        kind: 'TYPE_RESOLVED',
        expected: 'unknown',
        actual: describeType(current),
        message: `Resolved previously unknown type to ${describeType(current)}`,
      });
    }
    return changes;
  }

  // Current became empty array item unknown: keep non-breaking unless array itself disappeared
  if (current.type === 'unknown') {
    return changes;
  }

  // Concrete type regressed to null (e.g. string -> null)
  if (baseline.type !== 'null' && current.type === 'null') {
    changes.push({
      path,
      severity: 'BREAKING',
      kind: 'NULL_REGRESSION',
      expected: describeType(baseline),
      actual: 'null',
      message: `Field regressed from ${describeType(baseline)} to null`,
    });
    return changes;
  }

  // Type changed (e.g. array -> object, string -> number, null -> string)
  if (baseline.type !== current.type) {
    changes.push({
      path,
      severity: 'BREAKING',
      kind: 'TYPE_CHANGED',
      expected: describeType(baseline),
      actual: describeType(current),
      message: `Type changed from ${describeType(baseline)} to ${describeType(current)}`,
    });
    return changes;
  }

  // Same type, check nullability regression (non-nullable -> nullable)
  if (!baseline.nullable && current.nullable && baseline.type !== 'null') {
    changes.push({
      path,
      severity: 'BREAKING',
      kind: 'NULL_REGRESSION',
      expected: describeType(baseline),
      actual: describeType(current),
      message: `Field became nullable (${describeType(baseline)} -> ${describeType(current)})`,
    });
  }

  // Union widening check
  if (baseline.type === 'union' && current.type === 'union') {
    const baseSet = new Set(baseline.anyOf || []);
    const addedTypes = (current.anyOf || []).filter((t) => !baseSet.has(t));
    if (addedTypes.length > 0) {
      changes.push({
        path,
        severity: 'BREAKING',
        kind: 'TYPE_CHANGED',
        expected: describeType(baseline),
        actual: describeType(current),
        message: `Union widened with unexpected type(s): ${addedTypes.join(', ')}`,
      });
    }
    return changes;
  }

  // Object recursion
  if (baseline.type === 'object' && current.type === 'object') {
    const baseProps = baseline.properties || {};
    const currProps = current.properties || {};
    const baseReq = new Set(baseline.required || Object.keys(baseProps));
    const currReq = new Set(current.required || Object.keys(currProps));

    const baseKeys = Object.keys(baseProps).sort();
    const currKeys = Object.keys(currProps).sort();

    for (const key of baseKeys) {
      const childPath = `${path}.${key}`;
      if (!(key in currProps)) {
        changes.push({
          path: childPath,
          severity: 'BREAKING',
          kind: 'FIELD_REMOVED',
          expected: describeType(baseProps[key]),
          actual: 'missing',
          message: `Removed field "${key}" (was ${describeType(baseProps[key])})`,
        });
      } else {
        if (baseReq.has(key) && !currReq.has(key)) {
          changes.push({
            path: childPath,
            severity: 'BREAKING',
            kind: 'REQUIRED_FIELD_DROPPED',
            expected: `required (${describeType(baseProps[key])})`,
            actual: `optional (${describeType(currProps[key])})`,
            message: `Required field "${key}" is now missing in some responses`,
          });
        }
        changes.push(...diffSchemas(baseProps[key], currProps[key], childPath));
      }
    }

    for (const key of currKeys) {
      if (!(key in baseProps)) {
        const childPath = `${path}.${key}`;
        changes.push({
          path: childPath,
          severity: 'NON_BREAKING',
          kind: 'FIELD_ADDED',
          expected: '—',
          actual: describeType(currProps[key]),
          message: `Added new field "${key}" (${describeType(currProps[key])})`,
        });
      }
    }
    return changes;
  }

  // Array recursion
  if (baseline.type === 'array' && current.type === 'array') {
    if (baseline.items && current.items) {
      changes.push(...diffSchemas(baseline.items, current.items, `${path}[]`));
    }
  }

  return changes;
}

function escapeCell(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

/**
 * Format a clean GitHub Step Summary Markdown report with a diff table.
 * @param {object} report
 * @returns {string}
 */
export function formatMarkdownSummary({
  endpointUrl,
  baselinePath,
  changes,
  breakingCount,
  nonBreakingCount,
  statusCode,
  latencyMs,
}) {
  const lines = [];

  if (breakingCount > 0) {
    lines.push(
      `## 🚨 ContractWatch: ${breakingCount} Breaking API Schema Change${breakingCount === 1 ? '' : 's'} Detected`,
    );
  } else if (nonBreakingCount > 0) {
    lines.push(
      `## ✅ ContractWatch: No Breaking Changes (${nonBreakingCount} Non-Breaking Addition${nonBreakingCount === 1 ? '' : 's'})`,
    );
  } else {
    lines.push('## ✅ ContractWatch: API Schema Matches Baseline');
  }

  lines.push('');
  lines.push(
    `- **Endpoint:** \`${endpointUrl}\` (HTTP \`${statusCode}\` in \`${latencyMs}ms\`)`,
  );
  lines.push(`- **Baseline:** \`${baselinePath}\``);
  lines.push(
    `- **Result:** **${breakingCount} breaking** · **${nonBreakingCount} non-breaking**`,
  );
  lines.push('');

  if (changes.length > 0) {
    // Sort breaking changes first for reviewer clarity
    const sorted = [...changes].sort((a, b) => {
      if (a.severity !== b.severity) {
        return a.severity === 'BREAKING' ? -1 : 1;
      }
      return a.path.localeCompare(b.path);
    });

    lines.push(
      '| Severity | Field Path | Change | Expected (Baseline) | Actual (Live) |',
    );
    lines.push('| --- | --- | --- | --- | --- |');

    for (const c of sorted) {
      const badge =
        c.severity === 'BREAKING' ? '🔴 BREAKING' : '🟢 NON-BREAKING';
      lines.push(
        `| ${badge} | \`${escapeCell(c.path)}\` | ${escapeCell(c.kind)} | \`${escapeCell(c.expected)}\` | \`${escapeCell(c.actual)}\` |`,
      );
    }
    lines.push('');
  } else {
    lines.push('> All fields, types, and nullability match the committed baseline schema.');
    lines.push('');
  }

  lines.push('---');
  lines.push(
    '🛡️ Powered by **[ContractWatch](https://contractwatch.iafri.com)** — Want 24/7 production schema drift monitoring with instant Slack & Telegram alerts? Start free or upgrade to Pro ($15/mo) at [contractwatch.iafri.com](https://contractwatch.iafri.com).',
  );
  lines.push('');

  return lines.join('\n');
}
