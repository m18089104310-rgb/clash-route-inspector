const http = require('http');

function normalizeControllerUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith(':')) return `http://127.0.0.1${s}`;
  if (/^https?:\/\//i.test(s)) return s;
  return `http://${s}`;
}

class MihomoClient {
  constructor(options = {}) {
    this.pipePath = options.pipePath || '\\\\.\\pipe\\verge-mihomo';
    this.controllerUrl = normalizeControllerUrl(options.controllerUrl || '');
    this.secret = options.secret || '';
    this.activeTransport = this.pipePath ? 'pipe' : 'http';
    this.logBuffer = [];
    this.maxLogs = 600;
    this.logReq = null;
    this.logReconnectTimer = null;
    this.stopped = false;
  }

  configure({ pipePath, controllerUrl, secret }) {
    const nextPipe = pipePath !== undefined ? pipePath : this.pipePath;
    const nextHttp = controllerUrl !== undefined ? normalizeControllerUrl(controllerUrl) : this.controllerUrl;
    const nextSecret = secret !== undefined ? secret : this.secret;

    const changed =
      nextPipe !== this.pipePath ||
      nextHttp !== this.controllerUrl ||
      nextSecret !== this.secret;

    this.pipePath = nextPipe;
    this.controllerUrl = nextHttp;
    this.secret = nextSecret;

    if (changed && this.logReq) {
      this.restartLogStream();
    }
  }

  _buildRequestOptions(reqPath, method = 'GET', headers = {}, transportOverride = null) {
    const mode = transportOverride || this.activeTransport;
    const finalHeaders = { ...headers };

    if (mode === 'pipe' && this.pipePath) {
      return {
        socketPath: this.pipePath,
        path: reqPath,
        method,
        headers: finalHeaders,
      };
    }

    if (!this.controllerUrl) {
      throw new Error('未配置可用的 Mihomo 控制通道（命名管道与 HTTP 外部控制器均不可用）');
    }

    if (this.secret) {
      finalHeaders.Authorization = `Bearer ${this.secret}`;
    }
    const url = new URL(reqPath, this.controllerUrl);
    return {
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname + url.search,
      method,
      headers: finalHeaders,
    };
  }

  requestWithTransport(reqPath, method = 'GET', bodyObj = null, timeoutMs = 8000, transport = null) {
    return new Promise((resolve, reject) => {
      const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
      const headers = {};
      if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      let opts;
      try {
        opts = this._buildRequestOptions(reqPath, method, headers, transport);
      } catch (e) {
        return reject(e);
      }
      const req = http.request(opts, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (text) {
            try {
              json = JSON.parse(text);
            } catch {
              // raw text
            }
          }
          resolve({ status: res.statusCode, text, json });
        });
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Mihomo API timeout: ${method} ${reqPath}`));
      });
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  /**
   * Automatically pick the working transport: prefer Named Pipe, fallback to HTTP external-controller.
   */
  async ensureConnectedTransport() {
    const candidates = [];
    if (this.pipePath) candidates.push('pipe');
    if (this.controllerUrl) candidates.push('http');

    // Try current active transport first
    if (this.activeTransport && candidates.includes(this.activeTransport)) {
      candidates.sort((a, b) => (a === this.activeTransport ? -1 : b === this.activeTransport ? 1 : 0));
    }

    let lastErr = null;
    for (const mode of candidates) {
      try {
        const res = await this.requestWithTransport('/version', 'GET', null, 2500, mode);
        if (res.status < 400) {
          const switched = this.activeTransport !== mode;
          this.activeTransport = mode;
          if (switched) this.restartLogStream();
          else if (!this.logReq) this.startLogStream();
          return { transport: mode, version: res.json || { version: res.text } };
        }
        lastErr = new Error(`${mode} /version returned ${res.status}`);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('无法连接 Mihomo 控制接口');
  }

  async request(reqPath, method = 'GET', bodyObj = null, timeoutMs = 8000) {
    try {
      return await this.requestWithTransport(reqPath, method, bodyObj, timeoutMs, this.activeTransport);
    } catch (firstErr) {
      // Try failover transport once if configured
      const fallback = this.activeTransport === 'pipe' ? 'http' : 'pipe';
      const hasFallback = (fallback === 'pipe' && this.pipePath) || (fallback === 'http' && this.controllerUrl);
      if (!hasFallback) throw firstErr;
      const res = await this.requestWithTransport(reqPath, method, bodyObj, timeoutMs, fallback);
      this.activeTransport = fallback;
      this.restartLogStream();
      return res;
    }
  }

  async getVersion() {
    const { version } = await this.ensureConnectedTransport();
    return version;
  }

  async getProxies() {
    const res = await this.request('/proxies');
    if (res.status >= 400) throw new Error(`Mihomo /proxies returned ${res.status}`);
    return (res.json && res.json.proxies) || {};
  }

  async selectProxy(groupName, proxyName) {
    const encoded = encodeURIComponent(groupName);
    const res = await this.request(`/proxies/${encoded}`, 'PUT', { name: proxyName });
    if (res.status >= 400) {
      throw new Error(`Failed to select ${proxyName} in ${groupName}: ${res.status} ${res.text}`);
    }
    return true;
  }

  async getConnections() {
    const res = await this.request('/connections');
    if (res.status >= 400) throw new Error(`Mihomo /connections returned ${res.status}`);
    return (res.json && res.json.connections) || [];
  }

  async closeConnection(id) {
    const res = await this.request(`/connections/${encodeURIComponent(id)}`, 'DELETE');
    return res.status < 400;
  }

  async closeConnectionsByHost(host, isSuffix = false) {
    const conns = await this.getConnections();
    const targetLower = host.toLowerCase();
    const matched = conns.filter((c) => {
      const h = (c.metadata && c.metadata.host ? c.metadata.host : '').toLowerCase();
      if (!h) return false;
      if (isSuffix) return h === targetLower || h.endsWith(`.${targetLower}`);
      return h === targetLower;
    });
    let closed = 0;
    for (const c of matched) {
      try {
        if (await this.closeConnection(c.id)) closed++;
      } catch {
        // ignore
      }
    }
    return closed;
  }

  async reloadConfig(configPath) {
    const res = await this.request('/configs?force=true', 'PUT', { path: configPath }, 15000);
    if (res.status >= 400) {
      throw new Error(`Mihomo reload failed (${res.status}): ${res.text}`);
    }
    setTimeout(() => this.restartLogStream(), 300);
    return true;
  }

  startLogStream() {
    if (this.stopped || this.logReq) return;
    let opts;
    try {
      opts = this._buildRequestOptions('/logs?level=info', 'GET');
    } catch {
      return;
    }
    let leftover = '';
    const req = http.request(opts, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        leftover += chunk;
        const lines = leftover.split('\n');
        leftover = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed);
            this.logBuffer.push({ ts: Date.now(), type: parsed.type, payload: parsed.payload || '' });
          } catch {
            this.logBuffer.push({ ts: Date.now(), type: 'raw', payload: trimmed });
          }
          if (this.logBuffer.length > this.maxLogs) {
            this.logBuffer.splice(0, this.logBuffer.length - this.maxLogs);
          }
        }
      });
      res.on('end', () => {
        this.logReq = null;
        this._scheduleLogReconnect();
      });
      res.on('error', () => {
        this.logReq = null;
        this._scheduleLogReconnect();
      });
    });
    req.on('error', () => {
      this.logReq = null;
      this._scheduleLogReconnect();
    });
    req.end();
    this.logReq = req;
  }

  restartLogStream() {
    if (this.logReconnectTimer) {
      clearTimeout(this.logReconnectTimer);
      this.logReconnectTimer = null;
    }
    if (this.logReq) {
      try {
        this.logReq.destroy();
      } catch {
        // ignore
      }
      this.logReq = null;
    }
    this.startLogStream();
  }

  _scheduleLogReconnect() {
    if (this.stopped || this.logReconnectTimer) return;
    this.logReconnectTimer = setTimeout(() => {
      this.logReconnectTimer = null;
      this.startLogStream();
    }, 1500);
  }

  findLogBySourcePort(localPort, sinceTs = 0) {
    const needle = `:${localPort}(`;
    const altNeedle = `:${localPort} `;
    for (let i = this.logBuffer.length - 1; i >= 0; i--) {
      const entry = this.logBuffer[i];
      if (entry.ts < sinceTs - 1000) break;
      if (entry.payload.includes(needle) || entry.payload.includes(altNeedle)) {
        return entry;
      }
    }
    return null;
  }

  stop() {
    this.stopped = true;
    if (this.logReconnectTimer) clearTimeout(this.logReconnectTimer);
    if (this.logReq) {
      try {
        this.logReq.destroy();
      } catch {
        // ignore
      }
      this.logReq = null;
    }
  }
}

module.exports = { MihomoClient };
