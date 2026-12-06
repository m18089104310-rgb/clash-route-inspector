const net = require('net');
const tls = require('tls');
const { getRootDomain, isIPv4 } = require('./config-store');

function normalizeTargetInput(rawInput) {
  let s = String(rawInput || '').trim();
  if (!s) return null;

  // Support markdown links like [Title](https://example.com)
  const mdMatch = s.match(/\((https?:\/\/[^)\s]+)\)/i);
  if (mdMatch) s = mdMatch[1];

  // Strip surrounding quotes or angle brackets
  s = s.replace(/^["'<\s]+|["'>\s]+$/g, '');
  if (!s) return null;

  let hasExplicitScheme = /^https?:\/\//i.test(s);
  let urlObj;
  try {
    urlObj = new URL(hasExplicitScheme ? s : `https://${s}`);
  } catch {
    return null;
  }

  const host = (urlObj.hostname || '').toLowerCase();
  if (!host) return null;
  const scheme = urlObj.protocol === 'http:' ? 'http' : 'https';
  const port = urlObj.port ? Number(urlObj.port) : scheme === 'http' ? 80 : 443;

  return {
    input: rawInput,
    url: urlObj.href,
    scheme,
    host,
    port,
    isIp: isIPv4(host),
    rootDomain: getRootDomain(host),
  };
}

function parseMihomoLogPayload(payload) {
  if (!payload) return null;
  // e.g. [TCP] 127.0.0.1:8895(node.exe) --> adservice.google.com:443 match RuleSet(reject) using REJECT
  // e.g. [TCP] 127.0.0.1:8895(node.exe) --> github.com:443 match RuleSet(proxy) using PROXY[hysteria]
  // e.g. [TCP] 127.0.0.1:8895(node.exe) --> foo.com:443 match Match using PROXY[hysteria]
  const m = payload.match(/match\s+([A-Za-z0-9_-]+)(?:\(([^)]*)\))?\s+using\s+(.+)$/);
  if (!m) return null;

  const rule = m[1] || '';
  const rulePayload = m[2] || '';
  const usingRaw = (m[3] || '').trim();

  // Parse chains like PROXY[hysteria] or A[B[C]] or DIRECT
  const routeChain = [];
  let rest = usingRaw;
  while (rest) {
    const idx = rest.indexOf('[');
    if (idx === -1) {
      routeChain.push(rest.trim());
      break;
    }
    const outer = rest.slice(0, idx).trim();
    if (outer) routeChain.push(outer);
    const endIdx = rest.lastIndexOf(']');
    rest = endIdx > idx ? rest.slice(idx + 1, endIdx).trim() : '';
  }

  return {
    rule,
    rulePayload,
    routeChain: routeChain.length ? routeChain : [usingRaw],
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function probeTarget(rawInput, { mixedPort, mihomo, timeoutMs = 8000 }) {
  const parsed = normalizeTargetInput(rawInput);
  if (!parsed) {
    return {
      ok: false,
      input: rawInput,
      error: '无法解析该网址或域名，请检查格式',
    };
  }

  const startTs = Date.now();
  let localPort = null;
  let latencyMs = null;
  let connMatch = null;
  let probeError = null;
  let connected = false;

  await new Promise((resolve) => {
    let settled = false;
    let rawSock = null;
    let activeSock = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        if (activeSock) activeSock.destroy();
      } catch {
        // ignore
      }
      try {
        if (rawSock) rawSock.destroy();
      } catch {
        // ignore
      }
      resolve();
    };

    const timer = setTimeout(() => {
      probeError = `连接超时 (${timeoutMs}ms)`;
      finish();
    }, timeoutMs);

    const captureConnectionAndFinish = async (isConnected, errMsg = null) => {
      clearTimeout(timer);
      connected = isConnected;
      if (errMsg) probeError = errMsg;
      if (latencyMs === null) latencyMs = Date.now() - startTs;
      if (localPort) {
        try {
          const conns = await mihomo.getConnections();
          connMatch = conns.find((c) => c.metadata && String(c.metadata.sourcePort) === String(localPort)) || null;
        } catch {
          // fallback to log
        }
      }
      finish();
    };

    rawSock = net.connect({ host: '127.0.0.1', port: mixedPort }, () => {
      localPort = rawSock.localPort;
      const connectReq =
        `CONNECT ${parsed.host}:${parsed.port} HTTP/1.1\r\n` +
        `Host: ${parsed.host}:${parsed.port}\r\n` +
        `Proxy-Connection: keep-alive\r\n\r\n`;
      rawSock.write(connectReq);

      rawSock.once('data', (chunk) => {
        const headerText = chunk.toString('utf8');
        if (!/^HTTP\/1\.[01]\s+200/i.test(headerText)) {
          captureConnectionAndFinish(false, `代理返回异常: ${headerText.split('\r\n')[0]}`);
          return;
        }

        if (parsed.scheme === 'https' || parsed.port === 443) {
          const tlsOpts = {
            socket: rawSock,
            rejectUnauthorized: false,
          };
          if (!parsed.isIp) {
            tlsOpts.servername = parsed.host;
          }
          const tlsSock = tls.connect(tlsOpts, () => {
            latencyMs = Date.now() - startTs;
            captureConnectionAndFinish(true);
          });
          activeSock = tlsSock;
          tlsSock.on('error', (err) => {
            captureConnectionAndFinish(false, err.message);
          });
        } else {
          // Plain HTTP probe inside CONNECT tunnel
          activeSock = rawSock;
          rawSock.write(
            `HEAD / HTTP/1.1\r\nHost: ${parsed.host}\r\nUser-Agent: ClashRouteInspector/1.0\r\nConnection: keep-alive\r\n\r\n`
          );
          rawSock.once('data', () => {
            latencyMs = Date.now() - startTs;
            captureConnectionAndFinish(true);
          });
        }
      });
    });

    rawSock.on('error', (err) => {
      captureConnectionAndFinish(false, err.message);
    });
  });

  // Always check log buffer as fallback (crucial for REJECT / immediate RST / timeout)
  let logMatch = null;
  if (!connMatch && localPort) {
    // Give Mihomo log stream a brief moment to flush the line
    for (let attempt = 0; attempt < 5; attempt++) {
      const entry = mihomo.findLogBySourcePort(localPort, startTs);
      if (entry) {
        logMatch = parseMihomoLogPayload(entry.payload);
        if (logMatch) break;
      }
      await sleep(60);
    }
  }

  let rule = '';
  let rulePayload = '';
  let routeChain = [];
  let destinationIP = '';

  if (connMatch) {
    rule = connMatch.rule || '';
    rulePayload = connMatch.rulePayload || '';
    // Mihomo chains are [outboundNode, ..., entryGroup]; reverse for logical Policy -> Node order
    const rawChains = Array.isArray(connMatch.chains) ? connMatch.chains : [];
    routeChain = [...rawChains].reverse();
    destinationIP = (connMatch.metadata && connMatch.metadata.destinationIP) || '';
  } else if (logMatch) {
    rule = logMatch.rule;
    rulePayload = logMatch.rulePayload;
    routeChain = logMatch.routeChain;
  }

  const policy = routeChain[0] || '';
  const node = routeChain.length ? routeChain[routeChain.length - 1] : '';
  const isRejected = policy === 'REJECT' || node === 'REJECT';

  return {
    ok: Boolean(routeChain.length),
    connected: connected && !isRejected,
    rejected: isRejected,
    input: parsed.input,
    url: parsed.url,
    scheme: parsed.scheme,
    host: parsed.host,
    port: parsed.port,
    isIp: parsed.isIp,
    rootDomain: parsed.rootDomain,
    latencyMs,
    rule: rule || 'Unknown',
    rulePayload,
    policy: policy || 'Unknown',
    node: node || 'Unknown',
    routeChain,
    destinationIP,
    error: isRejected ? '已被规则拦截 (REJECT)' : probeError,
  };
}

function fetchHtmlViaProxy(urlStr, mixedPort, maxRedirects = 2) {
  return new Promise((resolve, reject) => {
    const parsed = normalizeTargetInput(urlStr);
    if (!parsed) return reject(new Error('无效 URL'));
    const u = new URL(parsed.url);
    const reqPath = `${u.pathname || '/'}${u.search || ''}`;

    const rawSock = net.connect({ host: '127.0.0.1', port: mixedPort }, () => {
      rawSock.write(
        `CONNECT ${parsed.host}:${parsed.port} HTTP/1.1\r\nHost: ${parsed.host}:${parsed.port}\r\n\r\n`
      );
      rawSock.once('data', (chunk) => {
        if (!/^HTTP\/1\.[01]\s+200/i.test(chunk.toString('utf8'))) {
          rawSock.destroy();
          return reject(new Error('代理 CONNECT 失败'));
        }

        const handleStream = (stream) => {
          stream.write(
            `GET ${reqPath} HTTP/1.1\r\n` +
              `Host: ${u.host}\r\n` +
              `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36\r\n` +
              `Accept: text/html,application/xhtml+xml\r\n` +
              `Accept-Encoding: identity\r\n` +
              `Connection: close\r\n\r\n`
          );

          const chunks = [];
          let totalBytes = 0;
          const MAX_BYTES = 1024 * 1024;
          stream.on('data', (buf) => {
            totalBytes += buf.length;
            if (totalBytes <= MAX_BYTES) chunks.push(buf);
            else stream.destroy();
          });
          stream.on('end', () => {
            const full = Buffer.concat(chunks).toString('utf8');
            const sep = full.indexOf('\r\n\r\n');
            const headerBlock = sep >= 0 ? full.slice(0, sep) : '';
            const body = sep >= 0 ? full.slice(sep + 4) : full;
            const statusMatch = headerBlock.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
            const status = statusMatch ? Number(statusMatch[1]) : 0;
            const locMatch = headerBlock.match(/^location:\s*(.+)$/im);

            if ([301, 302, 303, 307, 308].includes(status) && locMatch && maxRedirects > 0) {
              try {
                const nextUrl = new URL(locMatch[1].trim(), parsed.url).href;
                resolve(fetchHtmlViaProxy(nextUrl, mixedPort, maxRedirects - 1));
                return;
              } catch {
                // ignore bad redirect
              }
            }
            resolve({ finalUrl: parsed.url, status, body });
          });
          stream.on('error', (err) => reject(err));
        };

        if (parsed.scheme === 'https' || parsed.port === 443) {
          const tlsSock = tls.connect(
            { socket: rawSock, servername: parsed.isIp ? undefined : parsed.host, rejectUnauthorized: false },
            () => handleStream(tlsSock)
          );
          tlsSock.on('error', (err) => reject(err));
        } else {
          handleStream(rawSock);
        }
      });
    });

    rawSock.setTimeout(9000, () => {
      rawSock.destroy();
      reject(new Error('拉取网页超时'));
    });
    rawSock.on('error', (err) => reject(err));
  });
}

function extractDomainsFromHtml(html, baseHost) {
  const seen = new Set();
  const ordered = [];
  const addHost = (h) => {
    const clean = (h || '').toLowerCase().replace(/\.$/, '');
    if (!clean || clean.length > 180 || clean.includes('..')) return;
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(clean) && !isIPv4(clean)) return;
    if (['www.w3.org', 'schema.org', 'xmlns.com'].includes(clean)) return;
    if (!seen.has(clean)) {
      seen.add(clean);
      ordered.push(clean);
    }
  };

  if (baseHost) addHost(baseHost);

  // Extract https://..., http://..., and protocol-relative //cdn...
  const regex = /(?:https?:)?\/\/([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(?=[:/"'\s)?#]|$)/g;
  let match;
  while ((match = regex.exec(html)) !== null) {
    addHost(match[1]);
    if (ordered.length >= 16) break;
  }

  return ordered;
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

module.exports = {
  normalizeTargetInput,
  probeTarget,
  fetchHtmlViaProxy,
  extractDomainsFromHtml,
  runWithConcurrency,
};
