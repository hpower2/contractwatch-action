# ContractWatch API Schema Diff Action

> **Catch breaking JSON API schema changes in Pull Requests before they break production.**  
> Zero dependencies · Pure Node.js 20 · Runs in **< 1s** on `ubuntu-latest` · Native `$GITHUB_STEP_SUMMARY` diff table.

[![CI](https://github.com/hpower2/contractwatch-action/actions/workflows/ci.yml/badge.svg)](https://github.com/hpower2/contractwatch-action/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

---

## Quick Start (3 Lines of YAML)

Commit a baseline JSON response (or inferred schema) at `.contractwatch/schema.json`, then add this step to any GitHub Actions workflow:

```yaml
- uses: hpower2/contractwatch-action@v1
  with:
    endpoint-url: https://staging.example.com/api/v1/users/me
```

Need auth headers or a custom baseline path?

```yaml
- name: Check API schema for breaking changes
  uses: hpower2/contractwatch-action@v1
  with:
    endpoint-url: https://staging.example.com/api/v1/users/me
    baseline-schema: .contractwatch/users-me.json
    headers-json: '{"Authorization": "Bearer ${{ secrets.STAGING_API_TOKEN }}"}'
    fail-on-breaking: 'true'
    # Optional: sync CI checks with 24/7 production monitoring & Slack/Telegram alerts
    contractwatch-api-key: ${{ secrets.CONTRACTWATCH_API_KEY }}
```

---

## Before & After: What Reviewers See in GitHub Actions

Suppose your API baseline expects `user_id` (`string`) and `email` (`string`), and a PR accidentally renames `user_id` → `userId` and returns `email: null`:

**Baseline (`examples/baseline.json`)**
```json
{
  "user_id": "usr_9f82a1",
  "email": "ada@example.com",
  "plan": "pro"
}
```

**Live PR Response (`examples/mock-api-breaking.json`)**
```json
{
  "userId": "usr_9f82a1",
  "email": null,
  "plan": "pro"
}
```

**ContractWatch fails CI and writes this Markdown diff table directly into the PR's Step Summary:**

> ### 🚨 ContractWatch: 2 Breaking API Schema Changes Detected
>
> - **Endpoint:** `http://127.0.0.1:8787/api/users` (HTTP `200` in `14ms`)
> - **Baseline:** `examples/baseline.json`
> - **Result:** **2 breaking** · **1 non-breaking**
>
> | Severity | Field Path | Change | Expected (Baseline) | Actual (Live) |
> | --- | --- | --- | --- | --- |
> | 🔴 BREAKING | `$.email` | NULL_REGRESSION | `string` | `null` |
> | 🔴 BREAKING | `$.user_id` | FIELD_REMOVED | `string` | `missing` |
> | 🟢 NON-BREAKING | `$.userId` | FIELD_ADDED | `—` | `string` |

---

## What Counts as Breaking vs Non-Breaking?

| Change | Classification | Fails CI? |
| --- | --- | --- |
| Field removed or renamed (`user_id` → `userId`) | 🔴 **BREAKING** (`FIELD_REMOVED`) | Yes |
| Type changed (`number` → `string`, `array` → `object`) | 🔴 **BREAKING** (`TYPE_CHANGED`) | Yes |
| Nullability regression (`string` → `null`, `string` → `string \| null`) | 🔴 **BREAKING** (`NULL_REGRESSION`) | Yes |
| Required field missing in some array items | 🔴 **BREAKING** (`REQUIRED_FIELD_DROPPED`) | Yes |
| New optional/additional field added | 🟢 **NON-BREAKING** (`FIELD_ADDED`) | No |

---

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `endpoint-url` | **Yes** | — | Live HTTP(S) JSON API endpoint URL to fetch and validate. |
| `baseline-schema` | No | `.contractwatch/schema.json` | Path to committed baseline schema or raw JSON response snapshot. |
| `headers-json` | No | `{}` | Optional JSON object of HTTP headers (e.g. `Authorization`). |
| `fail-on-breaking` | No | `true` | Exit with code `1` when breaking schema changes are detected. |
| `contractwatch-api-key` | No | `""` | Optional API key to also post CI runs to [ContractWatch Cloud](https://contractwatch.iafri.com) for 24/7 monitoring & Slack/Telegram alerts. |

## Outputs

| Output | Description |
| --- | --- |
| `breaking-changes-count` | Total number of breaking schema changes detected (`0`, `1`, `2`, …). |
| `diff-summary` | Full Markdown diff summary report. |
| `inferred-schema-json` | Compact JSON string of the recursive schema inferred from the live response. |

---

## Runnable Example Included

This repo ships with a complete runnable example:
- [`examples/baseline.json`](examples/baseline.json) — committed baseline snapshot
- [`examples/mock-api-breaking.json`](examples/mock-api-breaking.json) — breaking payload (`user_id` → `userId`, `email` → `null`)
- [`.github/workflows/demo-breaking-change.yml`](.github/workflows/demo-breaking-change.yml) — manual workflow (`workflow_dispatch`) that spins up a local mock server and catches the breaking change in CI

Run tests locally with zero `npm install`:

```bash
node --test tests/action.test.mjs
```

---

## 🛡️ Want 24/7 Continuous API Monitoring + Slack & Telegram Alerts?

GitHub Actions catches breaking changes **during PRs** — but third-party APIs, Stripe/webhook payloads, and production microservices drift **between deployments**, too.

**[ContractWatch](https://contractwatch.iafri.com)** monitors your live JSON endpoints 24/7, tracks schema history, and alerts your team on **Slack or Telegram** the second an upstream or internal API breaks its contract:

- **Free Tier** — Monitor critical endpoints at zero cost
- **Pro (`$15/mo`)** — Frequent checks, unlimited schema history, Slack/Telegram/Webhook alerts & CI integration
- **Team (`$49/mo`)** — Multi-environment monitoring, custom auth headers, and team alert routing

👉 **Start monitoring in 60 seconds at [https://contractwatch.iafri.com](https://contractwatch.iafri.com)**

> ### ⚡ Want Us to Set It Up For You? ($99 One-Time, 48h Turnaround)
>
> Short on time? Our DevOps engineers will wire up **ContractWatch** (CI GitHub Actions + 24/7 production schema monitors + Slack/Telegram alerts) across your endpoints in **48 hours** — flat **$99 one-time**, no recurring retainer.
>
> 👉 **[Book Done-For-You 48h DevOps Setup ($99 One-Time) →](https://buy.polar.sh/polar_cl_NjxrKoFblWIMzqxBlFrS8RYIvROCGjeLB8Ucl0xbbIF)**
>
> _Service Status: [All Systems Operational](https://status.iafri.com)_
