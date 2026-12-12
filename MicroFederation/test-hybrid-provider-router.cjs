'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { ProviderRegistry } = require('./provider-registry.cjs');
const { CapabilityStore } = require('./capability-store.cjs');
const { createApprovalGate, canonicalApprovalPayload } = require('./approval-gate.cjs');
const { HybridProviderRouter, createGovernedHybridAdapter } = require('./hybrid-provider-router.cjs');

const NOW = Date.parse('2026-12-11T18:00:00.000Z');
const FUTURE = NOW + 5 * 60 * 1000;
const PAYLOAD = { messages: [{ role: 'user', content: 'hello' }] };

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hf-hybrid-router-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const providerRegistry = await new ProviderRegistry(path.join(dir, 'providers.json')).open();
  const capabilityGate = await new CapabilityStore(path.join(dir, 'capabilities.json')).open();
  const pair = crypto.generateKeyPairSync('ed25519');
  const approvalGate = createApprovalGate({
    trustedIssuers: { 'human-review-board': pair.publicKey },
    clock: () => NOW
  });
  const events = [];
  const adapters = {
    'ollama-local': async request => ({ provider: 'local', request }),
    'cloud-main': async request => ({ provider: 'online', request }),
    ...(options.adapters || {})
  };
  const router = new HybridProviderRouter({
    providerRegistry,
    capabilityGate,
    approvalGate,
    providerDescriptors: {
      'ollama-local': { kind: 'local', endpoint: 'http://127.0.0.1:11434' },
      'cloud-main': { kind: 'online', endpoint: 'https://api.example-ai.com/v1' },
      ...(options.providerDescriptors || {})
    },
    onlineHostAllowlist: ['api.example-ai.com'],
    onlineDataClassAllowlist: ['user-prompt', 'public-context'],
    adapters,
    audit: options.audit || (async event => events.push(event)),
    clock: () => NOW
  });

  await providerRegistry.register({
    id: 'ollama-local', provider: 'ollama', model: 'qwen2.5:0.5b',
    capabilities: ['chat', 'local-inference']
  });
  await providerRegistry.transition('ollama-local', 'authenticated', { evidenceRef: 'local-health:1' });
  await providerRegistry.transition('ollama-local', 'smoke-tested', { evidenceRef: 'local-smoke:1' });

  await providerRegistry.register({
    id: 'cloud-main', provider: 'openai', model: 'example-model',
    capabilities: ['chat', 'online-inference'], credentialEnv: 'EXAMPLE_API_KEY'
  });
  await providerRegistry.transition('cloud-main', 'authenticated', { evidenceRef: 'credential-presence:1' });
  await providerRegistry.transition('cloud-main', 'smoke-tested', { evidenceRef: 'provider-smoke:1' });
  await providerRegistry.transition('cloud-main', 'capability-tested', { evidenceRef: 'provider-capability:1' });

  await capabilityGate.grant({
    grantId: 'grant-local', agentId: 'sophia-local', taskId: 'task-local',
    capabilities: ['local-inference'], expiresAt: FUTURE
  }, { now: NOW });
  await capabilityGate.grant({
    grantId: 'grant-online', agentId: 'sophia-local', taskId: 'task-online',
    capabilities: ['online-inference'], expiresAt: FUTURE
  }, { now: NOW });

  function makeApproval({ taskId = 'task-online', nodeId = 'cloud-main', action = 'inference', subject = 'local-user', nonce = 'nonce-online' } = {}) {
    const unsigned = {
      version: 1, issuer: 'human-review-board', approvedTaskId: taskId,
      approvedNodeId: nodeId, approvedAction: action, approvedSubject: subject,
      issuedAt: NOW, expiresAt: FUTURE, nonce
    };
    return {
      ...unsigned,
      signature: crypto.sign(null, Buffer.from(canonicalApprovalPayload(unsigned)), pair.privateKey).toString('base64url')
    };
  }

  return { router, providerRegistry, capabilityGate, approvalGate, events, makeApproval };
}

const localRequest = {
  mode: 'local-only', providerId: 'ollama-local', taskId: 'task-local',
  agentId: 'sophia-local', grantId: 'grant-local', capability: 'local-inference',
  action: 'inference', subject: 'local-user', purpose: 'offline-chat',
  dataClasses: ['local-memory'], payload: PAYLOAD
};
const onlineRequest = {
  mode: 'hybrid', providerId: 'cloud-main', taskId: 'task-online',
  agentId: 'sophia-local', grantId: 'grant-online', capability: 'online-inference',
  action: 'inference', subject: 'local-user', purpose: 'user-requested-answer',
  dataClasses: ['user-prompt'], payload: PAYLOAD
};

test('local provider dispatch works in local-only mode using the governed registry and capability store', async t => {
  const f = await fixture(t);
  const result = await f.router.dispatch(localRequest);
  assert.equal(result.provider, 'local');
  assert.equal(result.request.endpoint, 'http://127.0.0.1:11434');
  assert.equal(f.events[0].decision, 'allow');
  assert.equal(f.events[0].approvalVerified, false);
});

test('online provider is denied in local-only mode without invoking an adapter', async t => {
  let called = false;
  const f = await fixture(t, { adapters: { 'cloud-main': async () => { called = true; } } });
  await assert.rejects(f.router.dispatch({ ...onlineRequest, mode: 'local-only', approval: f.makeApproval() }),
    error => error.code === 'online_disabled_in_local_only_mode');
  assert.equal(called, false);
});

test('online dispatch requires capability-tested provider state and a matching signed approval', async t => {
  const f = await fixture(t);
  const record = await f.providerRegistry.get('cloud-main');
  await f.providerRegistry.transition('cloud-main', 'degraded', { reason: 'test state change' });
  await f.providerRegistry.transition('cloud-main', 'configured');
  await f.providerRegistry.transition('cloud-main', 'authenticated', { evidenceRef: 'credential-presence:2' });
  await f.providerRegistry.transition('cloud-main', 'smoke-tested', { evidenceRef: 'provider-smoke:2' });
  await assert.rejects(f.router.dispatch({ ...onlineRequest, approval: f.makeApproval() }),
    error => error.code === 'online_provider_not_capability_tested');
  assert.equal(record.status, 'capability-tested');
  assert.equal((await f.providerRegistry.get('cloud-main')).status, 'smoke-tested');
});

test('online provider dispatch succeeds only with scoped capability and one-time signed human approval', async t => {
  const f = await fixture(t);
  const result = await f.router.dispatch({ ...onlineRequest, approval: f.makeApproval() });
  assert.equal(result.provider, 'online');
  assert.equal(result.request.credentialEnv, 'EXAMPLE_API_KEY');
  assert.equal(result.request.payload, PAYLOAD);
  assert.equal(f.events[0].approvalVerified, true);
});

test('online dispatch requires signed approval for exact task, provider, action and subject', async t => {
  const f = await fixture(t);
  for (const approval of [
    f.makeApproval({ taskId: 'other-task', nonce: 'nonce-task' }),
    f.makeApproval({ nodeId: 'other-provider', nonce: 'nonce-node' }),
    f.makeApproval({ action: 'research', nonce: 'nonce-action' }),
    f.makeApproval({ subject: 'other-user', nonce: 'nonce-subject' })
  ]) {
    await assert.rejects(f.router.dispatch({ ...onlineRequest, approval }),
      error => error.code === 'human_approval_invalid');
  }
});
test('online dispatch is blocked for unapproved data classes and non-allowlisted endpoints', async t => {
  const f = await fixture(t);
  await assert.rejects(f.router.dispatch({
    ...onlineRequest, dataClasses: ['user-prompt', 'private-memory'], approval: f.makeApproval()
  }), error => error.code === 'online_data_class_not_allowlisted');

  const hostile = await fixture(t, {
    providerDescriptors: { 'cloud-main': { kind: 'online', endpoint: 'https://evil.example/v1' } }
  });
  await assert.rejects(hostile.router.dispatch({
    ...onlineRequest, approval: hostile.makeApproval()
  }), error => error.code === 'online_host_not_allowlisted');
});
test('missing or revoked capability grants block online dispatch before adapter invocation', async t => {
  let called = false;
  const f = await fixture(t, { adapters: { 'cloud-main': async () => { called = true; } } });
  await f.capabilityGate.revoke('grant-online', 'operator revoked', { now: NOW });
  await assert.rejects(f.router.dispatch({ ...onlineRequest, approval: f.makeApproval() }),
    error => error.code === 'capability_denied');
  assert.equal(called, false);
});

test('audit failure fails closed before an adapter can run', async t => {
  let called = false;
  const f = await fixture(t, {
    audit: async () => { throw new Error('disk unavailable'); },
    adapters: { 'ollama-local': async () => { called = true; } }
  });
  await assert.rejects(f.router.dispatch(localRequest), error => error.code === 'audit_unavailable');
  assert.equal(called, false);
});

test('adapter failures are recorded as errors and never trigger local fallback', async t => {
  let localCalled = false;
  const f = await fixture(t, {
    adapters: {
      'cloud-main': async () => { throw new Error('provider unavailable'); },
      'ollama-local': async () => { localCalled = true; return 'fallback'; }
    }
  });
  await assert.rejects(f.router.dispatch({ ...onlineRequest, approval: f.makeApproval() }),
    error => error.code === 'provider_dispatch_failed');
  assert.equal(localCalled, false);
  assert.equal(f.events.at(-1).decision, 'error');
});

test('audit records routing metadata but never prompt content or credential values', async t => {
  const f = await fixture(t);
  await f.router.dispatch({
    ...onlineRequest, approval: f.makeApproval(),
    payload: { messages: [{ role: 'user', content: 'PRIVATE_SENTINEL' }] }
  });
  const audit = JSON.stringify(f.events);
  assert.equal(audit.includes('PRIVATE_SENTINEL'), false);
  assert.equal(audit.includes('EXAMPLE_API_KEY'), false);
});


test('online approval nonce cannot be replayed', async t => {
  const f = await fixture(t);
  const approval = f.makeApproval({ nonce: 'nonce-one-time' });
  await f.router.dispatch({ ...onlineRequest, approval });
  await assert.rejects(f.router.dispatch({ ...onlineRequest, approval }),
    error => error.code === 'human_approval_invalid');
});

test('local provider endpoint cannot point to a LAN or public address', async t => {
  const f = await fixture(t, {
    providerDescriptors: { 'ollama-local': { kind: 'local', endpoint: 'http://192.168.1.25:11434' } }
  });
  await assert.rejects(f.router.dispatch(localRequest),
    error => error.code === 'local_provider_not_loopback');
});

test('governed-runtime adapter loads provider policy from the durable task metadata', async t => {
  const f = await fixture(t);
  const task = {
    id: 'task-local',
    metadata: {
      hybridProvider: {
        mode: 'local-only', providerId: 'ollama-local',
        agentId: 'sophia-local', grantId: 'grant-local',
        capability: 'local-inference', action: 'inference',
        subject: 'local-user', purpose: 'governed-offline-task',
        dataClasses: ['local-memory']
      }
    }
  };
  const adapter = createGovernedHybridAdapter({
    router: f.router,
    ledger: { get: async id => id === task.id ? task : null }
  });
  const result = await adapter.run({ taskId: task.id, role: 'worker', prompt: 'run this approved task' });
  assert.equal(result.provider, 'local');
  assert.equal(result.request.payload.messages[0].content, 'run this approved task');
});

test('governed-runtime adapter fails closed when task metadata lacks a provider policy', async t => {
  const f = await fixture(t);
  const adapter = createGovernedHybridAdapter({
    router: f.router,
    ledger: { get: async () => ({ id: 'task-local', metadata: {} }) }
  });
  await assert.rejects(adapter.run({ taskId: 'task-local', prompt: 'do not route without a policy' }),
    error => error.code === 'task_hybrid_provider_policy_missing');
});

test('provider registry records environment variable names, never credential values', async t => {
  const f = await fixture(t);
  const record = await f.providerRegistry.get('cloud-main');
  assert.equal(record.credentialEnv, 'EXAMPLE_API_KEY');
  assert.equal(JSON.stringify(record).includes('secret-value'), false);
});
