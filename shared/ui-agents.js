// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// General › AI agents UI + confirmation modal (ported from NectarLink's AgentsSection.qml & AgentConfirmSheet.qml).
(function () {
  const UI = (window.UI = window.UI || {});
  const api = window.macshare;
  const t = window.t || ((s) => s);

  function showConfirmModal(req) {
    if (!req || !req.id) return;
    const old = document.getElementById('td-agent-confirm');
    if (old) old.remove();

    const overlay = document.createElement('div');
    overlay.id = 'td-agent-confirm';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;z-index:9999;padding:16px;';

    const box = document.createElement('div');
    box.className = 'card';
    box.style.cssText = 'max-width:440px;width:100%;padding:18px;border-radius:12px;background:var(--bg-card,#1e1e24);color:var(--fg,#f4f4f6);box-shadow:0 16px 40px rgba(0,0,0,0.45);';

    const title = document.createElement('h3');
    title.style.cssText = 'margin:0 0 6px 0;font-size:16px;';
    title.textContent = `${req.agent} asks to: ${req.title || req.action}`;

    const sub = document.createElement('div');
    sub.style.cssText = 'font-size:12px;opacity:0.78;margin-bottom:10px;';
    sub.textContent = req.device ? `Device: ${req.device} (${req.action})` : `Action: ${req.action}`;

    const pre = document.createElement('pre');
    pre.style.cssText = 'margin:0 0 14px 0;padding:10px;border-radius:8px;background:rgba(0,0,0,0.28);font-size:12px;max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-word;';
    pre.textContent = JSON.stringify(req.args || {}, null, 2);

    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';

    const answer = (decision) => {
      overlay.remove();
      if (api && api.agentConfirmReply) api.agentConfirmReply(req.id, decision);
    };

    btns.append(UI.button(t('Deny'), () => answer('deny'), 'small'));
    if (req.allowAlways) {
      btns.append(UI.button(t('Always allow'), () => answer('allow_always'), 'small'));
    }
    btns.append(UI.button(t('Allow'), () => answer('allow'), 'small primary'));

    box.append(title, sub, pre, btns);
    overlay.append(box);
    document.body.append(overlay);
  }

  if (api && api.onAgentConfirm) {
    api.onAgentConfirm((req) => showConfirmModal(req));
  }

  function el(tag, attrs = {}, children = []) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') n.textContent = v;
      else if (k === 'class') n.className = v;
      else n.setAttribute(k, v);
    }
    for (const c of children) n.append(c);
    return n;
  }

  const PRESET_HINT = {
    read_only: 'Reads devices, notifications, messages, calls, contacts, photos, files and media. Can’t change anything. The clipboard and one-time codes stay private.',
    everyday: 'Everything in Read only, plus dismissing notifications, replying to texts, sending files, controlling media and phone settings. Sensitive actions still ask you first.',
  };

  function setupPrompt(name, scriptPath) {
    const script = scriptPath || 'tools/twindesk-mcp/agent.js';
    return [
      'Set yourself up to use TwinDesk, the app that links this PC to my phone. Do the steps yourself, then tell me what you changed.',
      '',
      '1. Pick the way that suits you.',
      '   MCP, if you support MCP servers over stdio. Add a server named "twindesk":',
      '     command: node',
      `     args: ${JSON.stringify([script, 'mcp', '--agent', name])}`,
      '   Use your own command or settings file for adding MCP servers, at user level. Keep every other entry as it is. If there is a tool timeout, set it to 120 seconds.',
      '',
      '   Command line, if you have a shell and no MCP:',
      `     node ${JSON.stringify(script)} actions --agent ${name}`,
      `     node ${JSON.stringify(script)} do devices.list --agent ${name}`,
      '',
      '2. Check that it works by calling devices_list (or running `do devices.list`), and tell me what devices you see.',
    ].join('\n');
  }

  function manualJson(name, scriptPath) {
    const script = scriptPath || 'tools/twindesk-mcp/agent.js';
    return JSON.stringify({
      mcpServers: {
        twindesk: {
          command: 'node',
          args: [script, 'mcp', '--agent', name],
        },
      },
    }, null, 2);
  }

  function formatTime(ms) {
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      return '';
    }
  }

  UI.agentsCard = function () {
    if (!api || !api.agentsAction) return { card: null, update() {} };

    let preset = 'read_only';
    let connectAgentId = '';
    let permAgentId = '';
    let lastState = null;

    // 1. Main switches
    const enableSw = UI.switch((v) => api.agentsAction('setEnabled', { on: v }), { label: t('Let AI agents use TwinDesk') });
    const enableRow = UI.row(t('Let AI agents use TwinDesk'), t('Agents only get the permissions you give each one, and sensitive actions always ask you first.'), [enableSw]);

    const roSw = UI.switch((v) => api.agentsAction('setReadOnly', { on: v }), { label: t('Read-only for every agent') });
    const roRow = UI.row(t('Read-only for every agent'), t('Agents can look, but can’t send, change or delete anything.'), [roSw]);

    // 2. Add an agent (using UI.row so padding/alignment matches every other TwinDesk card)
    const nameInput = el('input', {
      type: 'text',
      placeholder: 'My agent (e.g. Gemini)',
      style: 'width:210px;padding:6px 10px;border-radius:8px;',
    });
    const addErrRow = el('div', { class: 'row', style: 'color:var(--warn,#ff9f0a);font-size:12px;' });
    addErrRow.hidden = true;

    const nameRow = UI.row(
      t('Agent name'),
      t('Works with any assistant that runs on this PC. Name it, choose what it may do, then paste one prompt into it.'),
      [nameInput],
    );

    const presetSeg = UI.segmented([
      { value: 'read_only', label: t('Read only') },
      { value: 'everyday', label: t('Everyday') },
    ], (v) => {
      preset = v;
      presetRow.setHint(t(PRESET_HINT[preset] || PRESET_HINT.read_only));
    });
    presetSeg.set(preset);

    const createBtn = UI.button(t('Create'), async () => {
      const raw = nameInput.value.trim();
      const safe = raw.replace(/\s+/g, '-');
      if (!safe) {
        addErrRow.textContent = t('Type a name for this agent (letters, digits, hyphens).');
        addErrRow.hidden = false;
        return;
      }
      addErrRow.hidden = true;
      const res = await api.agentsAction('add', { name: safe, preset });
      if (res && res.ok && res.client) {
        nameInput.value = '';
        connectAgentId = res.client.id;
        permAgentId = '';
        if (lastState) update(lastState);
      } else if (res && res.error) {
        addErrRow.textContent = res.error;
        addErrRow.hidden = false;
      }
    }, 'small primary');

    const presetRow = UI.row(t('Permissions'), t(PRESET_HINT[preset]), [presetSeg.el, createBtn]);
    const addCard = UI.card(t('Add an agent'), [nameRow, presetRow, addErrRow]);

    // 3. Connect agent card (detailed prompt + Set up by hand)
    const promptPre = el('pre', {
      style: 'margin:0;padding:12px 14px;border-radius:10px;background:rgba(0,0,0,0.32);font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-word;user-select:all;width:100%;box-sizing:border-box;',
    });
    const statusText = el('span', { class: 'hint', style: 'font-size:12px;' });
    const copyPromptBtn = UI.button(t('Copy prompt'), () => {
      if (promptPre.textContent) api.copyText(promptPre.textContent);
      copyPromptBtn.textContent = t('Copied');
      setTimeout(() => { copyPromptBtn.textContent = t('Copy prompt'); }, 1500);
    }, 'small primary');
    const doneBtn = UI.button(t('Done'), () => {
      connectAgentId = '';
      if (lastState) update(lastState);
    }, 'small');

    const connectHeadRow = UI.row(t('Connect agent'), t('Paste this into your agent. It sets itself up and checks that it works.'), [statusText, copyPromptBtn, doneBtn]);
    const promptRow = el('div', { class: 'row', style: 'display:block;' }, [promptPre]);

    const manualPre = el('pre', {
      style: 'margin:8px 0 0 0;padding:10px 12px;border-radius:8px;background:rgba(0,0,0,0.24);font-size:11.5px;white-space:pre-wrap;word-break:break-word;',
    });
    const manualRow = el('div', { class: 'row', style: 'display:block;' }, [
      el('details', {}, [
        el('summary', { style: 'cursor:pointer;font-size:12px;opacity:0.85;', text: t('Set up by hand (MCP JSON)') }),
        manualPre,
      ]),
    ]);
    const connectCard = UI.card(t('Connect'), [connectHeadRow, promptRow, manualRow]);
    connectCard.hidden = true;

    // 4. Agents list card + inline permissions
    const agentsContainer = el('div');
    const permRowWrap = el('div');
    permRowWrap.hidden = true;
    const agentsCard = UI.card(t('Agents'), [agentsContainer, permRowWrap]);

    // 5. Activity card (padded UI.row items)
    const activityContainer = el('div');
    const clearActBtn = UI.button(t('Clear'), () => api.agentsAction('clearActivity', {}), 'small');
    const actHeadRow = UI.row(t('Recent requests'), t('No agent activity yet.'), [clearActBtn]);
    const activityCard = UI.card(t('Activity'), [actHeadRow, activityContainer]);

    const mainCard = UI.card(t('AI agents'), [enableRow, roRow]);
    const wrap = el('div', { style: 'display:flex;flex-direction:column;gap:14px;' }, [
      mainCard,
      addCard,
      connectCard,
      agentsCard,
      activityCard,
    ]);

    function renderPermissions(client) {
      permRowWrap.textContent = '';
      if (!client) { permRowWrap.hidden = true; return; }
      permRowWrap.hidden = false;
      const pSeg = UI.segmented([
        { value: 'read_only', label: t('Read only') },
        { value: 'everyday', label: t('Everyday') },
      ], (v) => api.agentsAction('update', { id: client.id, patch: { preset: v } }));
      if (client.preset === 'read_only' || client.preset === 'everyday') pSeg.set(client.preset);
      const pRow = UI.row(
        t('Permissions for {name}', { name: client.name }),
        t(PRESET_HINT[client.preset] || 'Custom permissions'),
        [pSeg.el, UI.button(t('Close'), () => { permAgentId = ''; if (lastState) update(lastState); }, 'small')],
      );
      permRowWrap.append(pRow);
    }

    function update(s) {
      lastState = s;
      const ag = s && s.agents;
      if (!ag) { wrap.hidden = true; return; }
      wrap.hidden = false;
      enableSw.set(!!ag.enabled);
      roSw.set(!!ag.readOnly);
      roRow.hidden = !ag.enabled;
      addCard.hidden = !ag.enabled;
      agentsCard.hidden = !ag.enabled || !(ag.clients && ag.clients.length);
      activityCard.hidden = !ag.enabled;

      const clients = ag.clients || [];
      const conn = clients.find((c) => c.id === connectAgentId) || null;
      if (!conn) {
        connectCard.hidden = true;
      } else {
        connectCard.hidden = false;
        const lbl = connectHeadRow.querySelector('.label, strong, .title');
        if (lbl) lbl.textContent = t('Connect {name}', { name: conn.name });
        promptPre.textContent = setupPrompt(conn.name, ag.agentScript);
        manualPre.textContent = manualJson(conn.name, ag.agentScript);
        statusText.textContent = conn.lastUsedAt
          ? t('Connected · {time}', { time: formatTime(conn.lastUsedAt) })
          : t('Waiting for agent…');
      }

      agentsContainer.textContent = '';
      for (const c of clients) {
        const presetLabel = c.preset === 'everyday' ? t('Everyday') : c.preset === 'read_only' ? t('Read only') : t('Custom');
        const sub = [
          presetLabel,
          c.paused ? t('Paused') : (c.lastUsedAt ? t('last used {time}', { time: formatTime(c.lastUsedAt) }) : t('not connected yet')),
        ].join(' · ');
        const row = UI.row(c.name, sub, [
          UI.button(t('Connect'), () => { connectAgentId = c.id; permAgentId = ''; update(lastState); }, 'small'),
          UI.button(t('Permissions'), () => { permAgentId = permAgentId === c.id ? '' : c.id; update(lastState); }, 'small'),
          UI.button(c.paused ? t('Resume') : t('Pause'), () => api.agentsAction('update', { id: c.id, patch: { paused: !c.paused } }), 'small'),
          UI.button(t('Remove'), () => {
            if (connectAgentId === c.id) connectAgentId = '';
            if (permAgentId === c.id) permAgentId = '';
            api.agentsAction('remove', { id: c.id });
          }, 'small'),
        ]);
        agentsContainer.append(row);
      }
      renderPermissions(clients.find((c) => c.id === permAgentId) || null);

      const acts = ag.activity || [];
      clearActBtn.disabled = !acts.length;
      actHeadRow.setHint(acts.length ? t('Latest calls from AI agents') : t('No agent activity yet.'));
      activityContainer.textContent = '';
      for (const a of acts.slice(0, 12)) {
        const row = UI.row(
          `${a.clientName} · ${a.action}`,
          `${formatTime(a.at)}${a.device ? ` · ${a.device}` : ''} · ${a.ok ? 'done' : a.code}`,
          [],
        );
        activityContainer.append(row);
      }
    }

    return { card: wrap, update };
  };
})();
