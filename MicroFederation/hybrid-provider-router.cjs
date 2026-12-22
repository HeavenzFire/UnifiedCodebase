'use strict';

const { URL } = require('node:url');
const net = require('node:net');

const MODES = new Set(['local-only', 'hybrid']);
const ACTIONS = new Set(['inference', 'research', 'sync', 'artifact-fetch']);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DATA_CLASS = /^[a-z][a-z0-9._-]{0,63}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const DEFAULT_HIGH_IMPACT = new Set(['repo.merge', 'deploy', 'credential.write', 'network.expose', 'command.privileged']);

class HybridProviderPolicyError extends Error {
  constructor(code) {
    super(code);
    this.name = 'HybridProviderPolicyError';
    this.code = code;
  }
}

function normalizeClasses(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 32) {
    throw new HybridProviderPolicyError('data_classes_invalid');
  }
  const unique = [...new Set(values)];
  if (unique.some(value => typeof value !== 'string' || !DATA_CLASS.test(value))) {
    throw new HybridProviderPolicyError('data_classes_invalid');
  }
  return unique.sort();
}

function descriptorFor(providerDescriptors, providerId) {
  const value = providerDescriptors instanceof Map
    ? providerDescriptors.get(providerId)
    : providerDescriptors[providerId];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HybridProviderPolicyError('provider_descriptor_missing');
  }
  if (!['local', 'online'].includes(value.kind) ||
      typeof value.endpoint !== 'string' || value.endpoint.length > 2048) {
    throw new HybridProviderPolicyError('provider_descriptor_invalid');
  }
  let url;
  try { url = new URL(value.endpoint); }
  catch { throw new HybridProviderPolicyError('provider_endpoint_invalid'); }
  if (url.username || url.password || url.search || url.hash) {
    throw new HybridProviderPolicyError('provider_endpoint_unsafe');
  }
  if (value.kind === 'local') {
    if (!['http:', 'https:'].includes(url.protocol) || !LOOPBACK.has(url.hostname.toLowerCase())) {
      throw new HybridProviderPolicyError('local_provider_not_loopback');
    }
  } else {
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') ||
        net.isIP(host.replace(/^\[|\]$/g, ''))) {
      throw new HybridProviderPolicyError('online_provider_endpoint_invalid');
    }
  }
  return Object.freeze({
    kind: value.kind,
    endpoint: url.toString().replace(/\/$/, ''),
    hostname: url.hostname.toLowerCase()
  });
}

class HybridProviderRouter {
  constructor({
    providerRegistry,
    capabilityGate,
    approvalGate,
    providerDescriptors = {},
    onlineHostAllowlist = [],
    onlineDataClassAllowlist = [],
    adapters = {},
    audit,
    highImpactCapabilities = [...DEFAULT_HIGH_IMPACT],
    clock = () => Date.now()
  } = {}) {
    if (!providerRegistry || typeof providerRegistry.get !== 'function') throw new TypeError('providerRegistry.get is required');
    if (!capabilityGate || typeof capabilityGate.authorize !== 'function' || typeof capabilityGate.evaluate !== 'function') {
      throw new TypeError('capabilityGate.authorize and capabilityGate.evaluate are required');
    }
    if (!approvalGate || typeof approvalGate.verify !== 'function') throw new TypeError('approvalGate.verify is required');
    if (!Array.isArray(onlineHostAllowlist) || !Array.isArray(onlineDataClassAllowlist)) {
      throw new TypeError('online allowlists must be arrays');
    }
    if (typeof audit !== 'function' || typeof clock !== 'function') throw new TypeError('audit and clock functions are required');
    if (!Array.isArray(highImpactCapabilities)) throw new TypeError('highImpactCapabilities must be an array');
    this.providerRegistry = providerRegistry;
    this.capabilityGate = capabilityGate;
    this.approvalGate = approvalGate;
    this.providerDescriptors = providerDescriptors;
    this.onlineHostAllowlist = new Set(onlineHostAllowlist.map(x => String(x).toLowerCase()));
    this.onlineDataClassAllowlist = new Set(onlineDataClassAllowlist);
    this.adapters = new Map(Object.entries(adapters));
    this.audit = audit;
    this.highImpactCapabilities = new Set(highImpactCapabilities);
    this.clock = clock;
  }

  async dispatch({
    mode, providerId, taskId, agentId, grantId, capability,
    action = 'inference', subject = 'local-user', purpose,
    dataClasses, approval = null, payload
  } = {}) {
    let descriptor;
    let classes = [];
    let approvalVerified = false;
    let adapterStarted = false;
    const at = new Date(this.clock()).toISOString();

    try {
      if (!MODES.has(mode)) throw new HybridProviderPolicyError('mode_invalid');
      if (!ID.test(providerId || '') || !ID.test(taskId || '') ||
          !ID.test(agentId || '') || !ID.test(grantId || '')) {
        throw new HybridProviderPolicyError('request_identity_invalid');
      }
      if (typeof capability !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(capability)) {
        throw new HybridProviderPolicyError('capability_invalid');
      }
      if (!ACTIONS.has(action)) throw new HybridProviderPolicyError('action_invalid');
      if (typeof subject !== 'string' || !subject.trim() || subject.length > 128 ||
          typeof purpose !== 'string' || !purpose.trim() || purpose.length > 256) {
        throw new HybridProviderPolicyError('subject_or_purpose_invalid');
      }
      classes = normalizeClasses(dataClasses);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          (!Object.prototype.hasOwnProperty.call(payload, 'messages') &&
           !Object.prototype.hasOwnProperty.call(payload, 'input'))) {
        throw new HybridProviderPolicyError('payload_invalid');
      }

      const record = await this.providerRegistry.get(providerId);
      if (!record) throw new HybridProviderPolicyError('provider_not_registered');
      if (!Array.isArray(record.capabilities) || !record.capabilities.includes(capability)) {
        throw new HybridProviderPolicyError('provider_capability_missing');
      }
      descriptor = descriptorFor(this.providerDescriptors, providerId);
      if (descriptor.kind === 'local') {
        if (!['smoke-tested', 'capability-tested'].includes(record.status)) {
          throw new HybridProviderPolicyError('local_provider_not_smoke_tested');
        }
      } else {
        if (mode !== 'hybrid') throw new HybridProviderPolicyError('online_disabled_in_local_only_mode');
        if (record.status !== 'capability-tested') {
          throw new HybridProviderPolicyError('online_provider_not_capability_tested');
        }
        if (!this.onlineHostAllowlist.has(descriptor.hostname)) {
          throw new HybridProviderPolicyError('online_host_not_allowlisted');
        }
        if (classes.some(value => !this.onlineDataClassAllowlist.has(value))) {
          throw new HybridProviderPolicyError('online_data_class_not_allowlisted');
        }
      }

      const adapter = this.adapters.get(providerId);
      if (typeof adapter !== 'function') throw new HybridProviderPolicyError('provider_adapter_missing');

      const authorization = await this.capabilityGate.authorize({
        grantId, agentId, taskId, capability, action, now: this.clock()
      });
      if (!authorization || authorization.ok !== true) {
        throw new HybridProviderPolicyError('capability_denied');
      }

      const approvalRequired = descriptor.kind === 'online' || this.highImpactCapabilities.has(capability);
      if (approvalRequired) {
        const verified = await this.approvalGate.verify({
          approval, taskId, nodeId: providerId, action, subject
        });
        if (!verified || verified.ok !== true) {
          throw new HybridProviderPolicyError('human_approval_invalid');
        }
        approvalVerified = true;
      }

      const decision = await this.capabilityGate.evaluate({
        action, grantId, agentId, taskId, capability,
        humanApproval: approvalVerified
      }, { now: this.clock() });
      if (!decision || decision.allow !== true) {
        throw new HybridProviderPolicyError('capability_policy_denied');
      }

      await this.audit(Object.freeze({
        at, decision: 'allow', reason: 'provider_policy_passed',
        providerId, providerKind: descriptor.kind, destinationHost: descriptor.hostname,
        taskId, agentId, capability, action, subject, purpose,
        dataClasses: classes, approvalVerified
      }));

      adapterStarted = true;
      return await adapter(Object.freeze({
        endpoint: descriptor.endpoint,
        model: record.model,
        credentialEnv: record.credentialEnv || null,
        providerId,
        providerKind: descriptor.kind,
        payload
      }));
    } catch (error) {
      const policyError = error instanceof HybridProviderPolicyError
        ? error : new HybridProviderPolicyError('provider_dispatch_failed');
      try {
        await this.audit(Object.freeze({
          at, decision: adapterStarted ? 'error' : 'deny',
          reason: policyError.code,
          providerId: typeof providerId === 'string' ? providerId : 'unknown',
          providerKind: descriptor?.kind || 'unknown',
          destinationHost: descriptor?.hostname || 'unknown',
          taskId: typeof taskId === 'string' ? taskId : 'invalid',
          agentId: typeof agentId === 'string' ? agentId : 'invalid',
          capability: typeof capability === 'string' ? capability : 'invalid',
          action: typeof action === 'string' ? action : 'invalid',
          subject: typeof subject === 'string' ? subject : 'invalid',
          purpose: typeof purpose === 'string' ? purpose : 'invalid',
          dataClasses: classes,
          approvalVerified
        }));
      } catch {
        throw new HybridProviderPolicyError('audit_unavailable');
      }
      throw policyError;
    }
  }
}

function createGovernedHybridAdapter({ router, ledger } = {}) {
  if (!router || typeof router.dispatch !== 'function') {
    throw new TypeError('router.dispatch is required');
  }
  if (!ledger || typeof ledger.get !== 'function') {
    throw new TypeError('ledger.get is required');
  }
  return Object.freeze({
    async run({ taskId, prompt } = {}) {
      if (!ID.test(taskId || '') || typeof prompt !== 'string' || !prompt.trim()) {
        throw new HybridProviderPolicyError('governed_task_input_invalid');
      }
      const task = await ledger.get(taskId);
      const spec = task && task.metadata && task.metadata.hybridProvider;
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new HybridProviderPolicyError('task_hybrid_provider_policy_missing');
      }
      return router.dispatch({
        ...spec,
        taskId,
        payload: { messages: [{ role: 'user', content: prompt }] }
      });
    }
  });
}

module.exports = { HybridProviderRouter, HybridProviderPolicyError, normalizeClasses, createGovernedHybridAdapter };
