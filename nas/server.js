// OneCloud NAS web app (PC + phone unified) with own accounts, roles and private folders.
// Ports: 80 and 8081 by default (env NAS_PORTS). Shared root /mnt/usb, private root /srv/nas-private.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');

const PORTS = String(process.env.NAS_PORTS || process.env.NAS_MOBILE_PORT || '80,8081')
  .split(',').map((s) => parseInt(s, 10)).filter((n) => n > 0);
const SHARED_ROOT = process.env.NAS_SHARED || '/mnt/usb';
const PRIVATE_ROOT = process.env.NAS_PRIVATE || '/srv/nas-private';
const PUBLIC_DIR = path.join(__dirname, 'public');
const USERS_FILE = process.env.NAS_USERS || path.join(__dirname, 'users.json');
const MCP_HEALTH_URL = process.env.NAS_MCP_HEALTH || 'http://127.0.0.1:8933/health';
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const SETTINGS_FILE = process.env.NAS_SETTINGS || path.join(__dirname, 'settings.json');
const DEFAULT_SETTINGS = { siteName: '玩客云 NAS', announcement: '', allowUserUpload: true, allowUserDelete: true, allowUserMkdir: true };
let SETTINGS = Object.assign({}, DEFAULT_SETTINGS);

function loadSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (s && typeof s === 'object') SETTINGS = Object.assign({}, DEFAULT_SETTINGS, s);
  } catch (e) {}
}
function saveSettings() {
  const tmp = SETTINGS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(SETTINGS, null, 2));
  fs.renameSync(tmp, SETTINGS_FILE);
  try { fs.chmodSync(SETTINGS_FILE, 0o600); } catch (e) {}
}
// Per-mount usage assignment: { mounts: { usb: { role: 'shared'|'user'|'admin', user: '', label: '' } } }
const STORAGE_FILE = process.env.NAS_STORAGE || path.join(__dirname, 'storage.json');
let STORAGE = { mounts: {} };
function loadStorage() {
  try {
    const s = JSON.parse(fs.readFileSync(STORAGE_FILE, 'utf8'));
    if (s && typeof s === 'object' && s.mounts && typeof s.mounts === 'object') STORAGE = { mounts: s.mounts };
  } catch (e) {}
}
function saveStorage() {
  try {
    const tmp = STORAGE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(STORAGE, null, 2));
    fs.renameSync(tmp, STORAGE_FILE);
    try { fs.chmodSync(STORAGE_FILE, 0o600); } catch (e) {}
  } catch (e) { throw err(500, '保存存储设置失败: ' + e.message); }
}
function runCmd(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeout || 6000 }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: String(stdout || ''), err: String(stderr || '') });
    });
  });
}
const THUMB_DIR = process.env.NAS_THUMBS || path.join(__dirname, 'thumbs');
const THUMB_PY = path.join(__dirname, 'thumb.py');
const THUMB_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const thumbQueue = [];
const thumbJobs = new Map();
let thumbActive = 0, thumbCount = 0;
function pruneThumbs() {
  try {
    const files = fs.readdirSync(THUMB_DIR).filter((f) => f.endsWith('.jpg'));
    if (files.length <= 4000) return;
    const arr = files.map((f) => { const p = path.join(THUMB_DIR, f); let t = 0; try { t = fs.statSync(p).mtimeMs; } catch (e) {} return { p, t }; });
    arr.sort((a, b) => a.t - b.t);
    for (let i = 0; i < 1000; i++) { try { fs.unlinkSync(arr[i].p); } catch (e) {} }
  } catch (e) {}
}
function pumpThumbs() {
  while (thumbActive < 2 && thumbQueue.length) {
    const job = thumbQueue.shift();
    thumbActive++;
    try { fs.mkdirSync(THUMB_DIR, { recursive: true }); } catch (e) {}
    execFile('python3', [THUMB_PY, job.abs, job.dest, String(job.size)], { timeout: 30000 }, (error, stdout, stderr) => {
      thumbActive--;
      if (error || !fs.existsSync(job.dest)) {
        try { fs.unlinkSync(job.dest); } catch (e) {}
        job.reject(new Error(error ? String(stderr || error.message).slice(0, 200) : 'no thumbnail'));
      } else {
        thumbCount++;
        if (thumbCount % 100 === 0) pruneThumbs();
        job.resolve(job.dest);
      }
      pumpThumbs();
    });
  }
}
function buildThumb(abs, size, key) {
  const dest = path.join(THUMB_DIR, key + '.jpg');
  if (fs.existsSync(dest)) return Promise.resolve(dest);
  if (thumbJobs.has(key)) return thumbJobs.get(key);
  const job = new Promise((resolve, reject) => { thumbQueue.push({ abs, dest, size, resolve, reject }); pumpThumbs(); });
  thumbJobs.set(key, job);
  job.then(() => thumbJobs.delete(key), () => thumbJobs.delete(key));
  return job;
}
const SVC_UNITS = { 'nas-mobile': 'nas-mobile', 'ling-mcp': 'ling-mcp', 'smb': 'smbd', 'nmb': 'nmbd', 'ssh': 'ssh', 'tailscale': 'tailscaled', 'nftables': 'nftables' };

function err(code, msg) { const e = new Error(msg); e.code = code; return e; }
function sendJson(res, code, obj) {
  if (res.headersSent) { try { res.end(); } catch (e) {} return; }
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': b.length });
  res.end(b);
}
function readJson(req, limit) {
  limit = limit || 262144;
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(err(413, '请求过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(err(400, 'JSON 格式错误')); } });
    req.on('error', reject);
  });
}

// ---------------- users ----------------
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 32).toString('hex'); }
function makeUser(pw, role) { const salt = crypto.randomBytes(12).toString('hex'); return { salt, hash: hashPw(pw, salt), role: role === 'admin' ? 'admin' : 'user', created: Math.floor(Date.now() / 1000) }; }
function verifyPw(u, pw) { try { return crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex')); } catch (e) { return false; } }
let DB = { users: {} };
function saveUsers() {
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(DB, null, 2));
  fs.renameSync(tmp, USERS_FILE);
  try { fs.chmodSync(USERS_FILE, 0o600); } catch (e) {}
}
function privateDirOf(name) { return path.join(PRIVATE_ROOT, name); }
function ensurePrivateDir(name) { try { fs.mkdirSync(privateDirOf(name), { recursive: true }); } catch (e) {} }
function loadUsers() {
  try { fs.mkdirSync(SHARED_ROOT, { recursive: true }); } catch (e) {}
  try { fs.mkdirSync(PRIVATE_ROOT, { recursive: true }); } catch (e) {}
  let created = false;
  if (fs.existsSync(USERS_FILE)) {
    try { DB = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); if (!DB.users) DB.users = {}; }
    catch (e) { console.error('users.json broken: ' + e.message); DB = { users: {} }; }
  }
  if (!Object.keys(DB.users).length) {
    DB.users.admin = makeUser(process.env.NAS_ADMIN_PW || 'nas1234', 'admin');
    DB.users.guest = makeUser(process.env.NAS_GUEST_PW || 'guest1234', 'user');
    created = true;
  }
  for (const n of Object.keys(DB.users)) ensurePrivateDir(n);
  if (created) saveUsers();
}
const sessions = new Map();
function pruneSessions() { const now = Date.now(); for (const [k, v] of sessions) if (now - v.last > SESSION_TTL) sessions.delete(k); }
function auth(req, u) {
  let token = '';
  const h = req.headers.authorization || '';
  if (h.indexOf('Bearer ') === 0) token = h.slice(7).trim();
  if (!token) token = String(req.headers['x-auth'] || '');
  if (!token && u) token = u.searchParams.get('token') || '';
  if (!token) throw err(401, '未登录');
  const s = sessions.get(token);
  if (!s) throw err(401, '未登录或登录已过期');
  if (Date.now() - s.last > SESSION_TTL) { sessions.delete(token); throw err(401, '登录已过期'); }
  const uu = DB.users[s.name];
  if (!uu) { sessions.delete(token); throw err(401, '账号不存在'); }
  s.last = Date.now();
  return { name: s.name, role: uu.role === 'admin' ? 'admin' : 'user' };
}

// ---------------- paths ----------------
function safeRel(rel) {
  const parts = String(rel || '').replace(/\\/g, '/').split('/').filter(Boolean);
  for (const p of parts) { if (p === '.' || p === '..' || p.indexOf('\0') >= 0) throw err(400, '非法路径'); }
  return parts.join('/');
}
function safeName(name) {
  const n = String(name || '').trim();
  if (!n || n === '.' || n === '..' || /[\/\\\0]/.test(n)) throw err(400, '非法名称');
  return n;
}
function baseFor(user, rootSpec) {
  rootSpec = String(rootSpec || 'shared');
  if (rootSpec === 'shared') {
    const m = sharedMount();
    if (!m) throw err(409, '共享区未分配或硬盘未挂载，请管理员在“管理 → 存储与挂载”中设置');
    return m.mountpoint;
  }
  if (rootSpec === 'private') {
    return privateDirOf(user.name);
  }
  if (rootSpec.indexOf('private:') === 0) {
    const n = safeName(rootSpec.slice(8));
    if (user.role !== 'admin' && n !== user.name) throw err(403, '无权访问此私人文件夹');
    if (!DB.users[n]) throw err(404, '用户不存在');
    return privateDirOf(n);
  }
  if (rootSpec.indexOf('mount:') === 0) {
    if (user.role !== 'admin') throw err(403, '无权访问此硬盘');
    const n = safeName(rootSpec.slice(6));
    const mm = effectiveStorage().find((x) => x.name === n);
    if (!mm) throw err(404, '硬盘未挂载或不存在');
    return mm.mountpoint;
  }
  throw err(400, '未知目录');
}
function fullPath(user, rootSpec, rel) {
  const base = baseFor(user, rootSpec);
  const r = safeRel(rel);
  const abs = r ? path.join(base, r) : base;
  if (abs !== base && abs.indexOf(base + path.sep) !== 0) throw err(403, '越界路径');
  return abs;
}
function joinRel(dir, name) { return dir ? dir + '/' + name : name; }

// ---------------- helpers ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
};
function mimeOf(p) { return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream'; }
function diskInfo(p) {
  try { const s = fs.statfsSync(p); const total = Number(s.bsize) * Number(s.blocks); const free = Number(s.bsize) * Number(s.bavail); return { path: p, total, free, used: total - free }; }
  catch (e) { return { path: p, error: e.message }; }
}
// Mounts under /mnt (e.g. /mnt/usb, /mnt/ai), each with an effective role:
// shared (shared folder), user (assigned to one user as private folder), admin (admin-only extra drive).
function rawMounts() {
  const map = new Map();
  try {
    const lines = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
    for (const ln of lines) {
      const parts = ln.split(' ');
      if (parts.length < 10) continue;
      const mp = parts[4].replace(/\\040/g, ' ');
      if (!/^\/mnt\/[^/]+$/.test(mp)) continue;
      const dash = parts.indexOf('-');
      const fstype = dash >= 0 ? parts[dash + 1] || '' : '';
      const name = path.basename(mp);
      const di = diskInfo(mp);
      map.set(name, { name, root: 'mount:' + name, mountpoint: mp, fstype, total: di.total || 0, free: di.free || 0, used: di.used || 0 });
    }
  } catch (e) {}
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}
function effectiveStorage() {
  const conf = (STORAGE && STORAGE.mounts) || {};
  return rawMounts().map((m) => {
    const c = conf[m.name] || {};
    let role = c.role === 'shared' ? 'shared' : ((c.role === 'admin' || c.role === 'user') ? 'admin' : (m.mountpoint === SHARED_ROOT ? 'shared' : 'admin'));
    return Object.assign({}, m, { role, user: '', label: String(c.label || '') });
  });
}
function sharedMount() { return effectiveStorage().find((x) => x.role === 'shared') || null; }
function sharedLabelOf() { const m = sharedMount(); return (m && m.label) || '共享文件夹'; }
function privateLabelOf() { return '我的私人文件夹'; }
function listMounts() {
  return effectiveStorage().filter((x) => x.role !== 'shared');
}
function syncSmbShared(mp) {
  try {
    const f = '/etc/samba/smb.conf';
    if (!fs.existsSync(f)) return false;
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    let inNas = false, changed = false;
    for (let i = 0; i < lines.length; i++) {
      const sec = /^\s*\[([^\]]+)\]\s*$/.exec(lines[i]);
      if (sec) { inNas = sec[1].trim().toLowerCase() === 'nas'; continue; }
      if (inNas && /^\s*path\s*=/.test(lines[i])) {
        if (lines[i].replace(/\s+/g, '') !== 'path=' + mp) { lines[i] = '   path = ' + mp; changed = true; }
        inNas = false;
      }
    }
    if (!changed) return false;
    try { fs.copyFileSync(f, f + '.bak-' + Math.floor(Date.now() / 1000)); } catch (e) {}
    fs.writeFileSync(f, lines.join('\n'));
    return true;
  } catch (e) { return false; }
}
function dirSize(p) {
  let total = 0, files = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let list;
    try { list = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const d of list) {
      const fp = path.join(cur, d.name);
      if (d.isDirectory()) stack.push(fp);
      else { try { total += fs.statSync(fp).size; files++; } catch (e) {} }
    }
  }
  return { size: total, files };
}
function tcpOk(port) {
  return new Promise((resolve) => {
    const sock = require('net').connect({ host: '127.0.0.1', port, timeout: 900 });
    let done = false;
    const fin = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(v); };
    sock.on('connect', () => fin(true));
    sock.on('timeout', () => fin(false));
    sock.on('error', () => fin(false));
  });
}
function mcpOk() {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(MCP_HEALTH_URL); } catch (e) { return resolve(false); }
    const r = http.get(url, { timeout: 1200 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    r.on('timeout', () => { r.destroy(); resolve(false); });
    r.on('error', () => resolve(false));
  });
}
async function adminStatus() {
  let tempC = null;
  try { tempC = Number(fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8').trim()) / 1000; } catch (e) {}
  const [mcp, ssh, smb, ts] = await Promise.all([mcpOk(), tcpOk(22), tcpOk(445), runCmd('tailscale', ['ip', '-4'], 3000)]);
  const ips = [];
  const net = os.networkInterfaces();
  for (const name of Object.keys(net)) for (const x of net[name] || []) {
    if (x.family === 'IPv4' || x.family === 4) ips.push({ name, address: x.address, internal: !!x.internal });
  }
  const sm = sharedMount();
  return {
    hostname: os.hostname(), kernel: os.release(), arch: os.arch(), node: process.version,
    uptime: os.uptime(), load: os.loadavg().map((x) => Number(x.toFixed(2))), cores: os.cpus().length,
    memTotal: os.totalmem(), memFree: os.freemem(), tempC,
    shared: sm ? diskInfo(sm.mountpoint) : { path: '', total: 0, free: 0, used: 0, error: '共享区未分配或未挂载' },
    sharedLabel: sharedLabelOf(), sharedName: sm ? sm.name : '',
    private: diskInfo(PRIVATE_ROOT),
    services: { mcp, ssh, smb },
    ips,
    tailscaleIp: ts.ok ? (ts.out.trim().split(/\s+/)[0] || '') : '',
  };
}

// ---------------- disks (admin mount manager) ----------------
const MOUNT_TYPES = { ntfs: 'ntfs3', ntfs3: 'ntfs3', exfat: 'exfat', vfat: 'vfat', ext2: 'ext2', ext3: 'ext3', ext4: 'ext4', btrfs: 'btrfs', xfs: 'xfs', f2fs: 'f2fs' };
const MOUNT_OPTS = {
  ntfs3: 'rw,uid=1000,gid=1000,dmask=0002,fmask=0002,noatime',
  exfat: 'rw,uid=1000,gid=1000,umask=002,noatime',
  vfat: 'rw,uid=1000,gid=1000,umask=002,noatime',
  ext2: 'rw,noatime', ext3: 'rw,noatime', ext4: 'rw,noatime', btrfs: 'rw,noatime', xfs: 'rw,noatime', f2fs: 'rw,noatime',
};
async function listDisks() {
  const r = await runCmd('lsblk', ['-J', '-b', '-o', 'NAME,TYPE,SIZE,FSTYPE,LABEL,UUID,MOUNTPOINT,MODEL,TRAN'], 6000);
  if (!r.ok) throw err(500, '读取磁盘失败: ' + (r.err || r.out || 'unknown').slice(0, 200));
  let raw;
  try { raw = JSON.parse(r.out); } catch (e) { throw err(500, '磁盘列表解析失败'); }
  let fstab = '';
  try { fstab = fs.readFileSync('/etc/fstab', 'utf8'); } catch (e) {}
  const fstabMp = new Set(), fstabSpec = new Set();
  for (const line of fstab.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.charAt(0) === '#') continue;
    const f = s.split(/\s+/);
    if (f.length >= 2) { fstabMp.add(f[1]); fstabSpec.add(f[0]); }
  }
  const out = [];
  function walk(d, model, tran) {
    const mp = d.mountpoint && d.mountpoint !== '[SWAP]' ? d.mountpoint : '';
    out.push({
      name: d.name, path: '/dev/' + d.name, type: d.type, size: Number(d.size) || 0,
      fstype: d.fstype || '', label: d.label || '', uuid: d.uuid || '', mountpoint: mp,
      model: d.model || model || '', tran: d.tran || tran || '',
      persistent: !!(mp && (fstabMp.has(mp) || fstabSpec.has('UUID=' + (d.uuid || '')) || fstabSpec.has('/dev/' + d.name))),
    });
    for (const c of d.children || []) walk(c, d.model || model || '', d.tran || tran || '');
  }
  for (const d of raw.blockdevices || []) walk(d, '', '');
  return out;
}
function writeFstab(text) {
  try { fs.copyFileSync('/etc/fstab', '/etc/fstab.bak-' + Math.floor(Date.now() / 1000)); } catch (e) {}
  const tmp = '/etc/fstab.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, '/etc/fstab');
  try { fs.chmodSync('/etc/fstab', 0o644); } catch (e) {}
}
function fstabAdd(mountpoint, line, device) {
  const um = /^UUID=([^\s]+)/.exec(line);
  const uuid = um ? um[1] : '';
  const lines = fs.readFileSync('/etc/fstab', 'utf8').split(/\r?\n/).filter((l) => {
    const s = l.trim();
    if (!s || s.charAt(0) === '#') return true;
    const f = s.split(/\s+/);
    if (f.length < 2) return false;
    if (f[1] === mountpoint) return false;
    if (uuid && f[0] === 'UUID=' + uuid) return false;
    if (device && f[0] === device) return false;
    return true;
  });
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  lines.push(line);
  writeFstab(lines.join('\n') + '\n');
}
function fstabRemove(mountpoint, device) {
  const lines = fs.readFileSync('/etc/fstab', 'utf8').split(/\r?\n/).filter((l) => {
    const s = l.trim();
    if (!s || s.charAt(0) === '#') return true;
    const f = s.split(/\s+/);
    if (f.length < 2) return false;
    if (f[1] === mountpoint) return false;
    if (device && f[0] === device) return false;
    return true;
  });
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  writeFstab(lines.join('\n') + '\n');
}

// ---------------- HTTP ----------------
function applyCors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,X-Auth,Content-Type,X-File-Name,Range,X-Requested-With');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Content-Disposition');
}

async function handle(req, res) {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end(); }
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const p = u.pathname;

  // static
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (p === '/' || p === '/index.html' || p === '/app.js' || p === '/favicon.ico' || p === '/manifest.json') {
      let rel = p === '/' ? '/index.html' : p;
      const abs = path.normalize(path.join(PUBLIC_DIR, rel));
      if (abs.indexOf(PUBLIC_DIR) !== 0) { res.writeHead(403); return res.end('forbidden'); }
      let data;
      try { data = fs.readFileSync(abs); } catch (e) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
      res.writeHead(200, { 'content-type': mimeOf(abs), 'cache-control': 'no-store' });
      return res.end(req.method === 'HEAD' ? undefined : data);
    }
  }

  if (p === '/ping' || p === '/health') { return sendJson(res, 200, { ok: true, app: 'onecloud-nas', name: 'OneCloud NAS' }); }

  if (p === '/api/settings' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true, siteName: SETTINGS.siteName, announcement: SETTINGS.announcement,
      allowUserUpload: SETTINGS.allowUserUpload, allowUserDelete: SETTINGS.allowUserDelete, allowUserMkdir: SETTINGS.allowUserMkdir,
      sharedLabel: sharedLabelOf(),
    });
  }

  if (p === '/api/login' && req.method === 'POST') {
    const b = await readJson(req).catch(() => ({}));
    const name = String(b.username || '').trim();
    const pw = String(b.password || '');
    const uu = DB.users[name];
    if (!uu || !verifyPw(uu, pw)) throw err(401, '用户名或密码错误');
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, { name, last: Date.now() });
    pruneSessions();
    return sendJson(res, 200, { ok: true, token, user: { name, role: uu.role }, labels: { shared: sharedLabelOf(), private: privateLabelOf(name) } });
  }

  if (p === '/api/logout' && req.method === 'POST') {
    try { const a = auth(req, u); const h = req.headers.authorization || ''; const t = h.indexOf('Bearer ') === 0 ? h.slice(7).trim() : String(req.headers['x-auth'] || ''); if (t) sessions.delete(t); } catch (e) {}
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/me' && req.method === 'GET') {
    const a = auth(req, u);
    return sendJson(res, 200, { ok: true, user: a, base: 'onecloud-nas', labels: { shared: sharedLabelOf(), private: privateLabelOf(a.name) } });
  }

  // ---- file API ----
  if (p === '/api/mounts' && req.method === 'GET') {
    const a = auth(req, u);
    if (a.role !== 'admin') return sendJson(res, 200, { ok: true, mounts: [] });
    return sendJson(res, 200, { ok: true, mounts: listMounts() });
  }

  if (p === '/api/list' && req.method === 'GET') {
    const a = auth(req, u);
    const root = u.searchParams.get('root') || 'shared';
    const rel = safeRel(u.searchParams.get('path') || '');
    const abs = fullPath(a, root, rel);
    const st = fs.statSync(abs);
    if (!st.isDirectory()) throw err(400, '不是文件夹');
    const entries = [];
    for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
      if (d.name.charAt(0) === '.') continue;
      const fp = path.join(abs, d.name);
      let s;
      try { s = fs.statSync(fp); } catch (e) { continue; }
      entries.push({ name: d.name, isDir: s.isDirectory(), size: s.isDirectory() ? 0 : s.size, mtime: Math.floor(s.mtimeMs / 1000) });
    }
    entries.sort((x, y) => (y.isDir - x.isDir) || x.name.localeCompare(y.name, 'zh-CN'));
    return sendJson(res, 200, { ok: true, root, path: rel, entries, role: a.role, username: a.name });
  }

  if (p === '/api/mkdir' && req.method === 'POST') {
    const a = auth(req, u);
    const b = await readJson(req);
    if (a.role !== 'admin' && String(b.root || 'shared') === 'shared' && !SETTINGS.allowUserMkdir) throw err(403, '管理员已关闭普通用户在共享文件夹新建文件夹');
    const rel = safeRel(b.path || '');
    const name = safeName(b.name);
    const base = fullPath(a, b.root, rel);
    fs.mkdirSync(path.join(base, name));
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/rename' && req.method === 'POST') {
    const a = auth(req, u);
    const b = await readJson(req);
    if (a.role !== 'admin' && !SETTINGS.allowUserDelete) throw err(403, '管理员已关闭普通用户改名/删除权限');
    const abs = fullPath(a, b.root, b.path);
    const parent = fullPath(a, b.root, path.posix.dirname(String(b.path || '').replace(/\\/g, '/')) === '.' ? '' : path.posix.dirname(String(b.path || '').replace(/\\/g, '/')));
    const nn = safeName(b.newName);
    if (abs === fullPath(a, b.root, '')) throw err(400, '不能重命名根目录');
    fs.renameSync(abs, path.join(parent, nn));
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/move' && req.method === 'POST') {
    const a = auth(req, u);
    const b = await readJson(req);
    if (a.role !== 'admin' && !SETTINGS.allowUserDelete) throw err(403, '管理员已关闭普通用户改名/删除/移动权限');
    const rel = safeRel(b.path || '');
    if (!rel) throw err(400, '不能移动根目录');
    const destRoot = String(b.destRoot || b.root || 'shared');
    const destPath = safeRel(b.destPath || '');
    const src = fullPath(a, b.root, rel);
    const destDir = fullPath(a, destRoot, destPath);
    let st, dst;
    try { st = fs.statSync(src); dst = fs.statSync(destDir); } catch (e) { throw err(404, '源文件或目标文件夹不存在'); }
    if (!dst.isDirectory()) throw err(400, '目标不是文件夹');
    if (st.isDirectory() && (destDir === src || destDir.indexOf(src + path.sep) === 0)) throw err(400, '不能把文件夹移动到它自己里面');
    const name = path.basename(src);
    const dest = path.join(destDir, name);
    if (dest === src) throw err(400, '已经在目标位置');
    if (fs.existsSync(dest)) throw err(409, '目标位置已有同名文件或文件夹');
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      if (e.code !== 'EXDEV') throw err(500, '移动失败: ' + e.message);
      fs.cpSync(src, dest, { recursive: true, preserveTimestamps: true });
      fs.rmSync(src, { recursive: true, force: true });
    }
    return sendJson(res, 200, { ok: true, name, destRoot, destPath });
  }

  if (p === '/api/delete' && req.method === 'POST') {
    const a = auth(req, u);
    const b = await readJson(req);
    if (a.role !== 'admin' && !SETTINGS.allowUserDelete) throw err(403, '管理员已关闭普通用户改名/删除权限');
    if (!safeRel(b.path || '')) throw err(400, '不能删除根目录');
    const abs = fullPath(a, b.root, b.path);
    fs.rmSync(abs, { recursive: true, force: true });
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/thumb' && req.method === 'GET') {
    const a = auth(req, u);
    const rel = safeRel(u.searchParams.get('path') || '');
    if (!rel) throw err(400, '缺少文件');
    const abs = fullPath(a, u.searchParams.get('root') || 'shared', rel);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw err(400, '不是文件');
    if (!THUMB_EXT.has(path.extname(abs).toLowerCase())) throw err(415, '不是图片或暂不支持缩略图');
    if (st.size > 30 * 1024 * 1024) throw err(413, '图片过大');
    let size = parseInt(u.searchParams.get('size') || '240', 10);
    if (!size || size < 64) size = 64;
    if (size > 1024) size = 1024;
    const key = crypto.createHash('sha1').update(abs + '|' + st.mtimeMs + '|' + st.size + '|' + size).digest('hex');
    const dest = path.join(THUMB_DIR, key + '.jpg');
    if (!fs.existsSync(dest)) {
      try { await buildThumb(abs, size, key); }
      catch (e) { try { fs.unlinkSync(dest); } catch (e2) {} return sendJson(res, 415, { ok: false, error: '无法生成缩略图' }); }
    }
    const b = fs.statSync(dest);
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': b.size, 'cache-control': 'private, max-age=86400' });
    return fs.createReadStream(dest).pipe(res);
  }

  if (p === '/api/raw' && req.method === 'GET') {
    const a = auth(req, u);
    const rel = safeRel(u.searchParams.get('path') || '');
    if (!rel) throw err(400, '缺少文件');
    const abs = fullPath(a, u.searchParams.get('root') || 'shared', rel);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw err(400, '不是文件');
    const download = u.searchParams.get('download') === '1';
    const headers = { 'content-type': mimeOf(abs), 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=0' };
    if (download) headers['content-disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(path.basename(abs));
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : Math.max(0, st.size - parseInt(m[2] || '0', 10));
        let end = m[1] && m[2] ? parseInt(m[2], 10) : st.size - 1;
        if (end >= st.size) end = st.size - 1;
        if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': 'bytes */' + st.size }); return res.end(); }
        headers['content-range'] = 'bytes ' + start + '-' + end + '/' + st.size;
        headers['content-length'] = end - start + 1;
        res.writeHead(206, headers);
        return fs.createReadStream(abs, { start, end }).pipe(res);
      }
    }
    headers['content-length'] = st.size;
    res.writeHead(200, headers);
    return fs.createReadStream(abs).pipe(res);
  }

  if (p === '/api/upload' && req.method === 'POST') {
    const a = auth(req, u);
    if (a.role !== 'admin' && !SETTINGS.allowUserUpload) throw err(403, '管理员已关闭普通用户上传权限');
    const rel = safeRel(u.searchParams.get('path') || '');
    let rawName;
    try { rawName = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch (e) { rawName = ''; }
    // Allow relative paths (folder upload): each segment validated, no "..".
    const segs = String(rawName).replace(/\\/g, '/').split('/').filter(Boolean).map(safeName);
    if (!segs.length) throw err(400, '非法名称');
    const name = segs.join('/');
    const base = fullPath(a, u.searchParams.get('root') || 'shared', rel);
    const dest = path.join(base, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const ws = fs.createWriteStream(dest);
    ws.on('error', (e) => { if (!res.headersSent) sendJson(res, 500, { ok: false, error: '写入失败: ' + e.message }); });
    req.on('aborted', () => { ws.destroy(); try { fs.unlinkSync(dest); } catch (e) {} });
    req.pipe(ws);
    ws.on('finish', () => {
      let extracted = null, unzipError = null;
      if (String(req.headers['x-unzip'] || '') === '1' && /\.zip$/i.test(name)) {
        const folder = name.replace(/\.zip$/i, '');
        const destDir = path.join(base, folder);
        try {
          fs.mkdirSync(destDir, { recursive: true });
          execFileSync('python3', [path.join(__dirname, 'unzip.py'), dest, destDir], { timeout: 180000, stdio: 'pipe' });
          try { fs.unlinkSync(dest); } catch (e) {}
          extracted = folder;
        } catch (e) {
          const msg = e && e.stderr ? String(e.stderr).trim().slice(0, 300) : (e && e.message) || '未知错误';
          unzipError = '解压失败: ' + msg;
        }
      }
      if (!res.headersSent) sendJson(res, 200, { ok: true, name, extracted, error: unzipError || undefined, size: (() => { try { return fs.statSync(dest).size; } catch (e) { return 0; } })() });
    });
    return;
  }

  // ---- admin API ----
  if (p.indexOf('/api/admin/') === 0) {
    const a = auth(req, u);
    if (a.role !== 'admin') throw err(403, '需要管理员权限');

    if (p === '/api/admin/users' && req.method === 'GET') {
      const users = Object.entries(DB.users).map(([name, v]) => {
        const s = dirSize(privateDirOf(name));
        return { name, role: v.role === 'admin' ? 'admin' : 'user', created: v.created || 0, privateSize: s.size, privateFiles: s.files };
      });
      users.sort((x, y) => (x.role === y.role ? x.name.localeCompare(y.name) : (x.role === 'admin' ? -1 : 1)));
      return sendJson(res, 200, { ok: true, users, me: a.name });
    }
    if (p === '/api/admin/users' && req.method === 'POST') {
      const b = await readJson(req);
      const name = String(b.name || '').trim();
      if (!/^[A-Za-z0-9_.-]{2,24}$/.test(name)) throw err(400, '用户名只能 2-24 位字母数字 _ - .');
      if (DB.users[name]) throw err(409, '用户名已存在');
      const pw = String(b.password || '');
      if (pw.length < 4) throw err(400, '密码至少 4 位');
      const role = b.role === 'admin' ? 'admin' : 'user';
      DB.users[name] = makeUser(pw, role);
      saveUsers(); ensurePrivateDir(name);
      return sendJson(res, 200, { ok: true, name, role });
    }
    if (p === '/api/admin/users/password' && req.method === 'POST') {
      const b = await readJson(req);
      const name = String(b.name || '');
      const uu = DB.users[name];
      if (!uu) throw err(404, '用户不存在');
      const pw = String(b.password || '');
      if (pw.length < 4) throw err(400, '密码至少 4 位');
      const nu = makeUser(pw, uu.role);
      uu.salt = nu.salt; uu.hash = nu.hash;
      saveUsers();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/users/role' && req.method === 'POST') {
      const b = await readJson(req);
      const name = String(b.name || '');
      const uu = DB.users[name];
      if (!uu) throw err(404, '用户不存在');
      const role = b.role === 'admin' ? 'admin' : 'user';
      if (name === a.name) throw err(400, '不能修改当前登录账号的角色');
      if (role === 'user' && uu.role === 'admin') {
        const admins = Object.values(DB.users).filter((x) => x.role === 'admin').length;
        if (admins <= 1) throw err(400, '至少保留一个管理员');
      }
      uu.role = role;
      saveUsers();
      return sendJson(res, 200, { ok: true, role });
    }
    if (p === '/api/admin/users/delete' && req.method === 'POST') {
      const b = await readJson(req);
      const name = String(b.name || '');
      if (name === a.name) throw err(400, '不能删除当前登录账号');
      const uu = DB.users[name];
      if (!uu) throw err(404, '用户不存在');
      if (uu.role === 'admin') {
        const admins = Object.values(DB.users).filter((x) => x.role === 'admin').length;
        if (admins <= 1) throw err(400, '至少保留一个管理员');
      }
      delete DB.users[name];
      saveUsers();
      for (const [t, s] of sessions) if (s.name === name) sessions.delete(t);
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/status' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, status: await adminStatus() });
    }
    if (p === '/api/admin/services' && req.method === 'GET') {
      const list = Object.keys(SVC_UNITS);
      const services = await Promise.all(list.map(async (key) => {
        const r = await runCmd('systemctl', ['is-active', SVC_UNITS[key]], 4000);
        const s = r.out.trim();
        return { key, unit: SVC_UNITS[key], active: s === 'active' || s === 'activating' };
      }));
      return sendJson(res, 200, { ok: true, services });
    }
    if (p === '/api/admin/services/restart' && req.method === 'POST') {
      const b = await readJson(req);
      const key = String(b.name || '');
      const unit = SVC_UNITS[key];
      if (!unit) throw err(400, '未知服务');
      if (key === 'nas-mobile') {
        sendJson(res, 200, { ok: true, restarting: true });
        setTimeout(() => { execFile('systemctl', ['restart', unit], () => {}); }, 500);
        return;
      }
      const r = await runCmd('systemctl', ['restart', unit], 15000);
      if (!r.ok) throw err(500, '重启失败: ' + (r.err || r.out || 'unknown').slice(0, 200));
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/logs' && req.method === 'GET') {
      const key = String(u.searchParams.get('service') || '');
      const unit = SVC_UNITS[key];
      if (!unit) throw err(400, '未知服务');
      const lines = Math.min(300, Math.max(10, parseInt(u.searchParams.get('lines') || '120', 10) || 120));
      const r = await runCmd('journalctl', ['-u', unit, '-n', String(lines), '--no-pager'], 8000);
      return sendJson(res, 200, { ok: true, service: key, unit, text: (r.out || r.err || '（无输出）').slice(0, 60000) });
    }
    if (p === '/api/admin/settings' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, settings: SETTINGS });
    }
    if (p === '/api/admin/settings' && req.method === 'POST') {
      const b = await readJson(req);
      if (typeof b.siteName === 'string') { const s = b.siteName.trim().slice(0, 40); SETTINGS.siteName = s || DEFAULT_SETTINGS.siteName; }
      if (typeof b.announcement === 'string') SETTINGS.announcement = b.announcement.trim().slice(0, 500);
      if (typeof b.allowUserUpload === 'boolean') SETTINGS.allowUserUpload = b.allowUserUpload;
      if (typeof b.allowUserDelete === 'boolean') SETTINGS.allowUserDelete = b.allowUserDelete;
      if (typeof b.allowUserMkdir === 'boolean') SETTINGS.allowUserMkdir = b.allowUserMkdir;
      saveSettings();
      return sendJson(res, 200, { ok: true, settings: SETTINGS });
    }
    if (p === '/api/admin/system/reboot' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, rebooting: true });
      setTimeout(() => { execFile('systemctl', ['reboot'], () => {}); }, 600);
      return;
    }
    if (p === '/api/admin/system/shutdown' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, shutting: true });
      setTimeout(() => { execFile('systemctl', ['poweroff'], () => {}); }, 600);
      return;
    }
    if (p === '/api/admin/disks' && req.method === 'GET') {
      const disks = await listDisks();
      const effs = effectiveStorage();
      for (const d of disks) {
        if (d.type === 'part' && d.mountpoint && /^\/mnt\/[^/]+$/.test(d.mountpoint)) {
          const nm = path.basename(d.mountpoint);
          const e = effs.find((x) => x.name === nm);
          if (e) d.assign = { role: e.role, user: e.user, label: e.label };
        }
      }
      const sm = sharedMount();
      return sendJson(res, 200, { ok: true, disks, sharedRoot: sm ? sm.mountpoint : SHARED_ROOT, sharedName: sm ? sm.name : '', sharedLabel: sharedLabelOf() });
    }
    if (p === '/api/admin/storage/assign' && req.method === 'POST') {
      const b = await readJson(req);
      const name = String(b.name || '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(name)) throw err(400, '挂载名错误');
      const effs = effectiveStorage();
      const cur = effs.find((x) => x.name === name);
      if (!cur) throw err(404, '该分区未挂载或不存在');
      const role = b.role === 'shared' ? 'shared' : 'admin';
      const label = String(b.label || '').trim().slice(0, 30);
      if (/[\r\n\0]/.test(label)) throw err(400, '名称包含非法字符');
      if (cur.role === 'shared' && role !== 'shared' && !effs.some((x) => x.name !== name && x.role === 'shared')) {
        throw err(400, '至少要保留一个共享区：请先把其他分区设为共享区，再修改这个');
      }
      const conf = STORAGE.mounts && typeof STORAGE.mounts === 'object' ? STORAGE.mounts : {};
      const cleared = [];
      for (const ef of effs) {
        if (ef.name === name) continue;
        const c = conf[ef.name];
        if (role === 'shared' && ef.role === 'shared') {
          conf[ef.name] = Object.assign({}, c || {}, { role: 'admin', user: '' });
          cleared.push(ef.name);
        }
      }
      for (const k of Object.keys(conf)) {
        if (k === name || cleared.indexOf(k) >= 0) continue;
        const c = conf[k];
        if (!c || typeof c !== 'object') continue;
        if (role === 'shared' && c.role === 'shared') { c.role = 'admin'; c.user = ''; cleared.push(k); }
      }
      conf[name] = { role, user: '', label };
      STORAGE.mounts = conf;
      saveStorage();
      let smb = null;
      if (role === 'shared') {
        smb = syncSmbShared(cur.mountpoint);
        if (smb) { const r = await runCmd('systemctl', ['restart', 'smbd', 'nmbd'], 12000); smb = { changed: true, ok: r.ok }; }
      }
      return sendJson(res, 200, { ok: true, name, role, label, cleared, smb });
    }
    if (p === '/api/admin/disks/mount' && req.method === 'POST') {
      const b = await readJson(req);
      const device = String(b.device || '');
      const name = String(b.name || '').trim();
      if (!/^\/dev\/[A-Za-z0-9]+$/.test(device)) throw err(400, '设备名错误');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(name)) throw err(400, '挂载名只能字母数字 . _ -（最多 32 位）');
      const mp = '/mnt/' + name;
      const disks = await listDisks();
      const dev = disks.find((x) => x.path === device && x.type === 'part');
      if (!dev) throw err(400, '设备不存在或不是分区');
      if (dev.mountpoint) throw err(409, '该分区已挂载在 ' + dev.mountpoint + '，请先卸载');
      if (!dev.fstype) throw err(400, '该分区没有可识别的文件系统');
      if (disks.some((x) => x.mountpoint === mp)) throw err(409, '挂载点 ' + mp + ' 已被其他分区占用，请先卸载它');
      const mtype = MOUNT_TYPES[dev.fstype];
      if (!mtype) throw err(400, '暂不支持自动挂载此文件系统: ' + dev.fstype);
      const opts = MOUNT_OPTS[mtype];
      try { fs.mkdirSync(mp, { recursive: true }); } catch (e) { throw err(500, '创建挂载点失败: ' + e.message); }
      const r = await runCmd('mount', ['-t', mtype, '-o', opts, device, mp], 15000);
      if (!r.ok) throw err(500, '挂载失败: ' + (r.err || r.out || 'unknown').trim().slice(0, 300));
      if (b.persist !== false) {
        const spec = dev.uuid ? 'UUID=' + dev.uuid : device;
        fstabAdd(mp, [spec, mp, mtype, opts + ',nofail,x-systemd.device-timeout=10', '0', '0'].join(' '), device);
      }
      return sendJson(res, 200, { ok: true, device, mountpoint: mp, fstype: mtype, persistent: b.persist !== false });
    }
    if (p === '/api/admin/disks/unmount' && req.method === 'POST') {
      const b = await readJson(req);
      const mp = String(b.mountpoint || '');
      if (!/^\/mnt\/[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(mp)) throw err(400, '只能卸载 /mnt/ 下的挂载点');
      const disks = await listDisks();
      const dev = disks.find((x) => x.mountpoint === mp);
      if (!dev) throw err(404, '该挂载点当前没有挂载分区');
      const r = await runCmd('umount', [mp], 15000);
      if (!r.ok) throw err(500, '卸载失败（可能有文件正在使用）: ' + (r.err || r.out || 'unknown').trim().slice(0, 300));
      fstabRemove(mp, dev.path);
      return sendJson(res, 200, { ok: true, mountpoint: mp, device: dev.path });
    }
    throw err(404, '接口不存在');
  }

  throw err(404, '接口不存在');
}

function onError(res, e) {
  const code = Number(e && e.code) || 500;
  const msg = (e && e.message) || '服务器错误';
  if (!res.headersSent) sendJson(res, code >= 400 && code < 600 ? code : 500, { ok: false, error: msg });
  else { try { res.end(); } catch (x) {} }
}

loadSettings();
loadStorage();
loadUsers();
for (const port of PORTS) {
  http.createServer((req, res) => { handle(req, res).catch((e) => onError(res, e)); })
    .listen(port, '0.0.0.0', () => { console.log('onecloud-nas listening on ' + port + ' (shared=' + SHARED_ROOT + ', private=' + PRIVATE_ROOT + ')'); })
    .on('error', (e) => { console.error('listen ' + port + ' failed: ' + e.message); });
}
