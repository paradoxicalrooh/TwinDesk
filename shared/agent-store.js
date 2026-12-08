// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Persistent store for AI agents (ported from NectarLink's core/nectarlink-actions/src/store.rs):
// tokens (hashed in agents.json, raw in <name>.token), scope presets, per-device allowlists,
// "Always allow" approvals, and the activity ring buffer.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SCOPES, presetReadOnly, presetEveryday } = require('./agent-def.js');

const MAX_ACTIVITY = 200;
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,39}$/;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function normalizeGrants(grants) {
  if (!Array.isArray(grants)) return presetReadOnly();
  const out = [];
  const seen = new Set();
  for (const g of grants) {
    if (!g || !SCOPES.includes(g.scope)) continue;
    const access = g.access === 'write' ? 'write' : 'read';
    const key = `${g.scope}:${access}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ scope: g.scope, access });
  }
  return out;
}

class AgentStore {
  constructor(userDataDir) {
    this.dir = path.join(userDataDir, 'agents');
    this.file = path.join(this.dir, 'agents.json');
    this.serverFile = path.join(this.dir, 'server.json');
    this.state = {
      enabled: false,
      readOnly: false,
      clients: {},
      activity: [],
    };
    this._load();
  }

  _ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.state.enabled = raw.enabled === true;
        this.state.readOnly = raw.readOnly === true;
        if (raw.clients && typeof raw.clients === 'object') this.state.clients = raw.clients;
        if (Array.isArray(raw.activity)) this.state.activity = raw.activity.slice(0, MAX_ACTIVITY);
      }
    } catch (_) { /* fresh store */ }
  }

  _save() {
    this._ensureDir();
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get enabled() { return this.state.enabled; }
  get readOnly() { return this.state.readOnly; }

  setEnabled(on) {
    this.state.enabled = !!on;
    this._save();
  }

  setReadOnly(on) {
    this.state.readOnly = !!on;
    this._save();
  }

  writeServerInfo(port) {
    if (!port) return this.removeServerInfo();
    this._ensureDir();
    const data = { url: `http://127.0.0.1:${port}/v2/`, port };
    fs.writeFileSync(this.serverFile, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(this.serverFile, 0o600); } catch (_) {}
  }

  removeServerInfo() {
    try { fs.rmSync(this.serverFile, { force: true }); } catch (_) {}
  }

  listClients() {
    return Object.values(this.state.clients).map((c) => ({
      id: c.id,
      name: c.name,
      preset: c.preset || 'custom',
      grants: c.grants || [],
      devices: c.devices || null,
      paused: !!c.paused,
      alwaysAllow: c.alwaysAllow || [],
      createdAt: c.createdAt || 0,
      lastUsedAt: c.lastUsedAt || 0,
      hasTokenFile: fs.existsSync(path.join(this.dir, `${c.name}.token`)),
    }));
  }

  addClient({ name, preset = 'read_only', grants = null, devices = null }) {
    const clean = String(name || '').trim();
    if (!NAME_RE.test(clean)) throw new Error('Agent name must be 1–40 letters, digits, or hyphens.');
    if (Object.values(this.state.clients).some((c) => c.name.toLowerCase() === clean.toLowerCase())) {
      throw new Error(`An agent named "${clean}" already exists.`);
    }
    const resolvedGrants = preset === 'everyday' ? presetEveryday()
      : preset === 'read_only' ? presetReadOnly()
        : normalizeGrants(grants);
    const token = crypto.randomBytes(24).toString('hex');
    const id = crypto.randomBytes(8).toString('hex');
    const client = {
      id,
      name: clean,
      tokenHash: hashToken(token),
      preset: preset === 'everyday' || preset === 'read_only' ? preset : 'custom',
      grants: resolvedGrants,
      devices: Array.isArray(devices) ? devices.map(String) : null,
      paused: false,
      alwaysAllow: [],
      createdAt: Date.now(),
    };
    this.state.clients[id] = client;
    this._save();
    this._writeTokenFile(clean, token);
    return { client: this._publicClient(client), token };
  }

  _writeTokenFile(name, token) {
    this._ensureDir();
    const tf = path.join(this.dir, `${name}.token`);
    fs.writeFileSync(tf, token + '\n', { mode: 0o600 });
    try { fs.chmodSync(tf, 0o600); } catch (_) {}
  }

  updateClient(id, patch) {
    const c = this.state.clients[id];
    if (!c) return null;
    if (typeof patch.paused === 'boolean') c.paused = patch.paused;
    if (patch.preset === 'read_only') {
      c.preset = 'read_only';
      c.grants = presetReadOnly();
    } else if (patch.preset === 'everyday') {
      c.preset = 'everyday';
      c.grants = presetEveryday();
    } else if (Array.isArray(patch.grants)) {
      c.preset = 'custom';
      c.grants = normalizeGrants(patch.grants);
    }
    if (patch.devices === null || Array.isArray(patch.devices)) {
      c.devices = patch.devices === null ? null : patch.devices.map(String);
    }
    if (Array.isArray(patch.alwaysAllow)) {
      c.alwaysAllow = patch.alwaysAllow.map(String);
    }
    this._save();
    return this._publicClient(c);
  }

  rotateToken(id) {
    const c = this.state.clients[id];
    if (!c) return null;
    const token = crypto.randomBytes(24).toString('hex');
    c.tokenHash = hashToken(token);
    this._save();
    this._writeTokenFile(c.name, token);
    return token;
  }

  removeClient(id) {
    const c = this.state.clients[id];
    if (!c) return false;
    delete this.state.clients[id];
    this._save();
    try { fs.rmSync(path.join(this.dir, `${c.name}.token`), { force: true }); } catch (_) {}
    return true;
  }

  markAlwaysAllow(clientId, actionId) {
    const c = this.state.clients[clientId];
    if (!c) return;
    if (!Array.isArray(c.alwaysAllow)) c.alwaysAllow = [];
    if (!c.alwaysAllow.includes(actionId)) {
      c.alwaysAllow.push(actionId);
      this._save();
    }
  }

  findByToken(token) {
    if (typeof token !== 'string' || !token) return null;
    const candidate = Buffer.from(hashToken(token), 'hex');
    for (const c of Object.values(this.state.clients)) {
      try {
        const stored = Buffer.from(c.tokenHash, 'hex');
        if (stored.length === candidate.length && crypto.timingSafeEqual(stored, candidate)) {
          return c;
        }
      } catch (_) {}
    }
    return null;
  }

  recordActivity(entry) {
    if (entry.clientId && this.state.clients[entry.clientId]) {
      this.state.clients[entry.clientId].lastUsedAt = Date.now();
    }
    this.state.activity.unshift({
      at: Date.now(),
      clientId: entry.clientId || '',
      clientName: entry.clientName || '',
      channel: entry.channel || 'http',
      action: entry.action || '',
      device: entry.device || '',
      ok: !!entry.ok,
      code: entry.code || (entry.ok ? 'OK' : 'ERROR'),
      ms: entry.ms || 0,
    });
    if (this.state.activity.length > MAX_ACTIVITY) {
      this.state.activity.length = MAX_ACTIVITY;
    }
    this._save();
  }

  recentActivity(limit = 50) {
    return this.state.activity.slice(0, Math.max(1, Math.min(200, limit)));
  }

  clearActivity() {
    this.state.activity = [];
    this._save();
  }

  _publicClient(c) {
    return {
      id: c.id,
      name: c.name,
      preset: c.preset,
      grants: c.grants,
      devices: c.devices,
      paused: !!c.paused,
      alwaysAllow: c.alwaysAllow || [],
      createdAt: c.createdAt,
    };
  }
}

module.exports = { AgentStore };
