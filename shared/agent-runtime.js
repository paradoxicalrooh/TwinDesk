// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Shared desktop runtime wiring for AgentStore + AgentGateway + confirmation callbacks,
// used by windows/mesh/main.js and linux/mesh/main.js without duplicating logic.
'use strict';

const path = require('path');
const { AgentStore } = require('./agent-store.js');
const { AgentGateway } = require('./agent-gateway.js');
const { createAgentHandlers } = require('./agent-handlers.js');

function createAgentRuntime({ userDataDir, version, hub, singlePeer, consent, notifs, chats, devctl, phoneHub, clipboard, fileDrop, taskAlerts, wake, deck, pcLock, sendConfirm, onChange }) {
  const store = new AgentStore(userDataDir);
  const confirmCallbacks = new Map();

  const host = {
    version: () => version || '3.3.4',
    listDevices: () => {
      if (hub && hub.mesh) {
        return hub.mesh.known().map((k) => {
          const s = hub.sessions.get(k.id);
          return {
            id: k.id,
            name: (s && s.displayName()) || k.name || k.id,
            os: (s && s.os) || k.os || 'unknown',
            connected: !!(s && s.connected),
            transport: s && s.transport ? s.transport : null,
            battery: s && s.phoneInfo ? s.phoneInfo.battery : null,
            charging: s && s.phoneInfo ? s.phoneInfo.charging : null,
          };
        });
      }
      if (singlePeer) {
        const p = singlePeer();
        return p ? (Array.isArray(p) ? p : [p]) : [];
      }
      return [];
    },
    deviceConsent: (id, feature, dir) => {
      if (!consent) return true;
      return consent.get(id, feature, dir);
    },
    requestConfirm: (req, cb) => {
      confirmCallbacks.set(req.id, cb);
      const timer = setTimeout(() => confirmCallbacks.delete(req.id), 130000);
      if (timer.unref) timer.unref();
      if (sendConfirm) sendConfirm(req);
    },
  };

  const bridge = {
    listDevices: host.listDevices,
    deviceFeatures: (id) => {
      const s = hub && hub.sessions.get(id);
      return {
        connected: !!(s && s.connected),
        os: (s && s.os) || 'unknown',
        notifs: consent ? { in: consent.get(id, 'notifs', 'in'), out: consent.get(id, 'notifs', 'out') } : null,
        messages: consent ? { in: consent.get(id, 'messages', 'in'), out: consent.get(id, 'messages', 'out') } : null,
        calls: consent ? { in: consent.get(id, 'calls', 'in'), out: consent.get(id, 'calls', 'out') } : null,
        files: consent ? { in: consent.get(id, 'files', 'in'), out: consent.get(id, 'files', 'out') } : null,
      };
    },
    devDo: async (id, cmd) => {
      const d = devctl && devctl();
      if (!d || !d.do) throw new Error('Device controls unavailable.');
      d.do({ ...cmd, id });
    },
    listNotifications: (deviceId) => {
      const n = notifs && notifs();
      const hist = (n && n.history) || [];
      return deviceId ? hist.filter((x) => x.from === deviceId || x.origin === deviceId) : hist;
    },
    notifDismiss: (id) => {
      const n = notifs && notifs();
      return !!(n && n.dismiss && n.dismiss(id));
    },
    notifAct: (id, idx) => {
      const n = notifs && notifs();
      return !!(n && n.act && n.act(id, idx));
    },
    notifReply: (id, text) => {
      const n = notifs && notifs();
      return !!(n && n.reply && n.reply(id, text));
    },
    phoneNotify: (title, ok) => {
      if (!taskAlerts || !taskAlerts.phones) return false;
      const start = taskAlerts.start({ title });
      if (!start || !start.body || !start.body.ok) return false;
      const fin = taskAlerts.finish({ id: start.body.id, ok });
      return !!(fin && fin.body && fin.body.ok);
    },
    phoneHubAct: async (deviceId, op, payload) => {
      const ph = phoneHub && phoneHub();
      if (!ph || !ph.act) throw new Error('Phone hub unavailable.');
      return await ph.act({ deviceId, op, ...payload });
    },
    chatThreads: (deviceId) => {
      const ch = chats && chats();
      if (!ch || !ch.phones) return [];
      const ids = deviceId ? [deviceId] : Object.keys(ch.phones);
      const out = [];
      for (const id of ids) {
        const map = ch.phones[id] || {};
        for (const c of Object.values(map)) out.push({ ...c, deviceId: id });
      }
      return out.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    },
    chatMessages: (key, deviceId) => {
      const ch = chats && chats();
      if (!ch || !ch.phones) return null;
      const ids = deviceId ? [deviceId] : Object.keys(ch.phones);
      for (const id of ids) {
        if (ch.phones[id] && ch.phones[id][key]) return ch.phones[id][key];
      }
      return null;
    },
    chatReply: (key, text) => {
      const ch = chats && chats();
      return !!(ch && ch.reply && ch.reply(key, text));
    },
    clipboardGet: () => (clipboard ? clipboard.readText() : ''),
    clipboardSet: (text) => { if (clipboard) clipboard.writeText(text); },
    sendFiles: async (deviceId, paths) => {
      const fd = fileDrop && fileDrop();
      if (!fd) throw new Error('File transfer unavailable.');
      if (fd.sendTo) return await fd.sendTo(deviceId, paths);
      if (fd.send) return await fd.send(paths);
      throw new Error('File transfer unavailable.');
    },
    wakeDevice: async (deviceId) => {
      const w = wake && wake();
      if (!w || !w.wake) throw new Error('Wake-on-LAN unavailable.');
      return await w.wake(deviceId);
    },
    pcLock: async () => {
      if (!pcLock) throw new Error('Lock unavailable.');
      await pcLock();
    },
    deckTiles: () => {
      const dk = deck && deck();
      return (dk && dk.tiles && dk.tiles()) || [];
    },
    deckRun: async (id) => {
      const dk = deck && deck();
      if (!dk || !dk.run) throw new Error('Deck unavailable.');
      await dk.run(id);
    },
  };

  const handlers = createAgentHandlers(bridge);
  const gateway = new AgentGateway({ store, host, handlers });

  if (hub && hub.bus) {
    hub.bus.onPeer('welcome', (id) => gateway.events.push('device.connected', id, {}));
    hub.bus.onPeer('closed', (id) => gateway.events.push('device.disconnected', id, {}));
  }

  function view() {
    const agentScript = path.resolve(__dirname, '..', 'tools', 'twindesk-mcp', 'agent.js');
    return {
      enabled: store.enabled,
      readOnly: store.readOnly,
      agentScript,
      clients: store.listClients(),
      activity: store.recentActivity(20),
    };
  }

  function action(op, payload = {}) {
    try {
      if (op === 'setEnabled') {
        store.setEnabled(!!payload.on);
        onChange();
        return { ok: true };
      }
      if (op === 'setReadOnly') {
        store.setReadOnly(!!payload.on);
        onChange();
        return { ok: true };
      }
      if (op === 'add') {
        const res = store.addClient({ name: payload.name, preset: payload.preset, grants: payload.grants, devices: payload.devices });
        onChange();
        return { ok: true, client: res.client };
      }
      if (op === 'update') {
        const c = store.updateClient(payload.id, payload.patch || {});
        onChange();
        return { ok: !!c, client: c };
      }
      if (op === 'rotate') {
        const tok = store.rotateToken(payload.id);
        onChange();
        return { ok: !!tok };
      }
      if (op === 'remove') {
        const ok = store.removeClient(payload.id);
        onChange();
        return { ok };
      }
      if (op === 'clearActivity') {
        store.clearActivity();
        onChange();
        return { ok: true };
      }
      return { ok: false, error: 'Unknown op' };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  function replyConfirm(id, decision) {
    const cb = confirmCallbacks.get(id);
    if (!cb) return false;
    confirmCallbacks.delete(id);
    cb(decision);
    onChange();
    return true;
  }

  return { store, gateway, view, action, replyConfirm };
}

module.exports = { createAgentRuntime };
