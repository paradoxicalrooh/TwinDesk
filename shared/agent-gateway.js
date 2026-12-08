// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// The agent security gateway (ported from NectarLink's core/nectarlink-actions/src/gateway.rs):
// checks enabled -> token -> paused -> action -> scope -> read_only -> device -> rate limit ->
// user confirmation -> handler -> activity log. Also hosts EventLog for events.wait.
'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { findAction, ACTIONS, SCOPE_TO_CONSENT } = require('./agent-def.js');

const CONFIRM_WAIT_MS = 45000;
const CONFIRM_EXPIRES_MS = 120000;
const RUN_TIMEOUT_MS = 60000;
const DENIAL_WINDOW_MS = 600000;
const DENIALS_TO_PAUSE = 3;
const MAX_EVENTS = 500;

const RATE_LIMITS = {
  read: { max: 120, windowMs: 60000 },
  write: { max: 30, windowMs: 60000 },
  sensitive: { max: 10, windowMs: 60000 },
};

function err(code, message, opts = {}) {
  return {
    ok: false,
    error: {
      code,
      message,
      retryable: !!opts.retryable,
      ...(opts.user_action ? { user_action: opts.user_action } : {}),
      ...(opts.details ? { details: opts.details } : {}),
    },
  };
}

class EventLog extends EventEmitter {
  constructor() {
    super();
    this.seq = 0;
    this.items = [];
  }

  push(kind, deviceId = null, data = {}) {
    const ev = { seq: ++this.seq, at: Date.now(), kind, ...(deviceId ? { device: deviceId } : {}), data };
    this.items.push(ev);
    if (this.items.length > MAX_EVENTS) this.items.shift();
    this.emit('event', ev);
    return ev;
  }

  async wait({ since = null, waitS = 25, kinds = null, filter = () => true } = {}) {
    const startSeq = Number.isInteger(since) ? since : this.seq;
    const kindSet = Array.isArray(kinds) && kinds.length ? new Set(kinds.map(String)) : null;
    const match = (ev) => ev.seq > startSeq && (!kindSet || kindSet.has(ev.kind)) && filter(ev);

    const oldest = this.items.length ? this.items[0].seq : this.seq + 1;
    const missedSome = Number.isInteger(since) && since + 1 < oldest;

    const existing = this.items.filter(match);
    if (existing.length || waitS <= 0) {
      return { events: existing, next_since: existing.length ? existing[existing.length - 1].seq : this.seq, missed_some: missedSome };
    }

    const ms = Math.max(0, Math.min(50, Number(waitS) || 0)) * 1000;
    return new Promise((resolve) => {
      let done = false;
      const finish = (evs) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.removeListener('event', onEv);
        resolve({ events: evs, next_since: evs.length ? evs[evs.length - 1].seq : this.seq, missed_some: missedSome });
      };
      const onEv = (ev) => { if (match(ev)) finish([ev]); };
      const timer = setTimeout(() => finish([]), ms);
      if (timer.unref) timer.unref();
      this.on('event', onEv);
    });
  }
}

class RateLimiter {
  constructor() {
    this.buckets = new Map();
  }

  check(clientId, rateClass) {
    const cfg = RATE_LIMITS[rateClass] || RATE_LIMITS.read;
    const key = `${clientId}:${rateClass}`;
    const now = Date.now();
    let arr = this.buckets.get(key) || [];
    arr = arr.filter((t) => now - t < cfg.windowMs);
    if (arr.length >= cfg.max) {
      this.buckets.set(key, arr);
      const retryAfterMs = Math.max(500, cfg.windowMs - (now - arr[0]));
      return { ok: false, retryAfterMs };
    }
    arr.push(now);
    this.buckets.set(key, arr);
    return { ok: true };
  }
}

function holdsGrant(client, scope, access) {
  const grants = client.grants || [];
  return grants.some((g) => g.scope === scope && (g.access === access || g.access === 'write'));
}

class AgentGateway {
  constructor({ store, host, handlers }) {
    this.store = store;
    this.host = host; // { listDevices(), deviceConsent(id, feature, dir), confirm(req), ... }
    this.handlers = handlers || {};
    this.events = new EventLog();
    this.limits = new RateLimiter();
    this.pending = new Map(); // confirmationId -> { clientId, actionId, argsHash, resolveWaiters, decision, expiresAt }
    this.denials = new Map(); // clientId -> [timestamps]
  }

  authenticate(token) {
    if (!this.store.enabled) {
      return { error: err('AGENT_ACCESS_OFF', 'AI agent access is turned off in TwinDesk.', { user_action: 'Open TwinDesk › Settings › AI agents and turn on AI agent access.' }) };
    }
    const client = this.store.findByToken(token);
    if (!client) {
      return { error: err('UNAUTHENTICATED', 'Unknown or revoked agent token.', { user_action: 'Check the agent in TwinDesk › Settings › AI agents.' }) };
    }
    if (client.paused) {
      return { error: err('CLIENT_PAUSED', `Agent "${client.name}" is paused.`, { user_action: 'Resume the agent in TwinDesk › Settings › AI agents.' }) };
    }
    return { client };
  }

  actionsForClient(client) {
    return ACTIONS.filter((a) => {
      if (!holdsGrant(client, a.scope, a.access)) return false;
      if (this.store.readOnly && a.access === 'write') return false;
      return typeof this.handlers[a.id] === 'function';
    }).map((a) => ({
      id: a.id,
      tool: a.tool,
      title: a.title,
      description: a.description,
      toolset: a.toolset,
      scope: a.scope,
      access: a.access,
      risk: a.risk,
      confirm: a.confirm,
      read_only: a.access === 'read',
      destructive: a.risk === 'high',
      idempotent: a.idempotent,
      open_world: a.openWorld,
      input_schema: a.inputSchema,
    }));
  }

  statusForClient(client) {
    return {
      version: this.host.version ? this.host.version() : '3.3.4',
      agent: client.name,
      read_only: this.store.readOnly,
      grants: client.grants,
      devices: client.devices,
    };
  }

  _resolveDevice(client, def, args) {
    if (def.target === 'none') return { device: null };
    const devices = this.host.listDevices();
    const raw = args && typeof args.device === 'string' ? args.device.trim() : '';
    let dev = null;
    if (!raw) {
      if (def.target === 'optional_device') return { device: null };
      const connected = devices.filter((d) => d.connected);
      if (connected.length === 1) dev = connected[0];
      else if (devices.length === 1) dev = devices[0];
      else if (connected.length === 0) {
        return { error: err('DEVICE_OFFLINE', 'No connected device is available.', { retryable: true }) };
      } else {
        return { error: err('DEVICE_AMBIGUOUS', 'Multiple devices are connected; pass `device` (from devices_list).') };
      }
    } else {
      const lower = raw.toLowerCase();
      dev = devices.find((d) => d.id === raw || (d.name && d.name.toLowerCase() === lower));
      if (!dev) return { error: err('DEVICE_NOT_FOUND', `No paired device matching "${raw}".`) };
    }
    if (Array.isArray(client.devices) && !client.devices.includes(dev.id)) {
      return { error: err('DEVICE_NOT_ALLOWED', `Agent "${client.name}" is not allowed to use ${dev.name}.`, { user_action: 'Allow this device for the agent in TwinDesk › Settings › AI agents.' }) };
    }
    if (!dev.connected && def.id !== 'pc.wake' && def.id !== 'device.get') {
      return { error: err('DEVICE_OFFLINE', `${dev.name} is not connected right now.`, { retryable: true }) };
    }
    const consentFeat = SCOPE_TO_CONSENT[def.scope];
    if (consentFeat && this.host.deviceConsent) {
      const dir = def.access === 'write' ? 'out' : 'in';
      if (!this.host.deviceConsent(dev.id, consentFeat, dir)) {
        return { error: err('DENIED', `${consentFeat} is turned off for ${dev.name} in TwinDesk.`, { user_action: `Enable ${consentFeat} for ${dev.name} in TwinDesk.` }) };
      }
    }
    return { device: dev };
  }

  async _confirm(client, def, device, args, confirmationId) {
    if (def.confirm === 'never') return { ok: true };
    if (def.confirm === 'first_use' && Array.isArray(client.alwaysAllow) && client.alwaysAllow.includes(def.id)) {
      return { ok: true };
    }
    const argsHash = crypto.createHash('sha256').update(JSON.stringify(args || {})).digest('hex');

    if (confirmationId) {
      const p = this.pending.get(confirmationId);
      if (!p || p.clientId !== client.id || p.actionId !== def.id || p.argsHash !== argsHash || p.expiresAt < Date.now()) {
        return { error: err('CONFIRM_TIMEOUT', 'That confirmation request expired or did not match.') };
      }
      if (p.decision) return this._applyDecision(client, def, p.decision);
      return await this._waitPending(client, def, p);
    }

    const cid = crypto.randomBytes(12).toString('hex');
    const pending = {
      id: cid,
      clientId: client.id,
      actionId: def.id,
      argsHash,
      decision: null,
      waiters: [],
      expiresAt: Date.now() + CONFIRM_EXPIRES_MS,
    };
    this.pending.set(cid, pending);
    const cleanup = setTimeout(() => this.pending.delete(cid), CONFIRM_EXPIRES_MS + 1000);
    if (cleanup.unref) cleanup.unref();

    this.host.requestConfirm({
      id: cid,
      agent: client.name,
      action: def.id,
      title: def.title,
      device: device ? device.name : null,
      allowAlways: def.confirm === 'first_use',
      args: args || {},
      expiresAt: pending.expiresAt,
    }, (decision) => {
      pending.decision = decision;
      for (const w of pending.waiters.splice(0)) w(decision);
    });

    return await this._waitPending(client, def, pending);
  }

  async _waitPending(client, def, pending) {
    if (pending.decision) return this._applyDecision(client, def, pending.decision);
    const decision = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), CONFIRM_WAIT_MS);
      if (timer.unref) timer.unref();
      pending.waiters.push((d) => { clearTimeout(timer); resolve(d); });
    });
    if (!decision) {
      return {
        error: err('CONFIRMATION_PENDING', 'Waiting for the user to approve this in the TwinDesk window.', {
          retryable: true,
          details: { confirmation_id: pending.id },
        }),
      };
    }
    return this._applyDecision(client, def, decision);
  }

  _applyDecision(client, def, decision) {
    if (decision === 'allow_always') {
      this.store.markAlwaysAllow(client.id, def.id);
      return { ok: true };
    }
    if (decision === 'allow') return { ok: true };
    // Denied: track denials and auto-pause after 3 denials in 10 minutes.
    const now = Date.now();
    const list = (this.denials.get(client.id) || []).filter((t) => now - t < DENIAL_WINDOW_MS);
    list.push(now);
    this.denials.set(client.id, list);
    if (list.length >= DENIALS_TO_PAUSE) {
      this.store.updateClient(client.id, { paused: true });
    }
    return { error: err('CONFIRM_DENIED', 'The user declined this action in TwinDesk. Stop and do not retry or rephrase.') };
  }

  async invoke({ token, channel = 'http', actionId, args = {}, confirmationId = null }) {
    const start = Date.now();
    let client = null;
    let deviceName = '';
    const finish = (res) => {
      if (client) {
        this.store.recordActivity({
          clientId: client.id,
          clientName: client.name,
          channel,
          action: actionId,
          device: deviceName,
          ok: !!res.ok,
          code: res.ok ? 'OK' : (res.error && res.error.code) || 'ERROR',
          ms: Date.now() - start,
        });
      }
      return res;
    };

    const auth = this.authenticate(token);
    if (auth.error) return auth.error;
    client = auth.client;

    const def = findAction(actionId);
    const handler = def && this.handlers[def.id];
    if (!def || !handler) {
      return finish(err('UNKNOWN_ACTION', `Unknown action "${actionId}".`));
    }
    if (!holdsGrant(client, def.scope, def.access)) {
      return finish(err('SCOPE_DENIED', `Agent "${client.name}" does not have ${def.scope}:${def.access}.`, {
        user_action: `Grant ${def.scope}:${def.access} to "${client.name}" in TwinDesk › Settings › AI agents.`,
      }));
    }
    if (this.store.readOnly && def.access === 'write') {
      return finish(err('READ_ONLY', 'AI agents are currently in Read-only mode in TwinDesk.', {
        user_action: 'Turn off Read-only mode in TwinDesk › Settings › AI agents.',
      }));
    }

    const devRes = this._resolveDevice(client, def, args);
    if (devRes.error) return finish(devRes.error);
    const device = devRes.device;
    if (device) deviceName = device.name;

    const rate = this.limits.check(client.id, def.rate);
    if (!rate.ok) {
      return finish(err('RATE_LIMITED', 'Too many requests; slow down.', {
        retryable: true,
        details: { retry_after_ms: rate.retryAfterMs },
      }));
    }

    const conf = await this._confirm(client, def, device, args, confirmationId);
    if (conf.error) return finish(conf.error);

    const ctx = {
      client,
      device,
      showCodes: holdsGrant(client, 'notifications.sensitive', 'read'),
      events: this.events,
      gateway: this,
    };

    try {
      const result = await Promise.race([
        Promise.resolve(handler(args || {}, ctx)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Action timed out')), RUN_TIMEOUT_MS)),
      ]);
      return finish({ ok: true, result: result === undefined ? {} : result });
    } catch (e) {
      const code = e && e.code ? e.code : 'UNSUPPORTED';
      return finish(err(code, (e && e.message) || String(e), { retryable: code === 'DEVICE_OFFLINE' }));
    }
  }
}

module.exports = { AgentGateway, EventLog, err };
