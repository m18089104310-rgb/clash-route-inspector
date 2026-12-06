const state = {
  status: null,
  results: [],
  customRules: [],
  busy: false,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(message, type = 'info') {
  const box = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3600);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function badgeClassForPolicy(name) {
  if (name === 'DIRECT') return 'badge-direct';
  if (name === 'REJECT') return 'badge-reject';
  return 'badge-proxy';
}

function latencyClass(ms) {
  if (ms === null || ms === undefined) return 'lat-slow';
  if (ms <= 180) return 'lat-fast';
  if (ms <= 450) return 'lat-mid';
  return 'lat-slow';
}

function buildPolicyOptionsHtml(selectedPolicy = '') {
  const t = state.status && state.status.targets ? state.status.targets : { builtins: [], groups: [], nodes: [] };
  const parts = [];

  parts.push('<optgroup label="内置策略">');
  for (const b of t.builtins) {
    const sel = b.name === selectedPolicy ? 'selected' : '';
    parts.push(`<option value="${escapeHtml(b.name)}" ${sel}>${escapeHtml(b.label || b.name)}</option>`);
  }
  parts.push('</optgroup>');

  if (t.groups.length) {
    parts.push('<optgroup label="策略组（推荐，稳妥）">');
    for (const g of t.groups) {
      const sel = g.name === selectedPolicy ? 'selected' : '';
      const suffix = g.now ? ` · 当前: ${g.now}` : '';
      parts.push(`<option value="${escapeHtml(g.name)}" ${sel}>${escapeHtml(g.name + suffix)}</option>`);
    }
    parts.push('</optgroup>');
  }

  if (t.nodes.length) {
    parts.push('<optgroup label="指定具体节点（节点改名可能失效）">');
    for (const n of t.nodes) {
      const sel = n.name === selectedPolicy ? 'selected' : '';
      parts.push(`<option value="${escapeHtml(n.name)}" ${sel}>${escapeHtml(n.name)} (${escapeHtml(n.type)})</option>`);
    }
    parts.push('</optgroup>');
  }

  return parts.join('');
}

function renderStatus() {
  const s = state.status;
  if (!s) return;

  const pillKernel = $('pillKernel');
  if (s.mihomoConnected) {
    pillKernel.innerHTML = `<span class="dot dot-ok"></span><span>Mihomo ${escapeHtml(s.mihomoVersion || '已连接')}</span>`;
  } else {
    pillKernel.innerHTML = `<span class="dot dot-err"></span><span>内核未连接</span>`;
  }

  $('pillProfile').textContent = `订阅: ${s.profile ? s.profile.name : '未检测到'}`;
  $('pillPort').textContent = `端口: ${s.mixedPort || '--'}`;

  const errEl = $('globalError');
  if (s.error) {
    errEl.textContent = s.error;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  // Selector quick switchers (e.g. PROXY -> hysteria / TCP-...)
  const selBar = $('selectorQuickBar');
  const selectors = (s.targets && s.targets.groups ? s.targets.groups : []).filter((g) => g.type === 'Selector');
  selBar.innerHTML = selectors
    .slice(0, 2)
    .map(
      (g) => `
      <label class="selector-pill" title="切换策略组 ${escapeHtml(g.name)} 当前使用的节点">
        <span class="muted">${escapeHtml(g.name)}:</span>
        <select data-selector-group="${escapeHtml(g.name)}">
          ${g.all
            .map(
              (n) =>
                `<option value="${escapeHtml(n)}" ${n === g.now ? 'selected' : ''}>${escapeHtml(n)}</option>`
            )
            .join('')}
        </select>
      </label>`
    )
    .join('');

  selBar.querySelectorAll('select[data-selector-group]').forEach((el) => {
    el.addEventListener('change', async (e) => {
      const group = e.target.getAttribute('data-selector-group');
      const node = e.target.value;
      try {
        await api('/api/proxies/select', {
          method: 'POST',
          body: JSON.stringify({ group, node }),
        });
        showToast(`策略组 ${group} 已切换至 ${node}`, 'ok');
        await loadStatus();
      } catch (err) {
        showToast(err.message, 'err');
      }
    });
  });

  // Update manual add policy select
  const manualPolicy = $('manualPolicy');
  const prevVal = manualPolicy.value;
  manualPolicy.innerHTML = buildPolicyOptionsHtml(prevVal || 'DIRECT');

  // Rules file path
  $('rulesFilePath').textContent = s.profile && s.profile.rulesFile ? s.profile.rulesFile : '未绑定规则扩展文件';
}

function renderResults() {
  const list = $('resultsList');
  $('resultsCount').textContent = String(state.results.length);
  $('btnReprobeAll').classList.toggle('hidden', state.results.length === 0);
  $('btnClearResults').classList.toggle('hidden', state.results.length === 0);

  if (!state.results.length) {
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🧭</div>
        <p class="empty-title">在上方输入任意网址开始检测</p>
        <p class="empty-desc">
          工具会通过本地代理发起轻量探测，直接从 Mihomo 内核读取真实命中的规则与出口节点。<br />
          如果不满意，可在结果卡片里直接选择目标策略，自动预检并写入当前订阅的本地规则扩展文件。
        </p>
      </div>`;
    return;
  }

  list.innerHTML = state.results
    .map((item, idx) => {
      if (!item.host) {
        return `
          <div class="result-card">
            <div class="result-top">
              <span class="host-name">${escapeHtml(item.input)}</span>
              <span class="route-badge badge-reject">解析失败</span>
            </div>
            <div class="result-error">${escapeHtml(item.error || '无效地址')}</div>
          </div>`;
      }

      const chainHtml = (item.routeChain && item.routeChain.length ? item.routeChain : ['未知'])
        .map((c, i) => {
          const cls = i === 0 ? badgeClassForPolicy(c) : 'badge-neutral';
          return `<span class="route-badge ${cls}">${escapeHtml(c)}</span>`;
        })
        .join('<span class="muted">→</span>');

      const ruleText = item.rulePayload ? `${item.rule}(${item.rulePayload})` : item.rule;
      const latText = item.latencyMs !== null && item.latencyMs !== undefined ? `${item.latencyMs} ms` : '--';

      // Suggest opposite policy by default so user can switch in 1 click
      const defaultTargetPolicy = item.policy === 'DIRECT'
        ? ((state.status?.targets?.groups?.[0]?.name) || 'PROXY')
        : 'DIRECT';

      const matchOptions = item.isIp
        ? `<option value="IP-CIDR|${escapeHtml(item.host)}">IP-CIDR: ${escapeHtml(item.host)}/32</option>`
        : `
          <option value="DOMAIN-SUFFIX|${escapeHtml(item.rootDomain)}">整个主域名 (DOMAIN-SUFFIX: ${escapeHtml(item.rootDomain)})</option>
          ${
            item.host !== item.rootDomain
              ? `<option value="DOMAIN|${escapeHtml(item.host)}">仅当前域名 (DOMAIN: ${escapeHtml(item.host)})</option>`
              : `<option value="DOMAIN|${escapeHtml(item.host)}">精确域名 (DOMAIN: ${escapeHtml(item.host)})</option>`
          }
        `;

      return `
        <div class="result-card ${item._justUpdated ? 'just-updated' : ''}" data-result-idx="${idx}">
          <div class="result-top">
            <div class="host-info">
              <span class="host-name">${escapeHtml(item.host)}</span>
              ${item.port !== 443 ? `<span class="muted">:${item.port}</span>` : ''}
              ${item.destinationIP ? `<span class="muted">(${escapeHtml(item.destinationIP)})</span>` : ''}
            </div>
            <div class="host-info">
              <span class="latency-badge ${latencyClass(item.latencyMs)}">${item.rejected ? '已拦截' : latText}</span>
              <button class="mini-btn" data-reprobe-idx="${idx}" title="重新检测">重测</button>
            </div>
          </div>

          <div class="route-meta">
            <div>
              <div class="meta-label">当前分流路径（策略 → 出口节点）</div>
              <div class="chain-badges">${chainHtml}</div>
            </div>
            <div>
              <div class="meta-label">命中规则</div>
              <div class="rule-code">${escapeHtml(ruleText)}</div>
            </div>
          </div>

          ${item.error ? `<div class="result-error">提示：${escapeHtml(item.error)}</div>` : ''}

          <div class="adjust-bar">
            <span class="adjust-label">调整分流：</span>
            <select data-match-select="${idx}">${matchOptions}</select>
            <span class="muted">→</span>
            <select data-policy-select="${idx}">${buildPolicyOptionsHtml(defaultTargetPolicy)}</select>
            <button class="btn btn-primary btn-sm" data-apply-idx="${idx}">写入并热生效</button>
          </div>
        </div>`;
    })
    .join('');

  // Bind card buttons
  list.querySelectorAll('button[data-reprobe-idx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-reprobe-idx'));
      const item = state.results[idx];
      if (!item) return;
      btn.disabled = true;
      btn.textContent = '检测中...';
      try {
        const data = await api('/api/probe', {
          method: 'POST',
          body: JSON.stringify({ urls: [item.url || item.input] }),
        });
        if (data.results && data.results[0]) {
          state.results[idx] = data.results[0];
          renderResults();
        }
      } catch (err) {
        showToast(err.message, 'err');
      }
    });
  });

  list.querySelectorAll('button[data-apply-idx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-apply-idx'));
      const item = state.results[idx];
      const matchSel = list.querySelector(`select[data-match-select="${idx}"]`);
      const policySel = list.querySelector(`select[data-policy-select="${idx}"]`);
      if (!item || !matchSel || !policySel) return;

      const [matchType, matchValue] = matchSel.value.split('|');
      const policy = policySel.value;

      btn.disabled = true;
      btn.textContent = '校验并生效中...';
      try {
        const data = await api('/api/rules/apply', {
          method: 'POST',
          body: JSON.stringify({
            matchType,
            matchValue,
            policy,
            probeUrl: item.url || item.host,
          }),
        });
        state.customRules = data.rules || [];
        if (data.verifyResult) {
          state.results[idx] = { ...data.verifyResult, _justUpdated: true };
        }
        renderRules();
        renderResults();
        const closeTip = data.closedConnections ? `，已断开 ${data.closedConnections} 条旧连接` : '';
        showToast(`已写入 ${matchType},${matchValue},${policy} 并热重载生效${closeTip}`, 'ok');
      } catch (err) {
        showToast(err.message, 'err');
        btn.disabled = false;
        btn.textContent = '写入并热生效';
      }
    });
  });
}

function renderRules() {
  const list = $('rulesList');
  $('rulesCount').textContent = String(state.customRules.length);

  if (!state.customRules.length) {
    list.innerHTML = '<div class="empty-mini">当前订阅暂无自定义置顶规则。<br />检测网址后点击「写入并热生效」即可添加。</div>';
    return;
  }

  list.innerHTML = state.customRules
    .map((r, idx) => {
      const cls = badgeClassForPolicy(r.policy);
      const canTest = r.type === 'DOMAIN' || r.type === 'DOMAIN-SUFFIX';
      return `
        <div class="rule-item">
          <div class="rule-item-main">
            <div class="rule-item-match">${escapeHtml(r.match)}</div>
            <div class="rule-item-meta">
              <span>${escapeHtml(r.type)}</span>
              <span>→</span>
              <span class="route-badge ${cls}">${escapeHtml(r.policy)}</span>
            </div>
          </div>
          <div class="rule-item-actions">
            ${canTest ? `<button class="mini-btn" data-rule-test="${idx}" title="测试该域名当前分流">测</button>` : ''}
            ${idx > 0 ? `<button class="mini-btn" data-rule-up="${idx}" title="上移提高优先级">↑</button>` : ''}
            ${idx < state.customRules.length - 1 ? `<button class="mini-btn" data-rule-down="${idx}" title="下移">↓</button>` : ''}
            <button class="mini-btn danger" data-rule-del="${idx}" title="删除规则并恢复默认分流">删除</button>
          </div>
        </div>`;
    })
    .join('');

  list.querySelectorAll('button[data-rule-test]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-rule-test'));
      const r = state.customRules[idx];
      if (!r) return;
      $('urlInput').value = r.match;
      doProbe([r.match]);
    });
  });

  list.querySelectorAll('button[data-rule-up]').forEach((btn) => {
    btn.addEventListener('click', () => moveRule(Number(btn.getAttribute('data-rule-up')), -1));
  });

  list.querySelectorAll('button[data-rule-down]').forEach((btn) => {
    btn.addEventListener('click', () => moveRule(Number(btn.getAttribute('data-rule-down')), 1));
  });

  list.querySelectorAll('button[data-rule-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-rule-del'));
      const r = state.customRules[idx];
      if (!r) return;
      btn.disabled = true;
      btn.textContent = '...';
      try {
        const data = await api('/api/rules', {
          method: 'DELETE',
          body: JSON.stringify({ rule: r.raw }),
        });
        state.customRules = data.rules || [];
        renderRules();
        showToast(`已删除规则 ${r.raw} 并热重载`, 'ok');
      } catch (err) {
        showToast(err.message, 'err');
        renderRules();
      }
    });
  });
}

async function moveRule(idx, delta) {
  const targetIdx = idx + delta;
  if (targetIdx < 0 || targetIdx >= state.customRules.length) return;
  const arr = state.customRules.map((r) => r.raw);
  const [moved] = arr.splice(idx, 1);
  arr.splice(targetIdx, 0, moved);
  try {
    const data = await api('/api/rules/reorder', {
      method: 'POST',
      body: JSON.stringify({ rules: arr }),
    });
    state.customRules = data.rules || [];
    renderRules();
    showToast('已更新规则优先级并热重载', 'ok');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function loadStatus() {
  try {
    const data = await api('/api/status');
    state.status = data;
    state.customRules = data.customRules || [];
    renderStatus();
    renderRules();
  } catch (err) {
    showToast(`获取状态失败: ${err.message}`, 'err');
  }
}

async function doProbe(urls) {
  if (!urls.length) return;
  const btn = $('btnProbe');
  const btnBatch = $('btnBatchProbe');
  btn.disabled = true;
  btnBatch.disabled = true;
  btn.textContent = '检测中...';
  try {
    const data = await api('/api/probe', {
      method: 'POST',
      body: JSON.stringify({ urls }),
    });
    const fresh = data.results || [];
    // Prepend new results, deduplicating by host
    const newHosts = new Set(fresh.map((r) => r.host).filter(Boolean));
    state.results = [...fresh, ...state.results.filter((r) => !newHosts.has(r.host))].slice(0, 30);
    renderResults();
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btnBatch.disabled = false;
    btn.textContent = '检测分流';
  }
}

async function doScanPage() {
  const raw = $('urlInput').value.trim();
  if (!raw) {
    showToast('请先输入一个网页网址', 'err');
    return;
  }
  const btn = $('btnScanPage');
  btn.disabled = true;
  btn.textContent = '扫描中...';
  try {
    const data = await api('/api/scan-page', {
      method: 'POST',
      body: JSON.stringify({ url: raw }),
    });
    state.results = data.results || [];
    renderResults();
    showToast(`页面扫描完成：共探测 ${data.domainsCount} 个关联域名`, 'ok');
  } catch (err) {
    showToast(`页面扫描失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '扫描页面域名';
  }
}

function initEvents() {
  // Theme persistence
  const savedTheme = localStorage.getItem('cri_theme') || 'dark';
  document.documentElement.setAttribute('data-theme', savedTheme);
  $('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('cri_theme', next);
  });

  $('btnRefresh').addEventListener('click', async () => {
    await loadStatus();
    showToast('已刷新状态与配置', 'ok');
  });

  $('chkBatch').addEventListener('change', (e) => {
    const batch = e.target.checked;
    $('singleInputRow').classList.toggle('hidden', batch);
    $('batchInputRow').classList.toggle('hidden', !batch);
  });

  $('btnProbe').addEventListener('click', () => {
    const val = $('urlInput').value.trim();
    if (!val) return showToast('请输入网址或域名', 'err');
    doProbe([val]);
  });

  $('urlInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('btnProbe').click();
  });

  $('btnScanPage').addEventListener('click', doScanPage);

  $('btnBatchProbe').addEventListener('click', () => {
    const lines = $('batchInput')
      .value.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!lines.length) return showToast('请输入至少一行网址', 'err');
    doProbe(lines);
  });

  $('btnClearBatch').addEventListener('click', () => {
    $('batchInput').value = '';
  });

  document.querySelectorAll('.chip[data-url]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const u = chip.getAttribute('data-url');
      $('urlInput').value = u;
      doProbe([u]);
    });
  });

  $('btnClearResults').addEventListener('click', () => {
    state.results = [];
    renderResults();
  });

  $('btnReprobeAll').addEventListener('click', () => {
    const urls = state.results.map((r) => r.url || r.input).filter(Boolean);
    if (urls.length) doProbe(urls);
  });

  $('btnManualAdd').addEventListener('click', async () => {
    const matchType = $('manualType').value;
    const matchValue = $('manualMatch').value.trim();
    const policy = $('manualPolicy').value;
    if (!matchValue) return showToast('请填写域名或关键词', 'err');

    const btn = $('btnManualAdd');
    btn.disabled = true;
    try {
      const data = await api('/api/rules/apply', {
        method: 'POST',
        body: JSON.stringify({ matchType, matchValue, policy }),
      });
      state.customRules = data.rules || [];
      $('manualMatch').value = '';
      renderRules();
      showToast(`已添加规则 ${matchType},${matchValue},${policy} 并热重载`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });
}

function initLifecycle() {
  let es = null;
  try {
    es = new EventSource('/api/lifecycle');
  } catch {
    return;
  }
  const closeNow = () => {
    if (es) {
      es.close();
      es = null;
    }
  };
  window.addEventListener('beforeunload', closeNow);
  window.addEventListener('pagehide', closeNow);
}

initLifecycle();
initEvents();
loadStatus();
