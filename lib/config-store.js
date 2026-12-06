const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const yaml = require('js-yaml');

const MULTI_PART_TLDS = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp',
  'com.hk', 'org.hk', 'edu.hk', 'gov.hk',
  'com.tw', 'org.tw', 'edu.tw', 'gov.tw',
  'com.sg', 'com.au', 'co.kr', 'co.nz', 'com.br', 'com.my',
]);

function isIPv4(host) {
  return /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host);
}

function getRootDomain(host) {
  const clean = (host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!clean || isIPv4(clean) || !clean.includes('.')) return clean;
  const parts = clean.split('.');
  if (parts.length <= 2) return clean;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function generateRuleUid() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(11);
  let out = 'r';
  for (let i = 0; i < bytes.length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

class ClashVergeStore {
  constructor(customAppDir) {
    this.customAppDir = customAppDir || process.env.CLASH_VERGE_DIR || '';
    this.installDir = null;
    this.isPortable = false;
    this.appDir = '';
    this.mihomoExe = null;
    this._lastDiscoverTs = 0;
    this.discover(true);
  }

  /**
   * Auto-discover Clash Verge Rev install dir (from running process, Start Menu shortcut, or common paths),
   * detect Portable mode (.config\PORTABLE), and locate verge-mihomo.exe.
   */
  discover(force = false) {
    const now = Date.now();
    if (!force && this.appDir && now - this._lastDiscoverTs < 15000) {
      return;
    }
    this._lastDiscoverTs = now;

    this.installDir = this._detectInstallDir();

    // Detect portable mode if user didn't explicitly override CLASH_VERGE_DIR
    if (this.customAppDir) {
      this.appDir = this.customAppDir;
      this.isPortable = false;
    } else {
      const portableConfigDir = this.installDir ? path.join(this.installDir, '.config') : '';
      const portableMarker = portableConfigDir ? path.join(portableConfigDir, 'PORTABLE') : '';
      if (portableMarker && fs.existsSync(portableMarker) && fs.existsSync(portableConfigDir)) {
        this.appDir = portableConfigDir;
        this.isPortable = true;
      } else {
        this.appDir = path.join(
          process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
          'io.github.clash-verge-rev.clash-verge-rev'
        );
        this.isPortable = false;
      }
    }

    this.mihomoExe = this._findMihomoExe();
  }

  _detectInstallDir() {
    if (process.env.MIHOMO_EXE && fs.existsSync(process.env.MIHOMO_EXE)) {
      return path.dirname(process.env.MIHOMO_EXE);
    }

    // 1. Inspect running Clash Verge / Mihomo processes (works on any drive letter)
    if (process.platform === 'win32') {
      try {
        const ps = [
          "$p = Get-Process -Name 'clash-verge','verge-mihomo','verge-mihomo-alpha' -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1;",
          'if ($p) { Split-Path -Parent $p.Path }',
        ].join(' ');
        const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
          encoding: 'utf8',
          timeout: 3000,
          windowsHide: true,
        }).trim();
        if (out && fs.existsSync(out)) return out;
      } catch {
        // fallback below
      }

      // 2. Inspect Start Menu shortcuts
      const shortcuts = [
        'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Clash Verge.lnk',
        path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Clash Verge.lnk'),
      ].filter((p) => p && fs.existsSync(p));

      for (const lnk of shortcuts) {
        try {
          const escaped = lnk.replace(/'/g, "''");
          const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${escaped}').TargetPath; if($s){Split-Path -Parent $s}`;
          const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
            encoding: 'utf8',
            timeout: 3000,
            windowsHide: true,
          }).trim();
          if (out && fs.existsSync(out)) return out;
        } catch {
          // ignore
        }
      }
    }

    // 3. Common default installation paths
    const commonDirs = [
      'C:\\Program Files\\Clash Verge',
      'C:\\Program Files (x86)\\Clash Verge',
      'D:\\Clash Verge',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Clash Verge'),
    ].filter(Boolean);

    for (const dir of commonDirs) {
      if (fs.existsSync(path.join(dir, 'verge-mihomo.exe')) || fs.existsSync(path.join(dir, 'clash-verge.exe'))) {
        return dir;
      }
    }
    return null;
  }

  _findMihomoExe() {
    const candidates = [
      process.env.MIHOMO_EXE,
      this.installDir ? path.join(this.installDir, 'verge-mihomo.exe') : null,
      this.installDir ? path.join(this.installDir, 'verge-mihomo-alpha.exe') : null,
      'C:\\Program Files\\Clash Verge\\verge-mihomo.exe',
      'C:\\Program Files (x86)\\Clash Verge\\verge-mihomo.exe',
      'D:\\Clash Verge\\verge-mihomo.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Clash Verge', 'verge-mihomo.exe'),
    ].filter(Boolean);

    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  getPaths() {
    return {
      appDir: this.appDir,
      installDir: this.installDir,
      profilesYaml: path.join(this.appDir, 'profiles.yaml'),
      clashVergeYaml: path.join(this.appDir, 'clash-verge.yaml'),
      vergeYaml: path.join(this.appDir, 'verge.yaml'),
      profilesDir: path.join(this.appDir, 'profiles'),
      mihomoExe: this.mihomoExe,
    };
  }

  readYaml(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return yaml.load(raw) || {};
  }

  getRuntimeInfo(forceDiscover = false) {
    this.discover(forceDiscover);
    const paths = this.getPaths();
    const profilesDoc = this.readYaml(paths.profilesYaml) || {};
    const vergeDoc = this.readYaml(paths.vergeYaml) || {};
    const clashDoc = this.readYaml(paths.clashVergeYaml) || {};

    const currentUid = profilesDoc.current || '';
    const items = Array.isArray(profilesDoc.items) ? profilesDoc.items : [];
    const currentItem = items.find((i) => i.uid === currentUid) || null;

    const rulesUid = currentItem && currentItem.option ? currentItem.option.rules : null;
    const rulesItem = rulesUid ? items.find((i) => i.uid === rulesUid) : null;
    const rulesFile = rulesItem && rulesItem.file ? path.join(paths.profilesDir, rulesItem.file) : null;

    const mixedPort = clashDoc['mixed-port'] || vergeDoc.verge_mixed_port || 7897;
    const pipePath = clashDoc['external-controller-pipe'] || '\\\\.\\pipe\\verge-mihomo';
    const externalController = clashDoc['external-controller'] || '';
    const secret = clashDoc.secret || '';

    return {
      appDir: this.appDir,
      appDirExists: fs.existsSync(this.appDir),
      installDir: this.installDir,
      isPortable: this.isPortable,
      mihomoExe: this.mihomoExe,
      mixedPort,
      pipePath,
      externalController,
      secret,
      mode: clashDoc.mode || 'rule',
      profile: currentItem
        ? {
            uid: currentItem.uid,
            name: currentItem.name || currentItem.uid,
            file: path.join(paths.profilesDir, currentItem.file || ''),
            rulesUid,
            rulesFile,
          }
        : null,
    };
  }

  /**
   * Ensure the active profile has a bound rules override YAML file (type: rules).
   * If missing (e.g. freshly imported local profile), automatically create and register it in profiles.yaml.
   */
  ensureActiveProfileRulesFile() {
    const paths = this.getPaths();
    const profilesDoc = this.readYaml(paths.profilesYaml);
    if (!profilesDoc || !profilesDoc.current || !Array.isArray(profilesDoc.items)) {
      throw new Error(`未检测到 Clash Verge Rev 的有效订阅配置：${paths.profilesYaml}`);
    }

    const currentItem = profilesDoc.items.find((i) => i.uid === profilesDoc.current);
    if (!currentItem) {
      throw new Error(`在 profiles.yaml 中未找到当前激活订阅 (${profilesDoc.current})`);
    }

    if (!currentItem.option || typeof currentItem.option !== 'object') {
      currentItem.option = {};
    }

    let rulesUid = currentItem.option.rules;
    let rulesItem = rulesUid ? profilesDoc.items.find((i) => i.uid === rulesUid) : null;

    if (!rulesUid || !rulesItem || !rulesItem.file) {
      rulesUid = generateRuleUid();
      const fileName = `${rulesUid}.yaml`;
      rulesItem = {
        uid: rulesUid,
        type: 'rules',
        name: null,
        file: fileName,
        updated: Math.floor(Date.now() / 1000),
      };
      currentItem.option.rules = rulesUid;
      profilesDoc.items.push(rulesItem);

      const backupProfiles = `${paths.profilesYaml}.bak-route-inspector`;
      if (!fs.existsSync(backupProfiles) && fs.existsSync(paths.profilesYaml)) {
        fs.copyFileSync(paths.profilesYaml, backupProfiles);
      }
      const serializedProfiles =
        '# Profiles Config for Clash Verge\n\n' +
        yaml.dump(profilesDoc, { lineWidth: -1, noRefs: true });
      fs.writeFileSync(paths.profilesYaml, serializedProfiles, 'utf8');
    }

    if (!fs.existsSync(paths.profilesDir)) {
      fs.mkdirSync(paths.profilesDir, { recursive: true });
    }
    const rulesFile = path.join(paths.profilesDir, rulesItem.file);
    if (!fs.existsSync(rulesFile)) {
      const emptyTemplate =
        '# Profile Enhancement Rules Template for Clash Verge\n\nprepend: []\nappend: []\ndelete: []\n';
      fs.writeFileSync(rulesFile, emptyTemplate, 'utf8');
    }

    return rulesFile;
  }

  readCustomRules() {
    const info = this.getRuntimeInfo();
    if (!info.profile || !info.profile.rulesFile || !fs.existsSync(info.profile.rulesFile)) {
      return { rulesFile: info.profile ? info.profile.rulesFile : null, prepend: [], append: [], delete: [] };
    }
    const doc = this.readYaml(info.profile.rulesFile) || {};
    return {
      rulesFile: info.profile.rulesFile,
      prepend: Array.isArray(doc.prepend) ? doc.prepend.map(String) : [],
      append: Array.isArray(doc.append) ? doc.append.map(String) : [],
      delete: Array.isArray(doc.delete) ? doc.delete.map(String) : [],
    };
  }

  validateConfigWithMihomo(tempConfigPath) {
    if (!this.mihomoExe || !fs.existsSync(this.mihomoExe)) {
      return { skipped: true, ok: true, output: 'verge-mihomo.exe not found; skipped binary validation' };
    }
    try {
      const stdout = execFileSync(this.mihomoExe, ['-d', this.appDir, '-t', '-f', tempConfigPath], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
      return { skipped: false, ok: true, output: stdout.trim() };
    } catch (err) {
      const detail = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim();
      return { skipped: false, ok: false, output: detail };
    }
  }

  _buildUpdatedClashConfig(oldPrepend, newPrepend) {
    const clashPath = this.getPaths().clashVergeYaml;
    const clashDoc = this.readYaml(clashPath);
    if (!clashDoc || typeof clashDoc !== 'object') {
      throw new Error(`无法读取当前运行配置文件: ${clashPath}`);
    }

    const currentRules = Array.isArray(clashDoc.rules) ? clashDoc.rules.map(String) : [];

    // Strip old prepend rules from the leading prefix of currentRules
    const oldSet = new Set(oldPrepend);
    let idx = 0;
    while (idx < currentRules.length && oldSet.has(currentRules[idx])) {
      idx++;
    }
    const baseRules = currentRules.slice(idx);

    const newSet = new Set(newPrepend);
    const cleanedBase = baseRules.filter((r, i) => !(i < newPrepend.length && newSet.has(r)));

    clashDoc.rules = [...newPrepend, ...cleanedBase];
    return clashDoc;
  }

  /**
   * Atomically validate and commit updated prepend rules to:
   * 1. Active profile's rules override file (auto-created if missing)
   * 2. Active merged config (clash-verge.yaml) for immediate Mihomo hot-reload
   */
  commitPrependRules(newPrepend) {
    this.discover(false);
    const rulesFile = this.ensureActiveProfileRulesFile();
    const currentCustom = this.readCustomRules();
    const oldPrepend = currentCustom.prepend;

    // 1. Build merged clash-verge.yaml in memory and validate via verge-mihomo -t
    const updatedClashDoc = this._buildUpdatedClashConfig(oldPrepend, newPrepend);
    const serializedClash =
      '# Generated by Clash Verge (rules synced by Clash Route Inspector)\n\n' +
      yaml.dump(updatedClashDoc, { lineWidth: -1, noRefs: true, quotingType: "'" });

    const tempPath = path.join(os.tmpdir(), `clash-route-inspector-check-${Date.now()}.yaml`);
    let validation = { skipped: true, ok: true };
    try {
      fs.writeFileSync(tempPath, serializedClash, 'utf8');
      validation = this.validateConfigWithMihomo(tempPath);
      if (!validation.ok) {
        throw new Error(`Mihomo 配置校验失败，已中止写入：\n${validation.output}`);
      }
    } finally {
      if (fs.existsSync(tempPath)) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore
        }
      }
    }

    // 2. Persist to profile rules override file
    const rulesOverrideDoc = {
      prepend: newPrepend,
      append: currentCustom.append,
      delete: currentCustom.delete,
    };
    const serializedRulesOverride =
      '# Profile Enhancement Rules Template for Clash Verge\n\n' +
      yaml.dump(rulesOverrideDoc, { lineWidth: -1, noRefs: true });
    fs.writeFileSync(rulesFile, serializedRulesOverride, 'utf8');

    // 3. Backup clash-verge.yaml once and update it for hot-reload
    const clashPath = this.getPaths().clashVergeYaml;
    const backupPath = `${clashPath}.bak-route-inspector`;
    if (!fs.existsSync(backupPath) && fs.existsSync(clashPath)) {
      fs.copyFileSync(clashPath, backupPath);
    }
    fs.writeFileSync(clashPath, serializedClash, 'utf8');

    return {
      rulesFile,
      clashVergeYaml: clashPath,
      prepend: newPrepend,
      validationSkipped: Boolean(validation.skipped),
    };
  }
}

function parseRuleString(ruleStr) {
  const parts = String(ruleStr || '').split(',').map((s) => s.trim());
  return {
    raw: String(ruleStr || '').trim(),
    type: parts[0] || '',
    match: parts[1] || '',
    policy: parts[2] || '',
    extra: parts.slice(3).join(','),
  };
}

function buildRuleString(matchType, matchValue, policy) {
  const cleanType = String(matchType || 'DOMAIN-SUFFIX').trim().toUpperCase();
  const cleanVal = String(matchValue || '').trim();
  const cleanPolicy = String(policy || '').trim();
  if (!cleanVal || !cleanPolicy) {
    throw new Error('匹配值与目标策略不能为空');
  }
  const allowed = new Set(['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR']);
  if (!allowed.has(cleanType)) {
    throw new Error(`不支持的规则类型: ${cleanType}`);
  }
  if (cleanType === 'IP-CIDR') {
    const cidr = cleanVal.includes('/') ? cleanVal : `${cleanVal}/32`;
    return `IP-CIDR,${cidr},${cleanPolicy},no-resolve`;
  }
  return `${cleanType},${cleanVal},${cleanPolicy}`;
}

module.exports = {
  ClashVergeStore,
  getRootDomain,
  isIPv4,
  parseRuleString,
  buildRuleString,
};
