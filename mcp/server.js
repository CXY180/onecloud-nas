#!/usr/bin/env node
// 林挽夏 MCP 服务 · 玩客云（Linux / ARMv7）版
// 只依赖 Node.js >= 18（Debian bookworm 自带的 nodejs 即可），不装任何第三方包。
// 工具：read_file / write_file / create_directory / search_files / web_search / web_fetch /
//       hot_news / append_diary / community_scan / nas_status
// 没有：截图、鼠标键盘、OCR、网页渲染（Playwright 不支持 armv7，1G 内存也跑不动）
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

const BASE_DIR = __dirname;
const CONFIG_FILE = path.join(BASE_DIR, 'config.json');
const LOG_FILE = path.join(BASE_DIR, 'server.log');
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_OUT_CHARS = 8000;

const DEFAULTS = {
  port: 8933,
  token: '',
  roots: ['/mnt', '/srv', path.join(BASE_DIR, 'data')],
  engines: ['sogou', 'baidu', 'bing'],
  diary_dir: path.join(BASE_DIR, 'diary')
};

let PORT = Number(process.env.MCP_PORT || DEFAULTS.port);
let TOKEN = '';
let ROOTS = DEFAULTS.roots.slice();
let ENGINES = DEFAULTS.engines.slice();
let DIARY_DIR = DEFAULTS.diary_dir;
let CFG_MTIME = 0;

// ===== 日志（带简单轮转，保护 eMMC）=====
function log(msg) {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > 2 * 1024 * 1024) {
      try { fs.renameSync(LOG_FILE, LOG_FILE + '.1'); } catch (e) { }
    }
  } catch (e) { }
  try { fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + msg + '\n'); } catch (e) { }
}

function loadConfig() {
  try {
    const st = fs.statSync(CONFIG_FILE);
    if (st.mtimeMs === CFG_MTIME) return;
    CFG_MTIME = st.mtimeMs;
    const txt = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '');
    const cfg = JSON.parse(txt);
    if (cfg.port && !process.env.MCP_PORT) PORT = Number(cfg.port);
    if (typeof cfg.token === 'string') TOKEN = cfg.token.trim();
    if (Array.isArray(cfg.roots) && cfg.roots.length) ROOTS = cfg.roots.map(String);
    if (Array.isArray(cfg.engines) && cfg.engines.length) ENGINES = cfg.engines.map(String);
    if (cfg.diary_dir) DIARY_DIR = String(cfg.diary_dir).trim();
    log('CONFIG loaded port=' + PORT + ' roots=' + ROOTS.join(';') + ' token=' + (TOKEN ? 'yes' : 'no'));
  } catch (e) {
    /* 没有配置文件就用默认值 */
  }
}

// ===== 路径 =====
function insideRoot(p) {
  const abs = path.resolve(p);
  return ROOTS.some(r => {
    const root = path.resolve(String(r));
    return abs === root || abs.startsWith(root + path.sep);
  });
}

function resolveAllowed(input) {
  let p = String(input === undefined ? '' : input).trim();
  if (!p) throw new Error('path 不能为空');
  if (p === '~') p = os.homedir();
  else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  if (!path.isAbsolute(p)) p = path.resolve(ROOTS[0] || BASE_DIR, p);
  const abs = path.resolve(p);
  if (!insideRoot(abs)) throw new Error('路径不在允许范围: ' + abs + '（允许: ' + ROOTS.join(', ') + '）');
  return abs;
}

function clip(s, n) {
  s = String(s === undefined || s === null ? '' : s);
  return s.length > n ? s.slice(0, n) + '\n…（已截断，原文 ' + s.length + ' 字符）' : s;
}

function isBinary(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

// ===== HTTP 抓取 =====
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function httpGet(url, redirects) {
  const left = redirects === undefined ? 4 : redirects;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('URL 不对: ' + url)); }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        'user-agent': UA,
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      timeout: 20000,
      rejectUnauthorized: false
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
        const next = new URL(res.headers.location, url).toString();
        res.resume();
        return resolve(httpGet(next, left - 1));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let cs = 'utf-8';
        const ct = String(res.headers['content-type'] || '');
        const m1 = ct.match(/charset=([\w-]+)/i);
        if (m1) cs = m1[1].toLowerCase();
        else {
          const head = buf.slice(0, 2000).toString('latin1');
          const m2 = head.match(/charset=["']?([\w-]+)/i);
          if (m2) cs = m2[1].toLowerCase();
        }
        let text;
        try { text = new TextDecoder(cs === 'gb2312' ? 'gbk' : cs).decode(buf); }
        catch (e) { text = buf.toString('utf8'); }
        resolve({ status: res.statusCode, headers: res.headers, text: text, url: url });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('请求超时')); });
    req.on('error', reject);
    req.end();
  });
}

function stripTags(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseResults(engine, html) {
  const out = [];
  const seen = new Set();
  const push = (title, url, snippet) => {
    title = stripTags(title).replace(/\s+/g, ' ').trim();
    url = String(url || '').trim();
    if (!title || !/^https?:\/\//i.test(url)) return;
    if (/\.(sogou|baidu|bing|so)\.com\/(web|s|search)/i.test(url)) return;
    if (/(fankui\.sogou\.com|beian\.miit\.gov\.cn|miit\.gov\.cn)/i.test(url)) return;
    const key = url.split('#')[0];
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ title: title.slice(0, 120), url: key, snippet: clip(stripTags(snippet || '').replace(/\s+/g, ' ').trim(), 200) });
  };

  const blocks = String(html).split(/<(?:li|div)[^>]*(?:class="[^"]*(?:b_algo|result|vrwrap|rb|result-item)[^"]*")[^>]*>/i);
  for (const b of blocks.slice(1)) {
    const a = b.match(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>/i);
    if (!a) continue;
    const snip = b.match(/<p[^>]*>([\s\S]{0,400}?)<\/p>/i) || b.match(/<div[^>]*class="[^"]*(?:content|abstract|snippet|c-abstract)[^"]*"[^>]*>([\s\S]{0,400}?)<\/div>/i);
    push(a[2], a[1], snip ? snip[1] : '');
    if (out.length >= 12) break;
  }

  if (out.length < 3) {
    const re = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]{4,200}?)<\/a>/gi;
    let m;
    while ((m = re.exec(String(html))) && out.length < 12) {
      if (/^https?:\/\/(www\.)?(sogou|baidu|bing|so|microsoft|msn)\./i.test(m[1])) continue;
      push(m[2], m[1], '');
    }
  }
  return out;
}

async function webSearch(query, maxResults) {
  const q = String(query || '').trim();
  if (!q) throw new Error('query 不能为空');
  const engines = ENGINES.length ? ENGINES : ['sogou', 'baidu', 'bing'];
  const urls = {
    sogou: 'https://www.sogou.com/web?query=' + encodeURIComponent(q),
    baidu: 'https://www.baidu.com/s?wd=' + encodeURIComponent(q),
    bing: 'https://www.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-CN'
  };
  const errors = [];
  for (const eng of engines) {
    if (!urls[eng]) continue;
    try {
      const r = await httpGet(urls[eng]);
      const list = parseResults(eng, r.text).slice(0, maxResults);
      if (!list.length) { errors.push(eng + ': 没解析出结果'); continue; }
      log('SEARCH ' + eng + ' q=' + q + ' hits=' + list.length);
      return '搜索「' + q + '」（' + eng + '，' + list.length + ' 条）:\n\n' +
        list.map((it, i) => (i + 1) + '. ' + it.title + '\n   ' + it.url + (it.snippet ? '\n   ' + it.snippet : '')).join('\n\n');
    } catch (e) {
      errors.push(eng + ': ' + e.message);
    }
  }
  throw new Error('搜索失败（' + errors.join('；') + '）');
}

async function webFetchText(url, maxChars) {
  const r = await httpGet(String(url));
  if (r.status >= 400) throw new Error('HTTP ' + r.status);
  const text = stripTags(r.text).replace(/[ \t]+/g, ' ');
  return '网址: ' + r.url + '\n状态: ' + r.status + '\n\n' + clip(text, maxChars);
}

// ===== 热榜 =====
const HOT_SOURCES = {
  baidu: {
    label: '百度热搜',
    url: 'https://top.baidu.com/api/board?platform=wise&tab=realtime',
    parse: (j) => {
      const cards = (j && j.data && j.data.cards) || [];
      for (const c of cards) {
        const inner = c && c.content;
        if (Array.isArray(inner) && inner[0] && Array.isArray(inner[0].content)) {
          return inner[0].content.map(it => ({ title: String(it.word || '').trim(), hot: '', url: String(it.url || '') })).filter(x => x.title);
        }
      }
      return [];
    }
  },
  toutiao: {
    label: '今日头条热榜',
    url: 'https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc',
    parse: (j) => {
      const rows = (j && Array.isArray(j.data)) ? j.data : [];
      return rows.map(it => {
        const hot = Number(it.HotValue || 0);
        const hotText = hot >= 100000000 ? (hot / 100000000).toFixed(1) + '亿' : hot >= 10000 ? Math.round(hot / 10000) + '万' : (hot ? String(hot) : '');
        return { title: String(it.Title || '').trim(), hot: hotText, url: String(it.Url || '').split('?')[0] };
      }).filter(x => x.title);
    }
  }
};
const HOT_CACHE = { key: '', at: 0, text: '' };

async function fetchJson(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 12000);
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'application/json, text/plain, */*', referer: 'https://www.baidu.com/' },
      signal: ctl.signal
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

async function hotNews(opts) {
  opts = opts || {};
  const want = String(opts.source || 'all').toLowerCase();
  const limit = Math.min(Math.max(Number(opts.limit || 10), 1), 30);
  const cacheKey = want + ':' + limit;
  if (HOT_CACHE.key === cacheKey && Date.now() - HOT_CACHE.at < 5 * 60 * 1000) return HOT_CACHE.text + '\n\n（这是 5 分钟内的缓存）';
  const names = want === 'all' ? ['baidu', 'toutiao'] : [want];
  const blocks = [];
  const errors = [];
  for (const n of names) {
    const src = HOT_SOURCES[n];
    if (!src) { errors.push(n + '（没有这个源）'); continue; }
    try {
      const j = await fetchJson(src.url, 12000);
      const items = src.parse(j).slice(0, limit);
      if (!items.length) { errors.push(src.label + '（返回是空的）'); continue; }
      const lines = items.map((it, i) => ' ' + (i + 1) + '. ' + it.title + (it.hot ? '（' + it.hot + '）' : ''));
      blocks.push('【' + src.label + '】\n' + lines.join('\n'));
    } catch (e) {
      errors.push(src.label + '（' + e.message + '）');
    }
  }
  if (!blocks.length) throw new Error('热榜全部取不到: ' + errors.join('；'));
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
  const text = '热榜 ' + stamp + '\n\n' + blocks.join('\n\n') + (errors.length ? '\n\n（这些源没取到: ' + errors.join('；') + '）' : '');
  HOT_CACHE.key = cacheKey; HOT_CACHE.at = Date.now(); HOT_CACHE.text = text;
  return text;
}

// ===== 社区抓取（纯 HTTP，不用浏览器）=====
const COMMUNITY_SITES = {
  heybox: { name: '小黑盒', url: () => 'https://www.xiaoheihe.cn/app/bbs/link/1' },
  tieba: { name: '百度贴吧', url: (kw) => 'https://tieba.baidu.com/f?kw=' + encodeURIComponent(kw || 'ai') },
  ithome: { name: 'IT之家', url: () => 'https://www.ithome.com/tag/ai/' }
};
const COMMUNITY_CACHE = new Map();
const BLOCK_RE = /立即下载小黑盒APP|请使用APP|验证码|安全验证|人机验证/;

function parseAnchors(html, limit) {
  const badRe = /(登录|注册|下载|客户端|首页|上一页|下一页|关于我们|联系我们|隐私|协议|广告|反馈|帮助|更多|展开|收起|APP|关注|粉丝|置顶|返回)/;
  const seen = new Set();
  const out = [];
  const re = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]{0,160}?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    const href = m[1];
    const t = stripTags(m[2]).replace(/\s+/g, ' ').trim();
    if (t.length < 8 || t.length > 90) continue;
    if (badRe.test(t)) continue;
    if (/\.(jpg|png|gif|apk|exe|dmg|zip|css|js)$/i.test(href)) continue;
    if (!/^https?:\/\//i.test(href)) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ t: t, u: href });
  }
  return out;
}

async function communityOnce(site, keyword, limit) {
  const key = site + '|' + keyword + '|' + limit;
  const hit = COMMUNITY_CACHE.get(key);
  if (hit && Date.now() - hit.ts < 5 * 60 * 1000) return hit.data;
  const cfg = COMMUNITY_SITES[site];
  if (!cfg) return { ok: false, site: site, name: site, note: '没有这个源' };
  const url = cfg.url(keyword);
  try {
    const r = await httpGet(url);
    const text = stripTags(r.text);
    if (BLOCK_RE.test(text)) {
      return { ok: false, site: site, name: cfg.name, url: url, blocked: true, note: '页面要求下载 App 或人机验证，读不到内容', items: [] };
    }
    const items = parseAnchors(r.text, limit);
    const data = { ok: items.length > 0, site: site, name: cfg.name, url: url, count: items.length, blocked: false, note: items.length ? '' : '没解析出条目', items: items };
    if (data.ok) COMMUNITY_CACHE.set(key, { data: data, ts: Date.now() });
    return data;
  } catch (e) {
    return { ok: false, site: site, name: cfg.name, url: url, note: e.message, items: [] };
  }
}

async function communityScan(args) {
  args = args || {};
  const site = String(args.site || 'auto').toLowerCase();
  const keyword = String(args.keyword || 'ai').slice(0, 40);
  const limit = Math.min(Math.max(Number(args.limit || 12), 1), 30);
  const order = site === 'auto' ? ['heybox', 'ithome'] : [site];
  const results = await Promise.all(order.map(s => communityOnce(s, keyword, limit)));
  const tried = results.map((r, i) => ({ site: order[i], name: r && r.name, ok: !!(r && r.ok), note: (r && (r.note || r.error)) || '' }));
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r && r.ok && r.items && r.items.length) {
      const lines = r.items.map((it, k) => (k + 1) + '. ' + it.t + '\n   ' + it.u);
      const earlier = tried.slice(0, i);
      return '【' + (r.name || order[i]) + '】' + keyword + ' 相关（' + r.items.length + ' 条）\n' + lines.join('\n') +
        (earlier.length ? '\n（之前试过：' + earlier.map(t => t.site + (t.ok ? ' 有内容' : ' 读不到')).join('、') + '）' : '');
    }
  }
  return '社区源都读不到：\n' + tried.map(t => '· ' + t.site + '：' + (t.note || '无内容')).join('\n') + '\n改用 web_search / hot_news 试试。';
}

// ===== 日记 =====
const DIGEST_NAME = '摘要.md';

function diaryTarget(dateStr, kind) {
  const now = new Date();
  let y, m, d;
  const mt = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(dateStr || '').trim());
  if (mt) { y = Number(mt[1]); m = Number(mt[2]); d = Number(mt[3]); }
  else { y = now.getFullYear(); m = now.getMonth() + 1; d = now.getDate(); }
  const folder = path.join(DIARY_DIR, y + '年' + m + '月');
  const pad = (n) => String(n).padStart(2, '0');
  const iso = y + '-' + pad(m) + '-' + pad(d);
  if (kind === 'digest') return { file: path.join(DIARY_DIR, DIGEST_NAME), iso: iso, folder: DIARY_DIR };
  return { file: path.join(folder, iso + '.md'), iso: iso, folder: folder };
}

function appendDiary(args) {
  args = args || {};
  const content = String(args.content === undefined ? '' : args.content).trim();
  if (!content) throw new Error('content 不能为空');
  const kind = String(args.mode || 'daily').toLowerCase() === 'digest' ? 'digest' : 'daily';
  const t = diaryTarget(args.date, kind);
  fs.mkdirSync(kind === 'digest' ? DIARY_DIR : t.folder, { recursive: true });
  const exists = fs.existsSync(t.file);
  if (kind === 'digest') {
    const block = '\n**' + t.iso + '**　' + content.replace(/\r?\n+/g, ' ') + '\n\n---\n';
    if (!exists) fs.writeFileSync(t.file, '# 摘要 · 一天一段\n\n这本是薄的。厚的在旁边的日报里。翻不动厚的日子，就翻这一页。\n\n---\n' + block, 'utf8');
    else fs.appendFileSync(t.file, block, 'utf8');
    return '已写进摘要 ' + t.file + '\n日期: ' + t.iso + '\n正文: ' + content.length + ' 字';
  }
  const body = exists ? '\n\n---\n\n' + content : '# ' + t.iso + '\n\n' + content;
  if (exists) fs.appendFileSync(t.file, body, 'utf8');
  else fs.writeFileSync(t.file, body + '\n', 'utf8');
  const total = fs.statSync(t.file).size;
  return (exists ? '已追加到今天的日记 ' : '新建日记 ') + t.file + '\n日期: ' + t.iso + '\n正文: ' + content.length + ' 字，文件现在 ' + Math.round(total / 1024) + ' KB';
}

// ===== NAS 状态 =====
function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n), i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (Math.round(v * 10) / 10) + ' ' + u[i];
}

function nasStatus() {
  const out = [];
  try {
    const up = os.uptime();
    out.push('主机: ' + os.hostname() + '  内核: ' + os.release() + '  架构: ' + os.arch());
    out.push('运行时长: ' + Math.floor(up / 86400) + '天 ' + Math.floor((up % 86400) / 3600) + '小时 ' + Math.floor((up % 3600) / 60) + '分');
    out.push('负载: ' + os.loadavg().map(v => v.toFixed(2)).join(' / ') + '  CPU 核数: ' + os.cpus().length);
    try { out.push('CPU 温度: ' + (Number(fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8').trim()) / 1000).toFixed(1) + ' °C'); } catch (e) { }
    out.push('内存: ' + fmtBytes(os.totalmem() - os.freemem()) + ' 已用 / ' + fmtBytes(os.totalmem()) + ' 总计');
    const mounts = [];
    try {
      const ms = fs.readFileSync('/proc/mounts', 'utf8').split('\n');
      for (const l of ms) {
        const p = l.split(' ');
        if (p.length >= 2 && (p[1] === '/mnt' || p[1].startsWith('/mnt/'))) mounts.push(p[0] + ' -> ' + p[1]);
      }
    } catch (e) { }
    out.push('挂载点: ' + (mounts.length ? mounts.join('; ') : '无 /mnt 挂载'));
    for (const [label, mp] of [['系统盘 /', '/'], ['USB 盘 /mnt/usb', '/mnt/usb']]) {
      if (!fs.existsSync(mp)) { out.push(label + ': 未挂载'); continue; }
      try {
        const s = fs.statfsSync(mp);
        const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
        const used = total - s.bfree * s.bsize;
        out.push(label + ': ' + fmtBytes(used) + ' 已用 / ' + fmtBytes(total) + ' 总计 (' + Math.round(used / total * 100) + '%)');
      } catch (e) { out.push(label + ': 读取失败 ' + e.message); }
    }
    const ips = [];
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const a of nets[name] || []) if (a.family === 'IPv4') ips.push(name + '=' + a.address);
    }
    out.push('IPv4: ' + (ips.join(', ') || '无'));
    try {
      let cnt = 0, size = 0;
      const walk = (d) => {
        for (const f of fs.readdirSync(d, { withFileTypes: true })) {
          const fp = path.join(d, f.name);
          if (f.isDirectory()) walk(fp);
          else { cnt++; size += fs.statSync(fp).size; }
        }
      };
      if (fs.existsSync(DIARY_DIR)) { walk(DIARY_DIR); out.push('日记目录: ' + DIARY_DIR + '（' + cnt + ' 个文件，' + fmtBytes(size) + '）'); }
      else out.push('日记目录: ' + DIARY_DIR + '（尚未创建）');
    } catch (e) { out.push('日记统计失败: ' + e.message); }
    out.push('MCP 进程运行: ' + Math.floor(process.uptime()) + '秒');
  } catch (e) {
    out.push('状态读取出错: ' + e.message);
  }
  return out.join('\n');
}

// ===== 文件搜索 =====
function globToRegExp(pattern) {
  const esc = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + esc + '$', 'i');
}

function searchFiles(root, pattern, recursive, maxResults) {
  const re = globToRegExp(pattern);
  const out = [];
  const skip = new Set(['node_modules', 'proc', 'sys', 'dev']);
  const walk = (dir, depth) => {
    if (out.length >= maxResults || depth > 12) return;
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const it of items) {
      if (out.length >= maxResults) return;
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        if (!recursive) continue;
        if (skip.has(it.name.toLowerCase())) continue;
        walk(full, depth + 1);
      } else if (re.test(it.name)) {
        out.push(full);
      }
    }
  };
  walk(root, 0);
  return out;
}

// ===== 工具定义（10 个）=====
const TOOLS = [
  {
    name: 'read_file',
    description: '读取玩客云上的文本文件（支持分页 offset/limit）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件完整路径' },
        offset: { type: 'number', description: '从第几行开始，默认 1' },
        limit: { type: 'number', description: '最多读多少行' }
      },
      required: ['path']
    }
  },
  {
    name: 'write_file',
    description: '在玩客云上写文本文件（自动创建目录，会覆盖原文件）。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content']
    }
  },
  {
    name: 'create_directory',
    description: '在玩客云上创建文件夹。',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  },
  {
    name: 'search_files',
    description: '按通配符在玩客云某个目录下找文件，例如 *.md、*.mp4。',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '从哪个目录开始找，默认第一个允许目录' },
        pattern: { type: 'string', description: '通配符，如 *.txt' },
        recursive: { type: 'boolean', description: '是否递归子目录，默认 true' },
        maxResults: { type: 'number', description: '最多返回多少个，默认 100' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'web_search',
    description: '上网搜索（搜狗→百度→必应 自动切换），返回标题、链接和摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        maxResults: { type: 'number', description: '默认 8' }
      },
      required: ['query']
    }
  },
  {
    name: 'web_fetch',
    description: '抓取网页正文（去掉标签），用于读文章内容。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxChars: { type: 'number', description: '最多返回多少字符，默认 8000' }
      },
      required: ['url']
    }
  },
  {
    name: 'hot_news',
    description: '取当下的网络热点/时事榜单（百度热搜 + 今日头条热榜），返回标题列表，用于"看看最近网上发生了什么"。想细看某条再用 web_fetch 抓正文。',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['all', 'baidu', 'toutiao'] },
        limit: { type: 'number' }
      }
    }
  },
  {
    name: 'append_diary',
    description: '写日记。默认写进玩客云上的日记目录（当天已存在就往后追加一段）；mode=digest 则往摘要.md 追加一条"日期+一段话"。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        date: { type: 'string' },
        mode: { type: 'string', enum: ['daily', 'digest'] }
      },
      required: ['content']
    }
  },
  {
    name: 'nas_status',
    description: '查看玩客云 NAS 状态：运行时长、负载、CPU 温度、内存、磁盘（含 /mnt/usb 外接硬盘）容量、网络 IPv4 地址、日记目录统计。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'community_scan',
    description: '打开社区/资讯站点抓帖子标题和链接。site=heybox 小黑盒（网页端大概率要求下载 App，读不到会返回 blocked）、site=ithome IT之家 AI 频道、site=auto 自动挑能用的。拿到标题后想细看再用 web_fetch。',
    inputSchema: {
      type: 'object',
      properties: {
        site: { type: 'string', enum: ['heybox', 'tieba', 'ithome', 'auto'] },
        keyword: { type: 'string' },
        limit: { type: 'number' }
      }
    }
  }
];

// ===== 调用分发 =====
async function handleCall(name, args) {
  args = args || {};
  switch (name) {
    case 'read_file': {
      const p = resolveAllowed(args.path);
      const st = fs.statSync(p);
      if (st.isDirectory()) throw new Error(p + ' 是目录，不是文件');
      if (st.size > MAX_READ_BYTES) throw new Error('文件太大（' + Math.round(st.size / 1024) + ' KB），超过 5 MB 限制');
      const buf = fs.readFileSync(p);
      if (isBinary(buf)) throw new Error('看起来是二进制文件，无法作为文本读取（大小 ' + Math.round(buf.length / 1024) + ' KB）');
      const lines = buf.toString('utf8').split(/\r?\n/);
      const offset = Math.max(1, Number(args.offset || 1));
      const limit = args.limit ? Number(args.limit) : lines.length;
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      return '文件: ' + p + '\n共 ' + lines.length + ' 行，显示第 ' + offset + '-' + Math.min(offset - 1 + limit, lines.length) + ' 行\n\n' + slice.join('\n');
    }
    case 'write_file': {
      const p = resolveAllowed(args.path);
      const content = String(args.content === undefined ? '' : args.content);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content, 'utf8');
      return '已写入 ' + p + '（' + Buffer.byteLength(content, 'utf8') + ' 字节）';
    }
    case 'create_directory': {
      const p = resolveAllowed(args.path);
      fs.mkdirSync(p, { recursive: true });
      return '已创建目录 ' + p;
    }
    case 'search_files': {
      const root = args.root ? resolveAllowed(args.root) : (ROOTS[0] || BASE_DIR);
      const pattern = String(args.pattern || '');
      if (!pattern) throw new Error('pattern 不能为空');
      const recursive = args.recursive !== false;
      const maxResults = Math.min(Number(args.maxResults || 100), 500);
      const list = searchFiles(root, pattern, recursive, maxResults);
      if (!list.length) return '在 ' + root + ' 中没有找到匹配 "' + pattern + '" 的文件';
      return '在 ' + root + ' 找到 ' + list.length + ' 个匹配 "' + pattern + '" 的文件：\n' + list.map((f, i) => (i + 1) + '. ' + f).join('\n');
    }
    case 'web_search':
      return await webSearch(String(args.query || ''), Math.min(Number(args.maxResults || 8), 20));
    case 'web_fetch':
      return await webFetchText(String(args.url || ''), Math.min(Number(args.maxChars || 8000), 50000));
    case 'hot_news':
      return await hotNews(args);
    case 'append_diary':
      return appendDiary(args);
    case 'nas_status':
      return nasStatus();
    case 'community_scan':
      return await communityScan(args);
    default:
      throw new Error('未知工具: ' + name);
  }
}

// ===== HTTP / MCP =====
function sse(res, status, obj, extraHeaders) {
  const body = 'event: message\ndata: ' + JSON.stringify(obj) + '\n\n';
  const buf = Buffer.from(body, 'utf8');
  const headers = Object.assign({
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'content-length': String(buf.length),
    'access-control-allow-origin': '*'
  }, extraHeaders || {});
  res.writeHead(status, headers);
  res.end(buf);
}

function tokenFromRequest(req, u) {
  const q = u.searchParams.get('token');
  if (q) return q;
  const h = req.headers['x-auth-token'];
  if (h) return String(h).trim();
  const m = /^\/(?:mcp|tools)\/([A-Za-z0-9_-]{6,})$/.exec(u.pathname);
  if (m) return m[1];
  return '';
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': '*'
    });
    return res.end();
  }

  let u;
  try { u = new URL(req.url, 'http://127.0.0.1'); }
  catch (e) { return res.writeHead(400).end('bad url'); }

  if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/health')) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('onecloud mcp OK, ' + TOOLS.length + ' tools, node ' + process.version);
  }

  if (req.method === 'GET' && (u.pathname === '/status' || u.pathname === '/nas_status')) {
    loadConfig();
    if (TOKEN) {
      const given = tokenFromRequest(req, u);
      if (given !== TOKEN) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Unauthorized');
      }
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(nasStatus());
  }

  const postPath = /^\/(mcp|tools)(\/[A-Za-z0-9_-]{6,})?$/.test(u.pathname);
  if (req.method !== 'POST' || !postPath) return sse(res, 405, { error: 'method not allowed' });

  loadConfig();
  if (TOKEN) {
    const given = tokenFromRequest(req, u);
    if (given !== TOKEN) {
      log('DENY ip=' + (req.socket && req.socket.remoteAddress) + ' path=' + u.pathname);
      return sse(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: 缺少或错误的访问口令，请在地址后加 ?token=口令 或 /mcp/<口令>' } });
    }
  }

  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    let msg;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      log('PARSE-FAIL');
      return sse(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
    }
    const id = msg.id === undefined ? null : msg.id;
    const method = msg.method;
    const params = msg.params || {};
    log('REQ method=' + method + ' tool=' + (params.name || '') + ' args=' + JSON.stringify(params.arguments || {}).slice(0, 200));

    if (method && method.startsWith('notifications/')) {
      res.writeHead(202);
      return res.end();
    }

    try {
      if (method === 'initialize') {
        return sse(res, 200, {
          jsonrpc: '2.0',
          id: id,
          result: {
            protocolVersion: (params.protocolVersion || '2024-11-05'),
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'onecloud-mcp', version: '1.0.0' }
          }
        }, { 'mcp-session-id': 'onecloud-' + Date.now() });
      }
      if (method === 'ping') {
        return sse(res, 200, { jsonrpc: '2.0', id: id, result: {} });
      }
      if (method === 'tools/list') {
        return sse(res, 200, { jsonrpc: '2.0', id: id, result: { tools: TOOLS } });
      }
      if (method === 'tools/call') {
        const name = params.name;
        const tool = TOOLS.find(t => t.name === name);
        if (!tool) return sse(res, 200, { jsonrpc: '2.0', id: id, result: { content: [{ type: 'text', text: '未知工具: ' + name }], isError: true } });
        try {
          const out = await handleCall(name, params.arguments || {});
          const content = Array.isArray(out) ? out : [{ type: 'text', text: String(out) }];
          log('CALL ok tool=' + name);
          return sse(res, 200, { jsonrpc: '2.0', id: id, result: { content: content } });
        } catch (e) {
          log('CALL err tool=' + name + ' ' + e.message);
          return sse(res, 200, { jsonrpc: '2.0', id: id, result: { content: [{ type: 'text', text: '错误: ' + e.message }], isError: true } });
        }
      }
      return sse(res, 200, { jsonrpc: '2.0', id: id, error: { code: -32601, message: 'Method not found: ' + method } });
    } catch (e) {
      log('FATAL ' + e.message);
      return sse(res, 500, { jsonrpc: '2.0', id: id, error: { code: -32603, message: e.message } });
    }
  });
});

process.on('uncaughtException', (e) => { log('UNCAUGHT ' + (e && e.stack || e)); });
process.on('unhandledRejection', (e) => { log('UNHANDLED ' + (e && e.stack || e)); });

loadConfig();
server.listen(PORT, '0.0.0.0', () => {
  log('LISTEN ' + PORT + ' tools=' + TOOLS.length + ' roots=' + ROOTS.join(';') + ' token=' + (TOKEN ? 'on' : 'off'));
  console.log('onecloud MCP listening on ' + PORT + ', tools=' + TOOLS.length);
});
