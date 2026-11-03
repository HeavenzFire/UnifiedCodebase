# HeavenzFire MicroFederation

**Status:** repository-tracked orchestration and evidence prototype. GitHub source and automated tests are verifiable here; the live Windows/Termux runtime must be verified on its host and is not inferred from repository state.

## Architecture

- One root conductor routes a bounded task to configured micro-sandboxes.
- Each sandbox dispatches four logical roles concurrently: conductor, builder, verifier, reviewer.
- Ternary role decisions: `+1` approve, `0` abstain, `-1` reject. Any rejection vetoes acceptance; approval requires quorum; otherwise defer.
- Root acceptance requires every sandbox to approve, stable builder-artifact hashes to agree, independent receipt verification, and any declared supported task acceptance contract to pass. Incorrect or unsupported declared contracts quarantine the task.
- Task envelopes support HMAC-SHA256 signatures, expiry, issuer allowlists, and replay rejection.
- Shared service prototypes cover capability scoping, expiry/revocation, high-impact human approval, append-only JSONL evidence, hash-chained audit events, content-addressed artifacts, bounded scheduling, and health reporting.
- The provider registry persists provider/model declarations and lifecycle evidence without accepting or storing credential values.

## Run the local tests (Windows PowerShell 5.1)

```powershell
Set-Location C:\Users\rucke\HeavenzFire\UnifiedField\MicroFederation
node .\test-micro-federation.cjs
node .\test-federation-services.cjs
node --test .\test-provider-registry.cjs
.\verify-provider-registry.ps1
node --test .\test-task-ledger.cjs
node --test .\test-ledger-orchestrator-worker.cjs
node --test .\test-capability-store.cjs
node --test .\semantic-acceptance.test.cjs
```

## Run a live two-sandbox acceptance

```powershell
node .\run-live-two-sandbox.cjs
```

This submits eight real model-backed tasks through the existing loopback orchestrator. Both sandbox task graphs run concurrently, but the adapter serializes inference because the current orchestrator only admits one active task. The roles share one model; they are not four independent AI instances. The live test uses exact expected response tokens, so it proves routing/execution/evidence plumbing, not broad reasoning quality.

## Evidence files

- `live-multisandbox-receipt.json`: latest live run, signed-envelope verification, both sandbox traces, model responses, root decision, artifact digest, and audit-chain result.
- `federation-audit.jsonl`: append-only JSONL audit events from live runs; each run has its own hash chain.
- `federation-receipts.jsonl`: compact per-run receipts, including the earlier quarantined run.
- `live-orchestrator-acceptance.json`: four sequential live model task results.
- `live-agent-acceptance.json` and `live-single-agent-evidence.json`: failed `/ask`-endpoint acceptance attempts; retained as counterevidence.

## Provider registry and rollback

`provider-registry.cjs` persists provider/model declarations, capability labels, lifecycle states, and evidence references. Supported states are `configured`, `authenticated`, `smoke-tested`, `capability-tested`, `degraded`, and `disabled`. Credential configuration stores only an environment-variable name such as `GEMINI_API_KEY`; raw API-key values are rejected and never persisted. A provider remains `configured` until a separate credential check and provider-specific smoke test produce evidence. No Gemini, Mistral, Qwen Cloud, Meta, Monica, or Merlin live connection is claimed by this registry.

Run `node --test .\test-provider-registry.cjs` and `.\verify-provider-registry.ps1`. The PowerShell 5.1 verifier checks for Node.js 18+, syntax-checks the registry module, and runs the registry test suite.

Before changing a live registry file, stop the process that writes it and make a timestamped backup **outside the repository**. Example PowerShell 5.1 commands (set the path to the actual registry file used by the running instance):

```powershell
$RegistryPath = 'C:\path\to\providers.json'
$BackupPath = "$RegistryPath.$(Get-Date -Format yyyyMMddHHmmss).bak"
Copy-Item -LiteralPath $RegistryPath -Destination $BackupPath
Get-Content -LiteralPath $BackupPath -Raw | ConvertFrom-Json | Out-Null
```

To roll back, stop the writer, restore the chosen backup, verify that it parses, then restart the service. Do not commit registry data containing secrets; the module is designed to store environment-variable names rather than credential values.

## Durable task ledger and orchestrator bridge

`task-ledger.cjs` is an opt-in persistence primitive for the existing orchestrator, not a replacement runtime or an automatic worker launcher. It supports:
- `queued → claimed → running → succeeded/failed/cancelled` task lifecycle.
- Atomic JSON-file replacement, restart recovery, idempotent task creation, evidence references, and auditable transition events.
- Exclusive claims within one ledger instance, worker ownership checks, expiring leases, lease reclamation, and bounded retries (1–10 attempts).
- Strict task input fields; arbitrary credential fields such as `apiKey` are rejected.
- Explicit cancellation and status/attempt statistics.

`ledger-orchestrator-worker.cjs` is a small opt-in bridge to the existing `LiveOrchestratorAdapter` contract. A caller supplies the existing ledger and adapter; `runOnce()` claims one task, passes its prompt/role to the adapter, and persists either the result or a bounded retry/failure. It times out adapter work before lease expiry and reports lease loss explicitly. It does not start automatically, modify the existing live runner, or bypass the policy/approval boundary.

The task ledger serializes writes within one Node.js process. It is **not** a multi-process or distributed lock/queue, and must not be shared concurrently by independent processes until cross-process coordination is implemented.

## Durable capability and policy store

`capability-store.cjs` persists scoped grants and revocations with atomic JSON replacement. It checks agent identity, optional task scope, capability membership, and expiry. High-impact capabilities (`repo.merge`, `deploy`, `credential.write`, `network.expose`, and `command.privileged`) require explicit `humanApproval: true` at evaluation time. Grant inputs reject undeclared fields such as raw API keys.

Grant, revocation, and policy-evaluation events are hash-chained. On restart, the store verifies the chain and checks that persisted grant state matches the event history. This detects accidental or unsophisticated edits, but is not a signed or externally anchored audit system. Writes are serialized within one Node.js process only. The component is opt-in and is not wired into the live instance by default; production integration must source approval from the trusted control plane, not from an untrusted agent payload.

Run `node --test .\test-capability-store.cjs` to verify restart persistence, revocation, scoped authorization, human-approval enforcement, credential-field rejection, and audit integrity.

## Security and production boundaries

- The live acceptance generates a per-run signing key in process memory. It is intentionally not persisted; this demonstrates signature validation but is **not** a production identity/key-management design.
- Audit log append mode is append-only by application behavior, not tamper-proof against a host administrator. Production needs OS-enforced ACLs, protected signing keys, and remote or WORM-backed anchoring.
- The original capability registry, policy engine, artifact store, and health monitor remain in-memory prototypes.
- Local model requests are restricted to the existing `/task` API. The failed `/ask` tests show the agent endpoint did not survive four concurrent requests; do not use that endpoint as a parallel worker pool until its failure mode is fixed.
- No Gemini, Mistral, Qwen Cloud, Meta, Monica, or Merlin live connection is claimed without provider-specific credentials and successful smoke-test evidence.
- No remote GitHub mutations, commits, merges, or deployments are performed by these scripts.

## Next integration milestones

1. Integrate task and capability persistence through a single supervised local service with single-writer ownership and graceful shutdown.
2. Persist artifact metadata and policy decisions with the same recovery/evidence contract.
3. Add independent model/tool adapters per sandbox and isolate their resource budgets.
4. Resolve the current `/ask` concurrent 502 behavior and measure safe parallel inference capacity.
5. Add live provider smoke tests only after authorized credentials are configured.

## Pixel Mesh and nonlinear workflow engine (v0.1)

The additive `pixel-mesh.cjs` module provides a bounded in-process peer registry, heartbeat freshness, capability-aware worker selection, and weighted shortest-path routing across explicit peer links. It does not open sockets, discover arbitrary devices, or claim a distributed transport; adapters must supply authenticated peer registration and messaging.

The `nonlinear-workflow.cjs` module executes dependency graphs with parallel fan-out, join nodes, caller-defined branch predicates, cycle detection, bounded concurrency, and an auditable event trace. It is a workflow executor, not a probability-control mechanism: candidate scoring and branch selection must be grounded in measured outcomes and caller-provided policies.

Run the focused tests:

```powershell
node --test .\test-pixel-mesh.cjs .\test-nonlinear-workflow.cjs
```

Both modules are additive and opt-in. They do not replace the durable task ledger, approval adapter, or live model runtime. Production multi-device operation still requires authenticated transport, cross-process leases, durable peer identity, and externalized audit anchoring.

## Unified Field composition layer

`unified-field-fabric.cjs` composes the durable `TaskLedger`, `PixelMesh` peer registry, nonlinear DAG executor, and caller-supplied worker adapters. `submit()` persists a workflow as a ledger task; `runOne()` claims it under a coordinator identity, dispatches each DAG node only to a live peer advertising the required capability, enforces each peer's declared local concurrency capacity, and persists the complete workflow result plus an evidence reference. Worker adapters are injected explicitly; no remote transport or model credential is fabricated.

Run all new integration tests:

```powershell
node --test .\test-pixel-mesh.cjs .\test-nonlinear-workflow.cjs .\test-unified-field-fabric.cjs
```
