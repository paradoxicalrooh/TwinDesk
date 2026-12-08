'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { presetReadOnly, presetEveryday, cleanText } = require('../../shared/agent-def.js');
const { AgentStore } = require('../../shared/agent-store.js');
const { AgentGateway } = require('../../shared/agent-gateway.js');
const { createAgentHandlers } = require('../../shared/agent-handlers.js');
const { LocalApi } = require('../../shared/localapi.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'td-agents-'));
}

test('presets never include clipboard, sensitive notifications, or pc_actions write', () => {
  for (const grants of [presetReadOnly(), presetEveryday()]) {
    assert.equal(grants.some((g) => g.scope === 'clipboard'), false);
    assert.equal(grants.some((g) => g.scope === 'notifications.sensitive'), false);
    assert.equal(grants.some((g) => g.scope === 'pc_actions' && g.access === 'write'), false);
  }
});

test('cleanText strips control chars and hides OTP codes unless permitted', () => {
  const raw = 'Your login code is 482910.\x07 Please enter it.';
  assert.equal(cleanText(raw, 200, false), 'Your login code is [one-time code hidden]. Please enter it.');
  assert.equal(cleanText(raw, 200, true), 'Your login code is 482910. Please enter it.');
});

test('AgentStore + AgentGateway enforce off, auth, scopes, readOnly, and confirmation', async () => {
  const dir = tmpDir();
  const store = new AgentStore(dir);
  const { client, token } = store.addClient({ name: 'test-agent', preset: 'everyday' });
  assert.ok(fs.existsSync(path.join(dir, 'agents', 'test-agent.token')));

  let confirmDecision = 'allow';
  const host = {
    version: () => '3.3.4',
    listDevices: () => [{ id: 'phone1', name: 'Pixel', os: 'android', connected: true }],
    deviceConsent: () => true,
    requestConfirm: (_req, cb) => setImmediate(() => cb(confirmDecision)),
  };
  const bridge = {
    listDevices: host.listDevices,
    listNotifications: () => [{ id: 'n1', from: 'phone1', appName: 'SMS', title: 'Code', body: 'OTP 123456', at: 1000 }],
    notifDismiss: () => true,
    phoneNotify: () => true,
  };
  const gw = new AgentGateway({ store, host, handlers: createAgentHandlers(bridge) });

  // 1. Off by default
  let res = await gw.invoke({ token, actionId: 'devices.list' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'AGENT_ACCESS_OFF');

  // 2. Enable and test bad token
  store.setEnabled(true);
  res = await gw.invoke({ token: 'bad-token', actionId: 'devices.list' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'UNAUTHENTICATED');

  // 3. Read notifications with OTP hidden
  res = await gw.invoke({ token, actionId: 'notifications.list' });
  assert.equal(res.ok, true);
  assert.equal(res.result.notifications[0].body, 'OTP [one-time code hidden]');
  assert.ok(Array.isArray(res.result._untrusted));

  // 4. Read-only blocks writes
  store.setReadOnly(true);
  res = await gw.invoke({ token, actionId: 'phone.notify', args: { title: 'Hi' } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'READ_ONLY');
  store.setReadOnly(false);

  // 5. Confirmation allow_always persists
  confirmDecision = 'allow_always';
  res = await gw.invoke({ token, actionId: 'notification.dismiss', args: { id: 'n1' } });
  assert.equal(res.ok, true);
  assert.ok(store.listClients()[0].alwaysAllow.includes('notification.dismiss'));

  // 6. Three denials auto-pause client
  store.updateClient(client.id, { alwaysAllow: [] });
  confirmDecision = 'deny';
  for (let i = 0; i < 3; i++) {
    res = await gw.invoke({ token, actionId: 'notification.dismiss', args: { id: 'n1' } });
    assert.equal(res.error.code, 'CONFIRM_DENIED');
  }
  res = await gw.invoke({ token, actionId: 'devices.list' });
  assert.equal(res.error.code, 'CLIENT_PAUSED');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('LocalApi serves /v2/status, /v2/actions, /v2/actions/:id, and /v2/events', async () => {
  const dir = tmpDir();
  const store = new AgentStore(dir);
  store.setEnabled(true);
  const { token } = store.addClient({ name: 'http-agent', preset: 'read_only' });
  const gw = new AgentGateway({
    store,
    host: { listDevices: () => [{ id: 'p1', name: 'Phone', os: 'android', connected: true }] },
    handlers: createAgentHandlers({ listDevices: () => [{ id: 'p1', name: 'Phone', os: 'android', connected: true }] }),
  });

  const api = new LocalApi({
    dir,
    actions: { status: () => ({ connected: true, device: 'Phone' }), send: () => 'sent', clipboard: () => {} },
    agentGateway: gw,
  });
  const port = await api.start();

  const req = (method, urlPath, body, extraHeaders = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
        ...extraHeaders,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });

  try {
    const st = await req('GET', '/v2/status');
    assert.equal(st.status, 200);
    assert.equal(st.body.result.agent, 'http-agent');

    const acts = await req('GET', '/v2/actions');
    assert.equal(acts.status, 200);
    assert.ok(acts.body.result.actions.some((a) => a.id === 'devices.list'));

    const call = await req('POST', '/v2/actions/devices.list', {});
    assert.equal(call.status, 200);
    assert.equal(call.body.result.devices[0].name, 'Phone');

    const browser = await req('GET', '/v2/status', null, { origin: 'https://evil.example' });
    assert.equal(browser.status, 403);
  } finally {
    await api.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
