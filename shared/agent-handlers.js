// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Action handlers for AgentGateway, bridging to TwinDesk's desktop modules
// (hub/link, notifs, chats, phoneHub, devctl, clipboard, fileDrop, taskAlerts, deck, wake).
'use strict';

const fs = require('fs');
const path = require('path');
const { cleanText, wrapUntrusted } = require('./agent-def.js');

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function createAgentHandlers(bridge) {
  const b = bridge;

  return {
    // ---- core ----
    'devices.list': async (_args, ctx) => {
      const devices = b.listDevices().map((d) => ({
        id: d.id,
        name: cleanText(d.name, 100, ctx.showCodes),
        os: d.os || 'unknown',
        connected: !!d.connected,
        transport: d.transport || null,
        battery: Number.isFinite(d.battery) ? d.battery : null,
        charging: typeof d.charging === 'boolean' ? d.charging : null,
      }));
      return wrapUntrusted({ devices }, ['devices[].name']);
    },

    'device.get': async (_args, ctx) => {
      const d = ctx.device;
      return {
        id: d.id,
        name: cleanText(d.name, 100, ctx.showCodes),
        os: d.os || 'unknown',
        connected: !!d.connected,
        transport: d.transport || null,
        battery: Number.isFinite(d.battery) ? d.battery : null,
        charging: typeof d.charging === 'boolean' ? d.charging : null,
        features: b.deviceFeatures ? b.deviceFeatures(d.id) : {},
      };
    },

    'device.ring': async (_args, ctx) => {
      if (!b.devDo) throw fail('UNSUPPORTED', 'Device controls are not available.');
      await b.devDo(ctx.device.id, { do: 'ring' });
      return { ringing: true, device: ctx.device.name };
    },

    'device.ring_stop': async (_args, ctx) => {
      if (!b.devDo) throw fail('UNSUPPORTED', 'Device controls are not available.');
      await b.devDo(ctx.device.id, { do: 'ringStop' });
      return { ringing: false, device: ctx.device.name };
    },

    'events.wait': async (args, ctx) => {
      return await ctx.events.wait({
        since: Number.isInteger(args.since) ? args.since : null,
        waitS: args.wait_s !== undefined ? args.wait_s : 25,
        kinds: Array.isArray(args.kinds) ? args.kinds : null,
        filter: (ev) => !ev.device || !ctx.client.devices || ctx.client.devices.includes(ev.device),
      });
    },

    // ---- notifications ----
    'notifications.list': async (args, ctx) => {
      const list = b.listNotifications ? b.listNotifications(ctx.device ? ctx.device.id : null) : [];
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
      const items = list
        .filter((n) => !q || `${n.appName || ''} ${n.title || ''} ${n.body || ''}`.toLowerCase().includes(q))
        .slice(0, limit)
        .map((n) => ({
          id: String(n.id || ''),
          device: n.from || n.origin || null,
          app: n.app || '',
          appName: cleanText(n.appName || '', 100, ctx.showCodes),
          title: cleanText(n.title || '', 300, ctx.showCodes),
          subtitle: cleanText(n.subtitle || '', 200, ctx.showCodes),
          body: cleanText(n.body || '', 1000, ctx.showCodes),
          at: n.at || 0,
          reply: !!n.reply,
          actions: Array.isArray(n.actions) ? n.actions.map((a) => cleanText(a, 40, ctx.showCodes)) : [],
        }));
      return wrapUntrusted({ notifications: items }, ['notifications[].appName', 'notifications[].title', 'notifications[].subtitle', 'notifications[].body']);
    },

    'notifications.history': async (args, ctx) => {
      return await createAgentHandlers(b)['notifications.list'](args, ctx);
    },

    'notification.dismiss': async (args, ctx) => {
      if (!b.notifDismiss) throw fail('UNSUPPORTED', 'Notification dismiss is not available.');
      const ok = await b.notifDismiss(String(args.id || ''), ctx.device ? ctx.device.id : null);
      if (!ok) throw fail('INVALID_ARGUMENTS', 'Notification not found.');
      return { dismissed: true, id: String(args.id) };
    },

    'notification.action': async (args, ctx) => {
      if (!b.notifAct) throw fail('UNSUPPORTED', 'Notification actions are not available.');
      const idx = Number(args.action_index);
      if (!Number.isInteger(idx) || idx < 0) throw fail('INVALID_ARGUMENTS', 'action_index must be a non-negative integer.');
      const ok = await b.notifAct(String(args.id || ''), idx, ctx.device ? ctx.device.id : null);
      if (!ok) throw fail('INVALID_ARGUMENTS', 'Notification or action button not found.');
      return { acted: true, id: String(args.id), action_index: idx };
    },

    'notification.reply': async (args, ctx) => {
      if (!b.notifReply) throw fail('UNSUPPORTED', 'Notification reply is not available.');
      const text = String(args.text || '').trim();
      if (!text) throw fail('INVALID_ARGUMENTS', 'Reply text cannot be empty.');
      const ok = await b.notifReply(String(args.id || ''), text, ctx.device ? ctx.device.id : null);
      if (!ok) throw fail('INVALID_ARGUMENTS', 'Notification not found or does not support reply.');
      return { replied: true, id: String(args.id) };
    },

    'phone.notify': async (args) => {
      if (!b.phoneNotify) throw fail('UNSUPPORTED', 'Phone task alerts are not available.');
      const title = String(args.title || '').trim();
      if (!title || title.length > 80) throw fail('INVALID_ARGUMENTS', 'title must be 1–80 characters.');
      const ok = args.ok !== false;
      const sent = await b.phoneNotify(title, ok);
      if (!sent) throw fail('DEVICE_OFFLINE', 'No connected phone has Task alerts turned on.');
      return { notified: true, title, ok };
    },

    // ---- messages ----
    'sms.threads': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'SMS is not available.');
      const res = await b.phoneHubAct(ctx.device.id, 'sms.threads', { query: args.query, limit: args.limit || 20 });
      return wrapUntrusted(res, ['threads[].name', 'threads[].snippet', 'threads[].address']);
    },

    'sms.messages': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'SMS is not available.');
      const res = await b.phoneHubAct(ctx.device.id, 'sms.thread', { threadId: String(args.thread_id || ''), limit: args.limit || 30 });
      return wrapUntrusted(res, ['messages[].body', 'messages[].sender']);
    },

    'sms.send': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'SMS is not available.');
      const to = String(args.to || '').trim();
      const text = String(args.text || '').trim();
      if (!to || !text) throw fail('INVALID_ARGUMENTS', 'Recipient and text are required.');
      return await b.phoneHubAct(ctx.device.id, 'sms.send', { to, text });
    },

    'chat.threads': async (args, ctx) => {
      const list = b.chatThreads ? b.chatThreads(ctx.device ? ctx.device.id : null) : [];
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
      const threads = list
        .filter((c) => !q || `${c.name || ''} ${c.appName || ''}`.toLowerCase().includes(q))
        .slice(0, limit)
        .map((c) => ({
          key: c.key,
          app: c.app,
          appName: cleanText(c.appName || '', 100, ctx.showCodes),
          name: cleanText(c.name || '', 200, ctx.showCodes),
          group: !!c.group,
          reply: !!c.reply,
          lastAt: c.lastAt || 0,
        }));
      return wrapUntrusted({ threads }, ['threads[].name', 'threads[].appName']);
    },

    'chat.messages': async (args, ctx) => {
      if (!b.chatMessages) throw fail('UNSUPPORTED', 'Chat history is not available.');
      const conv = b.chatMessages(String(args.key || ''), ctx.device ? ctx.device.id : null);
      if (!conv) throw fail('INVALID_ARGUMENTS', 'Conversation not found.');
      const limit = Math.max(1, Math.min(100, Number(args.limit) || 30));
      const messages = (conv.items || []).slice(-limit).map((m) => ({
        at: m.at,
        from: cleanText(m.from || '', 120, ctx.showCodes),
        text: cleanText(m.text || '', 2000, ctx.showCodes),
        me: !!m.me,
      }));
      return wrapUntrusted({ key: conv.key, name: cleanText(conv.name || '', 200, ctx.showCodes), messages }, ['name', 'messages[].from', 'messages[].text']);
    },

    'chat.reply': async (args, ctx) => {
      if (!b.chatReply) throw fail('UNSUPPORTED', 'Chat reply is not available.');
      const text = String(args.text || '').trim();
      if (!text) throw fail('INVALID_ARGUMENTS', 'Reply text cannot be empty.');
      const ok = await b.chatReply(String(args.key || ''), text, ctx.device ? ctx.device.id : null);
      if (!ok) throw fail('INVALID_ARGUMENTS', 'Conversation not found or does not support reply.');
      return { replied: true, key: String(args.key) };
    },

    // ---- calls & contacts ----
    'call.state': async (_args, ctx) => {
      const state = b.callState ? await b.callState(ctx.device.id) : { active: false };
      return wrapUntrusted(state, ['name', 'number']);
    },

    'call.log': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Call log is not available.');
      const res = await b.phoneHubAct(ctx.device.id, 'call.log', { query: args.query, limit: args.limit || 20 });
      return wrapUntrusted(res, ['calls[].name', 'calls[].number']);
    },

    'call.dial': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Calling is not available.');
      const number = String(args.number || '').trim();
      if (!number) throw fail('INVALID_ARGUMENTS', 'Phone number is required.');
      return await b.phoneHubAct(ctx.device.id, 'call.do', { op: 'dial', number });
    },

    'call.control': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Call control is not available.');
      const action = String(args.action || '');
      if (!['answer', 'decline', 'end'].includes(action)) throw fail('INVALID_ARGUMENTS', 'action must be answer, decline, or end.');
      return await b.phoneHubAct(ctx.device.id, 'call.do', { op: action });
    },

    'contacts.search': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Contacts are not available.');
      const res = await b.phoneHubAct(ctx.device.id, 'contacts', { query: args.query || '', limit: args.limit || 20 });
      return wrapUntrusted(res, ['contacts[].name', 'contacts[].number']);
    },

    // ---- clipboard ----
    'clipboard.get': async (_args, ctx) => {
      const text = b.clipboardGet ? b.clipboardGet() : '';
      return wrapUntrusted({ text: cleanText(text, 8000, ctx.showCodes) }, ['text']);
    },

    'clipboard.set': async (args) => {
      if (!b.clipboardSet) throw fail('UNSUPPORTED', 'Clipboard write is not available.');
      const text = String(args.text || '');
      if (text.length > 200000) throw fail('INVALID_ARGUMENTS', 'Clipboard text too large.');
      b.clipboardSet(text);
      return { ok: true };
    },

    // ---- files ----
    'files.send': async (args, ctx) => {
      if (!b.sendFiles) throw fail('UNSUPPORTED', 'File sending is not available.');
      const raw = Array.isArray(args.paths) ? args.paths : [];
      const paths = raw.filter((p) => typeof p === 'string' && path.isAbsolute(p) && fs.existsSync(p));
      if (!paths.length) throw fail('INVALID_ARGUMENTS', 'Provide at least one existing absolute file path.');
      const status = await b.sendFiles(ctx.device.id, paths);
      return { ok: true, status: status || 'sent', count: paths.length };
    },

    'link.open': async (args, ctx) => {
      if (!b.openLink) throw fail('UNSUPPORTED', 'Opening links on paired devices is not available.');
      const url = String(args.url || '').trim();
      if (!/^https?:\/\//i.test(url)) throw fail('INVALID_ARGUMENTS', 'Only http:// and https:// URLs are allowed.');
      await b.openLink(ctx.device.id, url);
      return { opened: true, url };
    },

    'transfers.list': async (_args, ctx) => {
      const transfers = b.listTransfers ? b.listTransfers() : [];
      return wrapUntrusted({ transfers }, ['transfers[].name']);
    },

    'timeline.list': async (args, ctx) => {
      const items = b.listTimeline ? b.listTimeline(ctx.device ? ctx.device.id : null, args.limit || 30) : [];
      return wrapUntrusted({ items }, ['items[].title', 'items[].body']);
    },

    // ---- media ----
    'media.players': async (_args, ctx) => {
      const players = b.mediaPlayers ? b.mediaPlayers(ctx.device ? ctx.device.id : null) : [];
      return wrapUntrusted({ players }, ['players[].title', 'players[].artist', 'players[].album']);
    },

    'media.control': async (args, ctx) => {
      if (!b.mediaControl) throw fail('UNSUPPORTED', 'Media control is not available.');
      const action = String(args.action || '');
      if (!['play', 'pause', 'toggle', 'next', 'previous'].includes(action)) throw fail('INVALID_ARGUMENTS', 'Invalid media action.');
      await b.mediaControl(ctx.device.id, action);
      return { ok: true, action };
    },

    // ---- pc ----
    'pc.lock': async () => {
      if (!b.pcLock) throw fail('UNSUPPORTED', 'PC lock is not available.');
      await b.pcLock();
      return { locked: true };
    },

    'pc.power': async (args, ctx) => {
      const action = String(args.action || '');
      if (!['lock', 'sleep'].includes(action)) throw fail('INVALID_ARGUMENTS', 'action must be lock or sleep.');
      if (!ctx.device) {
        if (action === 'lock' && b.pcLock) { await b.pcLock(); return { ok: true, action }; }
        throw fail('UNSUPPORTED', 'Local PC sleep is not exposed; specify a paired device.');
      }
      if (!b.devDo) throw fail('UNSUPPORTED', 'Device controls are not available.');
      await b.devDo(ctx.device.id, { do: action });
      return { ok: true, device: ctx.device.name, action };
    },

    'pc.wake': async (_args, ctx) => {
      if (!b.wakeDevice) throw fail('UNSUPPORTED', 'Wake-on-LAN is not available.');
      await b.wakeDevice(ctx.device.id);
      return { woken: true, device: ctx.device.name };
    },

    // ---- phone quick settings ----
    'phone.settings': async (_args, ctx) => {
      if (!b.phoneSettingsGet) throw fail('UNSUPPORTED', 'Phone settings are not available.');
      return await b.phoneSettingsGet(ctx.device.id);
    },

    'phone.settings_set': async (args, ctx) => {
      if (!b.devDo) throw fail('UNSUPPORTED', 'Phone settings control is not available.');
      const setting = String(args.setting || '');
      if (setting === 'ringer') {
        await b.devDo(ctx.device.id, { do: 'ringer', mode: String(args.value || '') });
      } else if (setting === 'volume') {
        await b.devDo(ctx.device.id, { do: 'volume', level: Number(args.value) });
      } else if (['dnd', 'torch', 'wifi', 'bluetooth'].includes(setting)) {
        await b.devDo(ctx.device.id, { do: 'qs', id: setting, on: !!args.value });
      } else {
        throw fail('INVALID_ARGUMENTS', 'Unknown phone setting.');
      }
      return { ok: true, setting, value: args.value };
    },

    // ---- photos ----
    'photos.albums': async (_args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Photos are not available.');
      const res = await b.phoneHubAct(ctx.device.id, 'media.albums', {});
      return wrapUntrusted(res, ['albums[].name']);
    },

    'photos.list': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Photos are not available.');
      const res = await b.phoneHubAct(ctx.device.id, 'media.list', { album: args.album, limit: args.limit || 20 });
      return wrapUntrusted(res, ['items[].name']);
    },

    'photos.save': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Photos save is not available.');
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
      if (!ids.length) throw fail('INVALID_ARGUMENTS', 'Provide photo ids.');
      return await b.phoneHubAct(ctx.device.id, 'media.save', { ids });
    },

    'photos.delete': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Photos delete is not available.');
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
      if (!ids.length) throw fail('INVALID_ARGUMENTS', 'Provide photo ids.');
      return await b.phoneHubAct(ctx.device.id, 'media.delete', { ids });
    },

    // ---- phone storage ----
    'storage.list': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Phone storage is not available.');
      const res = await b.phoneHubAct(ctx.device.id, 'fs.list', { path: String(args.path || '') });
      return wrapUntrusted(res, ['entries[].name']);
    },

    'storage.save': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Phone storage is not available.');
      const p = String(args.path || '');
      if (!p) throw fail('INVALID_ARGUMENTS', 'path is required.');
      return await b.phoneHubAct(ctx.device.id, 'fs.save', { path: p });
    },

    'storage.delete': async (args, ctx) => {
      if (!b.phoneHubAct) throw fail('UNSUPPORTED', 'Phone storage is not available.');
      const p = String(args.path || '');
      if (!p) throw fail('INVALID_ARGUMENTS', 'path is required.');
      return await b.phoneHubAct(ctx.device.id, 'fs.do', { op: 'delete', path: p });
    },

    // ---- deck ----
    'deck.tiles': async (_args, ctx) => {
      const tiles = b.deckTiles ? b.deckTiles() : [];
      return wrapUntrusted({ tiles }, ['tiles[].label']);
    },

    'deck.run': async (args) => {
      if (!b.deckRun) throw fail('UNSUPPORTED', 'Deck is not available.');
      const id = String(args.id || '');
      if (!id) throw fail('INVALID_ARGUMENTS', 'Tile id is required.');
      await b.deckRun(id);
      return { ok: true, id };
    },
  };
}

module.exports = { createAgentHandlers };
