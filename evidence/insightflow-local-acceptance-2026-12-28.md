# TANTRA Gated Bridge InsightFlow Local Acceptance

Date: 2026-12-28 (UTC)
Worktree: `C:\Users\Ranjit\_audit-keshav-gated-bridge` (`audit/keshav-gated-bridge-20261226`)
Repository baseline and HEAD: `c5ab792d879f1bd006ee078cfa4c1f5411d33995`
Cached `origin/main`: `c5ab792d879f1bd006ee078cfa4c1f5411d33995`
Cached default remote ref `origin/master`: `a2b0c86ba0686ddf0453e56e5d8ada6246af28b9`

## Scope and worktree preservation

All requests were loopback-only. Receiver/test data used isolated temporary directories. Tests used a synthetic credential. No hosted InsightFlow URL, production service, or shared VM was contacted. No retry, queue, store, or service was added. All test children and isolated receivers exited after verification.

Before this implementation, the worktree already had modified `package.json` and `tests/unit/bridge.test.js`, plus untracked `evidence/regression-security-2026-12-26.md` and `tests/integration/gated_bridge_regression.test.js`. Those were preserved. The existing integration test file was extended for the requested assertions. `package.json` and the existing unit test were not changed during this implementation. The report itself was updated.

## Correction to the prior report

The previous report incorrectly concluded that runtime adapter wiring was missing. That conclusion came from searching for direct adapter calls in Bridge/Core/Execution and missing the indirect call path:

```text
Bridge and Execution lifecycle hooks
  → services/observability/replay_hooks.js
  → services/observability/telemetry_emitter.js
  → services/insightflow/adapter.js: forward()
  → POST /api/v1/telemetry
```

`telemetry_emitter.js` conditionally imports the adapter when `INSIGHTFLOW_ENABLED=true`, then invokes `forward()` for emitted runtime events. This is the single existing forwarding path. No second forwarding path was introduced.

## Changed files and reasons

- `services/core/app.js`: added Core workflow started/completed/failed lifecycle emissions through the existing authoritative emitter. A local telemetry-recording exception is caught and logged so it cannot change the workflow result.
- `services/docker-compose.yml`: enabled Core’s existing adapter path in the local TANTRA compose stack and passed its existing URL/key environment settings.
- `services/observability/telemetry_emitter.js`: inspect resolved adapter results, including `forwarded:false`, and rejected promises; emit structured delivery warnings/logs asynchronously without waiting for delivery or using telemetry hooks.
- `services/insightflow/adapter.js`: preserve the adapter result shape while adding HTTP status, timeout flag, and sanitized error category on failed requests.
- `services/insightflow/INTEGRATION_CONTRACT.md`: corrected `payload.passive` placement and documented unresolved source/event-type mapping.
- `tests/integration/gated_bridge_regression.test.js`: extended actual Core → Sarathi → Bridge → Execution workflow assertions for exact receiver records, logs, outage, restart persistence, recovery, and runtime timeout behavior.
- `tests/integration/insightflow_delivery.test.js`: added isolated loopback transport checks for success, receiver outage, timeout, HTTP 503, disabled telemetry, rejected adapter promise, credential/payload redaction, one POST per emission, and recovery.
- `evidence/insightflow-local-acceptance-2026-12-28.md`: updated this report.

No changes were made to Sarathi, CET, KESHAV, RAJYA, Bucket, execution authority, or the existing source/event-type mappings.

## Runtime call graph before and after

**Before:** Bridge and Execution already called `replay_hooks`; the hooks emitted through `telemetry_emitter`, which called `adapter.forward()` when enabled. Core’s `/initiate` lifecycle had no telemetry emissions.

**After:** Core emits one `workflow_transition` event at start and one at completion or failure through `telemetry_emitter`. Bridge and Execution keep their existing lifecycle hooks. `telemetry_emitter` makes exactly one asynchronous `forward()` call per emitted record and logs its resolved result. It does not await the request. Delivery diagnostics use direct structured console logging and do not call the emitter, so they cannot recursively create telemetry.

## Lifecycle coverage and correlated receiver evidence

The full local workflow returned HTTP 200 with `status: completed`. The isolated receiver read back 10 records for one trace and execution pair:

- `trace_id`: `fabf4f88-2f50-4260-9289-8b1f8301722e`
- `execution_id`: `d83d0779-df15-459d-8b1f-e8add6db1337`
- All 10 records retained both IDs and `payload.passive: true`.
- Counts: Core 2, Bridge-labeled 4, Execution-labeled 4.
- The 10 receiver records equaled 10 successful delivery logs; each success log had HTTP status 201 and retry count 0.

| Emitting source | Event type | Status | Count |
|---|---|---|---:|
| core | `telemetry:workflow_transition` | started, completed | 2 |
| bridge | `telemetry:execution_transition` | forwarding, completed | 2 |
| bridge | `telemetry:response_sent` | completed | 2 |
| execution | `telemetry:execution_transition` | validated, processing, storing, completed | 4 |

One existing Execution response hook uses `replay_hooks.hookExecutionResponse`, which hardcodes service `bridge`; its single event is therefore Bridge-labeled. This mapping was preserved. The test confirms 10 intended lifecycle emissions yield exactly 10 receiver records, with no duplicate POST per emission.

## Failure, timeout, and recovery evidence

Structured delivery logs contain UTC timestamp, trace ID, execution ID, emitting service, event type, delivery status, HTTP status or null, timeout boolean, sanitized error category and failure reason, and retry count. No credential, authorization header, or event payload is logged. Both resolved `forwarded:false` results and rejected adapter promises are observed.

| Scenario | Evidence |
|---|---|
| Successful acknowledgement | Actual receiver records plus delivery logs with `delivered`, HTTP 201, retry count 0 |
| Receiver unavailable during full runtime workflow | 10 `failed` logs categorized `connection_refused`; Core workflow still returned HTTP 200/completed; retry count 0 |
| Timed-out receiver during full runtime workflow | A slow isolated receiver observed exactly 10 POSTs; 10 timeout logs; Core workflow remained HTTP 200/completed; retry count 0 |
| HTTP 503 | Isolated receiver observed one POST; log categorized `http_error`, failure reason `http_error`, HTTP status 503, retry count 0 |
| Rejected adapter promise | Structured warning included failure reason/category `adapter_error`; rejected error text, credential, and payload marker were not logged; no retry or HTTP POST |
| Telemetry disabled | No outbound request and no delivery log |
| Credential/payload leakage | Synthetic credential and payload marker absent from delivery logs across success and failure probes |
| Receiver restart | The same isolated data directory retained the original 10 online events after receiver restart |
| Recovery | A later workflow after restart delivered 10 new correlated records with HTTP 201 logs; outage events were not queued or replayed |
| Duplicate/retry behavior | One outbound POST for each intended event; no automatic retries |
| Recursive emission | A single emitter invocation yielded one POST and one delivery log; logging did not invoke telemetry again |

The receiver does not enforce Bearer authentication. Header transmission in isolated tests used the synthetic key; this is not evidence of hosted authentication behavior.

## Contract status

The runtime mapping was intentionally left as currently implemented: `source` is the emitting service (`core`, `bridge`, or `execution`), and event types retain the `telemetry:` prefix. The documented contract says `source: tantra-bridge` and lists unprefixed event types. Ishan approved preserving the current runtime values as a local compatibility decision. This is not verified hosted compatibility: the local receiver accepts current values without schema validation, and hosted source/event-type acceptance remains unverified.

The documentation now correctly places `passive` inside `payload` and explicitly records the unresolved source/event-type mapping.

## Test commands and results

- `npm.cmd run test:contract` — 7 passed, 0 failed.
- `npm.cmd run test:unit` — 45 passed, 0 failed.
- `npm.cmd run test:integration` — 9 passed, 0 failed (8 existing runtime regression cases plus the targeted isolated delivery test, including resolved failures and rejected adapter promise).
- Total: 61 passed, 0 failed.

The runtime integration verifies actual receiver records and delivery logs rather than treating a successful workflow by itself as proof of telemetry delivery.

## Local verdict and hosted status

**Local Core/Bridge/Execution → existing adapter → isolated receiver acceptance: PASS.** Core coverage is now included; delivery diagnostics are observable and non-blocking; trace/execution continuity, exact POST counts, timeout/outage behavior, restart persistence, and recovery were verified.

**Hosted InsightFlow integration: BLOCKED, with no confirmed ETA.** No hosted URL, credential, HTTP request, auth enforcement, schema validation, owner-side read-back, or hosted durability was tested. Hosted endpoint and authentication are not confirmed. Local source/event-type preservation does not establish hosted compatibility. No deploy or other hosted action was taken.

## Clean-checkout commit-boundary verification

A temporary checkout was created from the committed baseline with `git archive HEAD`. It contained the proposed InsightFlow implementation files, `package.json`, this report, and only the two standalone InsightFlow integration tests. It did not contain `tests/integration/gated_bridge_regression.test.js` or the worktree-modified `tests/unit/bridge.test.js`. Required Node `node_modules` directories for Core, Sarathi, Bridge, Execution, Bucket, and InsightFlow were copied from the existing local installs so no package-registry request was needed.

In that clean code environment:

- `npm run test:integration` — 2 passed, 0 failed. It discovered the focused delivery test and standalone Core → Sarathi → Bridge → Execution runtime test.
- The tests did not import `tests/unit/bridge.test.js` or the mixed regression file. The mixed file was absent from the temporary checkout; the unit file present there was the committed baseline version.
- Runtime verification again observed the expected 10 lifecycle records, correlated IDs, 10 success logs/POSTs, outage and timeout non-blocking behavior, recovery, restart persistence, and zero retries.

To recreate the required service dependencies from tracked lockfiles in a fresh checkout before running `npm run test:integration`:

```powershell
npm ci --prefix services/core
npm ci --prefix services/sarathi
npm ci --prefix services/bridge
npm ci --prefix services/execution
npm ci --prefix services/bucket
npm ci --prefix services/insightflow
```

The `test:integration` script uses `--test-concurrency=1`. In the working tree it discovers the mixed regression file plus the two standalone InsightFlow tests and runs them serially, so they do not overlap under the package command. The standalone runtime test and mixed file both select ephemeral loopback ports. Running separate test processes concurrently could still race because ephemeral port selection briefly closes the reservation before a service binds; use the serial package command.

The pre-existing mixed `tests/integration/gated_bridge_regression.test.js` was restored to its earlier untracked contents and is not needed by the standalone runtime test. It remains a separate workstream artifact and should not be staged wholesale.
