const http = require('http');
const fs = require('fs');
const path = require('path');
const { MihomoClient } = require('./lib/mihomo');
const {
  ClashVergeStore,
  parseRuleString,
  buildRuleString,
} = require('./lib/config-store');
const {
  normalizeTargetInput,
  probeTarget,
  fetchHtmlViaProxy,
  extractDomainsFromHtml,
  runWithConcurrency,
} = require('./lib/prober');

const PORT = Number(process.env.PORT || 17897);
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const AUTO_EXIT = process.env.NO_AUTO_EXIT !== '1';
const IDLE_SHUTDOWN_MS = 3000;
const STARTUP_GRACE_MS = 45000;

const store = new ClashVergeStore();
const mihomo = new MihomoClient();

const lifecycleClients = new Set();
let shutdownTimer = null;
let hasEverConnected = false;

function scheduleShutdown(delayMs, reason) {
  if (!AUTO_EXIT) return;
  if (shutdownTimer) clearTimeout(shutdownTimer);
  shutdownTimer = setTimeout(() => {
    if (lifecycleClients.size === 0) {
      console.log(`[Lifecycle] ${reason}, shutting down...`);
      mihomo.stop();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 500).unref();
    }
  }, delayMs);
}

function cancelShutdown() {
  if (shutdownTimer) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }
}

function syncMihomoClientConfig(forceDiscover = false) {
  const info = store.getRuntimeInfo(forceDiscover);
  mihomo.configure({
    pipePath: info.pipePath,
    controllerUrl: info.externalController,
    secret: info.secret,
  });
  mihomo.startLogStream();
  return info;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function getTargetsCatalog() {
  const proxiesMap = await mihomo.getProxies();
  const builtins = [
    { name: 'DIRECT', type: 'Direct', category: 'builtin', label: 'DIRECT（本地直连）' },
    { name: 'REJECT', type: 'Reject', category: 'builtin', label: 'REJECT（直接拦截）' },
  ];

  const groups = [];
  const nodes = [];
  const groupTypes = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay']);

  for (const [name, p] of Object.entries(proxiesMap)) {
    if (name === 'DIRECT' || name === 'REJECT' || name === 'GLOBAL' || name === 'PASS' || name === 'COMPATIBLE') {
      continue;
    }
    if (groupTypes.has(p.type) || Array.isArray(p.all)) {
      groups.push({
        name,
        type: p.type,
        now: p.now || '',
        all: Array.isArray(p.all) ? p.all : [],
        category: 'group',
      });
    } else {
      nodes.push({
        name,
        type: p.type || 'Node',
        category: 'node',
      });
    }
  }

  return { builtins, groups, nodes };
}

async function applyRulesWithHotReload(newPrepend, closeHostInfo = null) {
  const info = syncMihomoClientConfig();

  // 1. Snapshot current selector choices before reload
  const selectorSnapshot = [];
  try {
    const proxiesMap = await mihomo.getProxies();
    for (const [name, p] of Object.entries(proxiesMap)) {
      if (p && p.type === 'Selector' && p.now && name !== 'GLOBAL') {
        selectorSnapshot.push({ group: name, now: p.now });
      }
    }
  } catch {
    // ignore snapshot error
  }

  // 2. Validate with verge-mihomo -t & write rules override + clash-verge.yaml
  const commitResult = store.commitPrependRules(newPrepend);

  // 3. Hot-reload Mihomo kernel
  await mihomo.reloadConfig(commitResult.clashVergeYaml);

  // 4. Restore selector choices so user's selected node doesn't jump back to default
  for (const item of selectorSnapshot) {
    try {
      await mihomo.selectProxy(item.group, item.now);
    } catch {
      // ignore if node/group no longer exists
    }
  }

  // 5. Close stale connections for the affected host so browsers switch immediately
  let closedConnections = 0;
  if (closeHostInfo && closeHostInfo.host) {
    try {
      closedConnections = await mihomo.closeConnectionsByHost(closeHostInfo.host, Boolean(closeHostInfo.isSuffix));
    } catch {
      // ignore
    }
  }

  return {
    ...commitResult,
    closedConnections,
    profileName: info.profile ? info.profile.name : '',
  };
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const fullPath = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
  }[ext] || 'application/octet-stream';

  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = urlObj.pathname;

  try {
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      return serveStatic(pathname, res);
    }

    if (req.method === 'GET' && pathname === '/api/lifecycle') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write('event: connected\ndata: ok\n\n');
      hasEverConnected = true;
      lifecycleClients.add(res);
      cancelShutdown();

      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(ping);
        }
      }, 15000);

      req.on('close', () => {
        clearInterval(ping);
        lifecycleClients.delete(res);
        if (lifecycleClients.size === 0) {
          scheduleShutdown(IDLE_SHUTDOWN_MS, 'All UI windows closed');
        }
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const info = syncMihomoClientConfig(true);
      let mihomoConnected = false;
      let mihomoVersion = '';
      let targets = { builtins: [], groups: [], nodes: [] };
      let error = null;

      if (!info.appDirExists) {
        error = `未找到 Clash Verge Rev 配置目录（${info.appDir}），请确认已安装并启动过 Clash Verge Rev，或通过环境变量 CLASH_VERGE_DIR 指定目录。`;
      } else {
        try {
          const ver = await mihomo.getVersion();
          mihomoVersion = ver.version || '';
          mihomoConnected = true;
          targets = await getTargetsCatalog();
        } catch (e) {
          error = `无法连接 Mihomo 内核（请确认 Clash Verge Rev 正在运行）：${e.message}`;
        }
      }

      const customRules = store.readCustomRules();
      return sendJson(res, 200, {
        mihomoConnected,
        mihomoVersion,
        transport: mihomo.activeTransport,
        isPortable: info.isPortable,
        error,
        mixedPort: info.mixedPort,
        mode: info.mode,
        pipePath: info.pipePath,
        mihomoExeFound: Boolean(info.mihomoExe),
        profile: info.profile
          ? {
              uid: info.profile.uid,
              name: info.profile.name,
              rulesFile: info.profile.rulesFile,
            }
          : null,
        targets,
        customRules: customRules.prepend.map(parseRuleString),
      });
    }

    if (req.method === 'POST' && pathname === '/api/probe') {
      const info = syncMihomoClientConfig();
      const body = await readJsonBody(req);
      const inputs = Array.isArray(body.urls)
        ? body.urls
        : typeof body.url === 'string'
        ? [body.url]
        : [];
      const cleaned = inputs.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 30);
      if (!cleaned.length) {
        return sendJson(res, 400, { error: '请输入至少一个网址或域名' });
      }
      const results = await runWithConcurrency(cleaned, 4, (u) =>
        probeTarget(u, { mixedPort: info.mixedPort, mihomo })
      );
      return sendJson(res, 200, { results });
    }

    if (req.method === 'POST' && pathname === '/api/scan-page') {
      const info = syncMihomoClientConfig();
      const body = await readJsonBody(req);
      const rawUrl = String(body.url || '').trim();
      const parsed = normalizeTargetInput(rawUrl);
      if (!parsed) {
        return sendJson(res, 400, { error: '请输入有效的网页地址' });
      }
      const page = await fetchHtmlViaProxy(parsed.url, info.mixedPort);
      const domains = extractDomainsFromHtml(page.body, parsed.host);
      const results = await runWithConcurrency(domains, 5, (host) =>
        probeTarget(`https://${host}`, { mixedPort: info.mixedPort, mihomo, timeoutMs: 6500 })
      );
      return sendJson(res, 200, {
        finalUrl: page.finalUrl,
        httpStatus: page.status,
        domainsCount: domains.length,
        results,
      });
    }

    if (req.method === 'GET' && pathname === '/api/rules') {
      const custom = store.readCustomRules();
      return sendJson(res, 200, {
        rulesFile: custom.rulesFile,
        rules: custom.prepend.map(parseRuleString),
      });
    }

    if (req.method === 'POST' && pathname === '/api/rules/apply') {
      const info = syncMihomoClientConfig();
      const body = await readJsonBody(req);
      const matchType = String(body.matchType || 'DOMAIN-SUFFIX').toUpperCase();
      const matchValue = String(body.matchValue || '').trim();
      const policy = String(body.policy || '').trim();
      const probeUrl = body.probeUrl ? String(body.probeUrl).trim() : '';

      const newRule = buildRuleString(matchType, matchValue, policy);
      const custom = store.readCustomRules();
      const existing = [...custom.prepend];

      // Replace existing rule with same type & match value (case-insensitive), or prepend new
      const key = `${matchType}|${matchValue.toLowerCase()}`;
      const filtered = existing.filter((r) => {
        const p = parseRuleString(r);
        return `${p.type.toUpperCase()}|${p.match.toLowerCase()}` !== key;
      });
      const updatedPrepend = [newRule, ...filtered];

      const hostForClose = matchType === 'DOMAIN-SUFFIX' || matchType === 'DOMAIN' ? matchValue : null;
      const applied = await applyRulesWithHotReload(
        updatedPrepend,
        hostForClose ? { host: hostForClose, isSuffix: matchType === 'DOMAIN-SUFFIX' } : null
      );

      let verifyResult = null;
      if (probeUrl) {
        // Wait briefly for reloaded kernel listeners to settle
        await new Promise((r) => setTimeout(r, 250));
        verifyResult = await probeTarget(probeUrl, { mixedPort: info.mixedPort, mihomo });
      }

      return sendJson(res, 200, {
        ok: true,
        rule: parseRuleString(newRule),
        rules: updatedPrepend.map(parseRuleString),
        rulesFile: applied.rulesFile,
        closedConnections: applied.closedConnections,
        verifyResult,
      });
    }

    if (req.method === 'DELETE' && pathname === '/api/rules') {
      const body = await readJsonBody(req);
      const rawRule = String(body.rule || '').trim();
      if (!rawRule) {
        return sendJson(res, 400, { error: '缺少要删除的规则内容' });
      }
      const custom = store.readCustomRules();
      const parsedDel = parseRuleString(rawRule);
      const updatedPrepend = custom.prepend.filter((r) => r.trim() !== rawRule);

      const hostForClose =
        parsedDel.type === 'DOMAIN-SUFFIX' || parsedDel.type === 'DOMAIN' ? parsedDel.match : null;
      const applied = await applyRulesWithHotReload(
        updatedPrepend,
        hostForClose ? { host: hostForClose, isSuffix: parsedDel.type === 'DOMAIN-SUFFIX' } : null
      );

      return sendJson(res, 200, {
        ok: true,
        rules: updatedPrepend.map(parseRuleString),
        rulesFile: applied.rulesFile,
        closedConnections: applied.closedConnections,
      });
    }

    if (req.method === 'POST' && pathname === '/api/rules/reorder') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.rules)) {
        return sendJson(res, 400, { error: 'rules 必须为字符串数组' });
      }
      const cleaned = body.rules.map((r) => String(r || '').trim()).filter(Boolean);
      const applied = await applyRulesWithHotReload(cleaned, null);
      return sendJson(res, 200, {
        ok: true,
        rules: cleaned.map(parseRuleString),
        rulesFile: applied.rulesFile,
      });
    }

    if (req.method === 'POST' && pathname === '/api/proxies/select') {
      syncMihomoClientConfig();
      const body = await readJsonBody(req);
      const group = String(body.group || '').trim();
      const node = String(body.node || '').trim();
      if (!group || !node) {
        return sendJson(res, 400, { error: '缺少策略组或节点名' });
      }
      await mihomo.selectProxy(group, node);
      return sendJson(res, 200, { ok: true, group, node });
    }

    return sendJson(res, 404, { error: 'API route not found' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || String(err) });
  }
});

syncMihomoClientConfig();

server.listen(PORT, HOST, () => {
  console.log(`Clash Route Inspector running at http://${HOST}:${PORT}`);
  if (AUTO_EXIT && !hasEverConnected) {
    scheduleShutdown(STARTUP_GRACE_MS, 'No UI window connected after startup');
  }
});

process.on('SIGINT', () => {
  mihomo.stop();
  server.close(() => process.exit(0));
});
