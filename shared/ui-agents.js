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

    const denyBtn = UI.button(t('Deny'), () => answer('deny'), 'small');
    const allowBtn = UI.button(t('Allow'), () => answer('allow'), 'small primary');
    btns.append(denyBtn);
    if (req.allowAlways) {
      btns.append(UI.button(t('Always allow'), () => answer('allow_always'), 'small'));
    }
    btns.append(allowBtn);

    box.append(title, sub, pre, btns);
    overlay.append(box);
    document.body.append(overlay);
  }

  if (api && api.onAgentConfirm) {
    api.onAgentConfirm((req) => showConfirmModal(req));
  }

  UI.agentsCard = function () {
    if (!api || !api.agentsAction) return { card: null, update() {} };

    const el = window.el || ((tag, attrs = {}, children = []) => {
      const n = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'text') n.textContent = v;
        else if (k === 'class') n.className = v;
        else n.setAttribute(k, v);
      }
      for (const c of children) n.append(c);
      return n;
    });

    const enableSw = UI.switch((v) => api.agentsAction('setEnabled', { on: v }), { label: t('AI agent access') });
    const enableRow = UI.row(t('AI agent access'), t('Lets MCP and CLI agents (Claude Code, Cursor, Codex, etc.) use TwinDesk through a per-agent token and confirmation window'), [enableSw]);

    const roSw = UI.switch((v) => api.agentsAction('setReadOnly', { on: v }), { label: t('Read-only mode') });
    const roRow = UI.row(t('Read-only mode'), t('Blocks all write actions for every AI agent'), [roSw]);

    const nameInput = el('input', { type: 'text', placeholder: 'claude-code', style: 'width:130px;' });
    const presetSel = UI.select([
      { value: 'read_only', label: t('Read only') },
      { value: 'everyday', label: t('Everyday') },
    ], () => {});
    const addBtn = UI.button(t('Add'), async () => {
      const name = nameInput.value.trim();
      if (!name) return;
      const res = await api.agentsAction('add', { name, preset: presetSel.value });
      if (res && res.ok) nameInput.value = '';
    }, 'small');
    const addRow = UI.row(t('Add agent'), t('Creates an agent token in TwinDesk’s agents folder (never shown in prompts)'), [nameInput, presetSel, addBtn]);

    const listWrap = el('div', { style: 'display:flex;flex-direction:column;gap:8px;padding:6px 0;' });
    const actWrap = el('div', { style: 'font-size:12px;opacity:0.8;padding:4px 0;' });

    const card = UI.card(t('AI agents'), [enableRow, roRow, addRow, listWrap, actWrap]);

    function update(s) {
      const ag = s && s.agents;
      if (!ag) { card.hidden = true; return; }
      card.hidden = false;
      enableSw.set(!!ag.enabled);
      roSw.set(!!ag.readOnly);
      roRow.hidden = !ag.enabled;
      addRow.hidden = !ag.enabled;
      listWrap.hidden = !ag.enabled;
      actWrap.hidden = !ag.enabled;

      listWrap.textContent = '';
      for (const c of ag.clients || []) {
        const row = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 8px;border-radius:8px;background:rgba(128,128,128,0.08);' });
        const info = el('span', { text: `${c.name} · ${c.preset}${c.paused ? ' (paused)' : ''}` });
        const btns = el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' });
        btns.append(
          UI.button(t('Copy MCP cmd'), () => api.copyText(`node tools/twindesk-mcp/agent.js mcp --agent ${c.name}`), 'small'),
          UI.button(c.paused ? t('Resume') : t('Pause'), () => api.agentsAction('update', { id: c.id, patch: { paused: !c.paused } }), 'small'),
          UI.button(t('Remove'), () => api.agentsAction('remove', { id: c.id }), 'small'),
        );
        row.append(info, btns);
        listWrap.append(row);
      }

      const acts = (ag.activity || []).slice(0, 6);
      actWrap.textContent = acts.length
        ? t('Recent: ') + acts.map((a) => `${a.clientName}:${a.action}(${a.code})`).join(' · ')
        : t('No agent activity yet.');
    }

    return { card, update };
  };
})();
