/**
 * 抖音避雷清单（社区共建黑名单）网页端原型
 * 技术栈：Node.js 原生 http + 内置 node:sqlite（无第三方依赖，可直接 node server.js 运行）
 *
 * 合规说明：
 * - 本系统只维护“本社区用户标记的避雷清单”，计数为本站统计，不代表抖音官方数据。
 * - 不提供自动拉黑、不读取抖音账号黑名单、不收集抖音账号密码或登录 cookie。
 * - 拉黑动作由用户在抖音 App 内手动完成；本站仅做链接收录、分类、计数与清单管理。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
// 一键拉黑：把清单推给本机的「抖音拉黑管家」，由它拉起 Edge 在后台逐条执行
const blocker = require('./blocker');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DB_DIR = path.join(ROOT, 'data');
// 默认用 data/blocklist.db；调试时可以用环境变量 BL_DB 指到别的库，不动正式数据
const DB_FILE = process.env.BL_DB || path.join(DB_DIR, 'blocklist.db');

if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });

// ---------- SQLite 存储 ----------
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_guest INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS creators (
    id TEXT PRIMARY KEY,
    external_key TEXT,
    sec_uid TEXT,
    raw_link TEXT,
    nickname TEXT NOT NULL,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_by TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (created_by) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS creator_categories (
    creator_id TEXT NOT NULL,
    category TEXT NOT NULL,
    PRIMARY KEY (creator_id, category),
    FOREIGN KEY (creator_id) REFERENCES creators(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS marks (
    id TEXT PRIMARY KEY,
    creator_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    reason TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (creator_id, user_id),
    FOREIGN KEY (creator_id) REFERENCES creators(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS appeals (
    id TEXT PRIMARY KEY,
    creator_id TEXT NOT NULL,
    contact TEXT,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (creator_id) REFERENCES creators(id) ON DELETE CASCADE
  );
  -- 别人分享过来的清单文件：只存档展示，不并进「我的本地记录」
  CREATE TABLE IF NOT EXISTS shared_lists (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    file_name TEXT NOT NULL,
    owner_nickname TEXT,
    owner_douyin_id TEXT,
    owner_home TEXT,
    exported_at INTEGER,
    imported_at INTEGER NOT NULL,
    item_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS shared_list_items (
    id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL,
    nickname TEXT,
    sec_uid TEXT,
    external_key TEXT,
    visit_url TEXT,
    categories TEXT,
    reason TEXT,
    marked_at INTEGER,
    FOREIGN KEY (list_id) REFERENCES shared_lists(id) ON DELETE CASCADE
  );
  -- 从我的清单里移出的博主：留档在「我的移除记录列表」，方便回头看和恢复
  CREATE TABLE IF NOT EXISTS removed_records (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    creator_id TEXT,
    nickname TEXT,
    sec_uid TEXT,
    external_key TEXT,
    visit_url TEXT,
    categories TEXT,
    reason TEXT,
    marked_at INTEGER,
    removed_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// 增量迁移：给已存在的库补字段（失败说明已存在，忽略）
function ensureColumn(table, column, ddl) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`); } catch (e) { /* 已存在 */ }
}
ensureColumn('creators', 'resolve_state', "resolve_state TEXT DEFAULT ''");
ensureColumn('creators', 'resolve_note', "resolve_note TEXT DEFAULT ''");
// 我的抖音身份：昵称 / 抖音号 / 主页链接，导出文件名与清单署名都用它
ensureColumn('users', 'douyin_nickname', "douyin_nickname TEXT DEFAULT ''");
ensureColumn('users', 'douyin_id', "douyin_id TEXT DEFAULT ''");
ensureColumn('users', 'douyin_home', "douyin_home TEXT DEFAULT ''");
// 标记次数：除了本站用户标记数，还加上导入他人清单时发现的重复证据（每条 +1）
ensureColumn('creators', 'mark_bonus', 'mark_bonus INTEGER DEFAULT 0');
// 一键拉黑的结果：blocked=管家已拉黑 / failed=没点上 / muted=已屏蔽
ensureColumn('creators', 'block_state', "block_state TEXT DEFAULT ''");
ensureColumn('creators', 'block_at', 'block_at INTEGER DEFAULT 0');
ensureColumn('creators', 'block_note', "block_note TEXT DEFAULT ''");
// 导入的清单：derived=1 表示这是「本地改动」另存出来的副本，原分享文件保持不动
ensureColumn('shared_lists', 'derived', 'derived INTEGER DEFAULT 0');
ensureColumn('shared_lists', 'parent_id', "parent_id TEXT DEFAULT ''");
ensureColumn('shared_lists', 'origin_name', "origin_name TEXT DEFAULT ''");
// 清单里每条的标记次数（导入时取文件里的值，遇到跨清单重复再 +1）
ensureColumn('shared_list_items', 'mark_count', 'mark_count INTEGER DEFAULT 0');
// 删除的清单先只打时间戳（软删除），这样「删除历史记录」里还能还原；0 = 没删
ensureColumn('shared_lists', 'deleted_at', 'deleted_at INTEGER DEFAULT 0');
// 移除记录记下「原来属于哪份清单」，恢复时才知道该放回哪儿
ensureColumn('removed_records', 'source_list_id', "source_list_id TEXT DEFAULT ''");
ensureColumn('removed_records', 'source_list_name', "source_list_name TEXT DEFAULT ''");

// 删除历史最多留 10 份，超出的连条目一起真删（旧版本留下的孤儿也顺手清）
function pruneDeletedLists(userId) {
  const extra = db.prepare(`SELECT id FROM shared_lists WHERE user_id = ? AND COALESCE(deleted_at, 0) > 0
                            ORDER BY deleted_at DESC LIMIT -1 OFFSET 10`).all(userId);
  extra.forEach((l) => {
    db.prepare('DELETE FROM shared_list_items WHERE list_id = ?').run(l.id);
    db.prepare('DELETE FROM shared_lists WHERE id = ?').run(l.id);
  });
  // 归档里残留的移除记录指向已不存在的清单时，把来源名字留下、id 清空
  db.prepare(`UPDATE removed_records SET source_list_id = ''
              WHERE user_id = ? AND source_list_id != ''
                AND source_list_id NOT IN (SELECT id FROM shared_lists)`).run(userId);
}

// 分类口径调整：引战带货 改名 带货博主；无营养内容 / 虚假宣传 下线（老数据一并清掉）
try {
  db.prepare("UPDATE OR REPLACE creator_categories SET category = '带货博主' WHERE category = '引战带货'").run();
  db.prepare("DELETE FROM creator_categories WHERE category IN ('无营养内容', '虚假宣传')").run();
} catch (e) { /* 首次建库时表里还没有数据，忽略 */ }

// ---------- 工具 ----------
function uid(prefix) { return prefix + '_' + crypto.randomBytes(8).toString('hex'); }

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { resolve({}); } });
  });
}

// 从分享链接 / 主页链接中提取博主标识。
// 抖音主页常见形式：https://www.douyin.com/user/xxxxxxxx（sec_uid）、抖音号、短链 v.douyin.com/xxxx
// 原型阶段：优先提取 /user/ 后的标识；否则把整段可识别串作为 external_key；昵称由用户填写。
function parseCreatorLink(link) {
  const text = String(link || '').trim();
  let secUid = '';
  let key = '';
  let visitUrl = '';

  // 1) 主页链接：/user/<sec_uid>
  const userM = text.match(/douyin\.com\/user\/([^/?#&\s]+)/);
  if (userM) {
    secUid = userM[1];
    key = secUid;
    visitUrl = 'https://www.douyin.com/user/' + secUid;
  }

  // 2) 作品链接：/video/<id> 或 /note/<id>
  if (!key) {
    const workM = text.match(/douyin\.com\/(?:video|note)\/(\d+)/);
    if (workM) {
      key = workM[1];
      visitUrl = 'https://www.douyin.com/' + (text.includes('/note/') ? 'note/' : 'video/') + workM[1];
    }
  }

  // 3) 短链：v.douyin.com/<key>
  if (!key) {
    const shortM = text.match(/v\.douyin\.com\/([A-Za-z0-9_-]+)/);
    if (shortM) {
      key = shortM[1];
      visitUrl = 'https://v.douyin.com/' + shortM[1] + '/';
    }
  }

  // 4) 兜底：文本里任意 http(s) 链接
  if (!visitUrl) {
    const anyM = text.match(/https?:\/\/[^\s，。、；）)】"'<>]+/);
    if (anyM) visitUrl = anyM[0];
  }
  if (!key) key = text.replace(/^https?:\/\//, '').slice(0, 64);

  // raw_link 只存干净的链接，绝不把整段分享口令原样存库（否则前端拿不到可跳转地址）
  return { externalKey: key, secUid, rawLink: visitUrl };
}

// 计算「去抖音」按钮的跳转地址：优先主页，其次可跳转链接，最后用短链标识拼回 v.douyin.com
function visitUrlOf(row) {
  if (row.sec_uid) return 'https://www.douyin.com/user/' + row.sec_uid;
  if (row.raw_link && /^https?:\/\//i.test(row.raw_link)) return row.raw_link;
  const k = row.external_key || '';
  if (/^[A-Za-z0-9_-]{5,32}$/.test(k)) return 'https://v.douyin.com/' + k + '/';
  return '';
}

const CATEGORIES = ['营销号', '一剪没', '带货博主', '官号推销', '搬运抄袭', '跟风硬吹', '其他'];
// 避雷理由字数上限，前后端共用同一个口径
const REASON_MAX = 100;

// 标记次数档位：lt50 / lt200 / lt500 / lt1000 / gt2000（空 = 全部）
const MARKS_RULES = {
  lt50: (n) => n < 50,
  lt200: (n) => n < 200,
  lt500: (n) => n < 500,
  lt1000: (n) => n < 1000,
  gt2000: (n) => n > 2000,
};

// 名称排序：按中文拼音（ICU 的 zh 排序），字母/数字开头的排在最前面
const nameKey = (s) => {
  const v = String(s || '').trim();
  return (/^[0-9A-Za-z]/.test(v) ? '0' : '1') + v;
};
const cmpName = (a, b) => nameKey(a.nickname).localeCompare(nameKey(b.nickname), 'zh-Hans-CN');

// 三个列表（我的记录 / 移除记录 / 他人清单）共用同一套筛选、搜索、排序口径，
// 这样「所有列表」切换后筛选按钮的行为完全一致。
function queryList(list, sp, timeOf) {
  const cat = sp.get('category') || '';
  const marks = sp.get('marks') || '';
  const q = (sp.get('q') || '').trim().toLowerCase();
  const sort = sp.get('sort') || 'time_desc';
  const from = parseInt(sp.get('from') || '0', 10) || 0; // 毫秒时间戳，含
  const to = parseInt(sp.get('to') || '0', 10) || 0;     // 毫秒时间戳，含

  let out = list;
  if (cat) out = out.filter((c) => (c.categories || []).includes(cat));
  if (marks && MARKS_RULES[marks]) out = out.filter((c) => MARKS_RULES[marks](c.markCount || 0));
  if (q) {
    out = out.filter((c) => String(c.nickname || '').toLowerCase().includes(q)
      || String(c.externalKey || '').toLowerCase().includes(q)
      || String(c.reason || '').toLowerCase().includes(q));
  }
  if (from || to) {
    out = out.filter((c) => {
      const t = timeOf(c);
      if (from && t < from) return false;
      if (to && t > to) return false;
      return true;
    });
  }

  const arr = out.slice();
  switch (sort) {
    case 'name_asc': arr.sort(cmpName); break;
    case 'name_desc': arr.sort((a, b) => cmpName(b, a)); break;
    case 'time_asc': arr.sort((a, b) => timeOf(a) - timeOf(b)); break;
    case 'marks': arr.sort((a, b) => (b.markCount || 0) - (a.markCount || 0)); break;
    case 'newest':
    case 'time_desc':
    default: arr.sort((a, b) => timeOf(b) - timeOf(a));
  }
  return arr;
}

// 「是不是同一个博主」的判定口径：主页链接优先（sec_uid），其次去掉参数的主页地址
function linkKey(obj) {
  const sec = String((obj && obj.secUid) || '').trim();
  if (sec) return 'u:' + sec;
  const raw = String((obj && (obj.visitUrl || obj.rawLink)) || '').trim();
  const m = raw.match(/douyin\.com\/user\/([^/?#&\s]+)/);
  if (m) return 'u:' + m[1];
  if (raw) return 'l:' + raw.replace(/^https?:\/\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
  const k = String((obj && obj.externalKey) || '').trim();
  return k ? 'k:' + k : '';
}

// 重新把这名博主加回清单时，顺手清掉它的移除记录，免得两份列表里同时出现
function clearRemovedRecord(userId, creatorId) {
  try {
    db.prepare('DELETE FROM removed_records WHERE user_id = ? AND creator_id = ?').run(userId, creatorId);
  } catch (e) { /* 老库没这张表时忽略 */ }
}

// 读取某博主的分类数组
// ---------- 视频链接 → 作者主页 解析 ----------
// 抖音接口要 a_bogus 签名，纯 HTTP 拿不到作者；用本机 Edge（Playwright）现场渲染视频页取作者区块。
const RESOLVER = path.join(ROOT, 'tools', 'resolve_author.py');

function findPython() {
  if (process.env.PYTHON) return process.env.PYTHON;
  // 包里自带的 Python 优先（全量版），其次是本机装过的，最后交给 PATH
  const bundled = path.join(ROOT, 'python', 'python.exe');
  if (fs.existsSync(bundled)) return bundled;
  const cands = [
    'C:\\Users\\Z\\AppData\\Local\\Programs\\Python\\Python312\\python.exe',
    'python',
    'py',
  ];
  for (const c of cands) {
    if (path.isAbsolute(c)) { if (fs.existsSync(c)) return c; }
    else return c; // 交给 PATH
  }
  return 'python';
}
const PYTHON = findPython();

function resolveByBrowser(link) {
  return new Promise((resolve) => {
    if (!fs.existsSync(RESOLVER)) return resolve({ ok: false, error: '当前设备没有浏览器解析器（手机端请粘贴博主主页链接）' });
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const child = spawn(PYTHON, [RESOLVER, String(link || '')], { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      finish({ ok: false, error: '解析超时（90 秒），可能被抖音风控拦住，稍后重试' });
    }, 90000);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => {
      clearTimeout(timer);
      const msg = /ENOENT/.test(String(e && e.message))
        ? '当前设备没有 Python，无法用浏览器解析；手机端请粘贴博主主页链接'
        : '启动解析器失败: ' + e.message;
      finish({ ok: false, error: msg });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const lines = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('{'));
      const last = lines[lines.length - 1];
      if (!last) return finish({ ok: false, error: (err || '解析器没有输出').slice(0, 200) });
      try { finish(JSON.parse(last)); } catch (e) { finish({ ok: false, error: '解析结果无法识别' }); }
    });
  });
}

// ---------- 用系统自带 Edge 无头渲染（不需要 Python / Playwright） ----------
// 视频页纯 HTTP 拿到的是 JS 挑战页；让本机 Edge 以 --dump-dom 跑一遍 JS，
// 输出的 DOM 里带 schema.org 面包屑：昵称 + https://www.douyin.com/user/<sec_uid>。
function findBrowserExe() {
  if (process.env.EDGE_PATH && fs.existsSync(process.env.EDGE_PATH)) return process.env.EDGE_PATH;
  const cands = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const c of cands) { if (fs.existsSync(c)) return c; }
  return '';
}

function parseAuthorFromDom(html) {
  const s = String(html || '');
  // 优先：面包屑里 name + item 成对出现
  let m = s.match(/"name"\s*:\s*"([^"]{1,60})"\s*,\s*"item"\s*:\s*"https:\/\/www\.douyin\.com\/user\/(MS4wLjABAAAA[A-Za-z0-9_-]{20,120})"/);
  if (m) return { nickname: m[1], secUid: m[2] };
  // 兜底：DOM 里任意一处 /user/<sec_uid>
  m = s.match(/(?:https:\/\/www\.douyin\.com)?\/user\/(MS4wLjABAAAA[A-Za-z0-9_-]{20,120})/);
  if (m) {
    const nk = s.match(/"name"\s*:\s*"([^"]{1,60})"/);
    return { nickname: nk ? nk[1] : '', secUid: m[1] };
  }
  return null;
}

function resolveByEdge(link) {
  return new Promise((resolve) => {
    const exe = findBrowserExe();
    if (!exe) return resolve({ ok: false, error: '这台电脑没找到 Edge/Chrome，视频链接解析不了；请改贴博主主页链接' });
    const profileDir = path.join(process.env.TEMP || require('os').tmpdir(), 'bl-edge-profile');
    try { fs.mkdirSync(profileDir, { recursive: true }); } catch (e) {}
    const args = [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--mute-audio',
      '--user-data-dir=' + profileDir,
      '--virtual-time-budget=8000',
      '--dump-dom',
      String(link || ''),
    ];
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const child = spawn(exe, args, { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      finish({ ok: false, error: '浏览器解析超时（75 秒），可能被抖音风控拦住，稍后重试或改贴主页链接' });
    }, 75000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', () => {});
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: '启动浏览器失败: ' + e.message }); });
    child.on('close', () => {
      clearTimeout(timer);
      const hit = parseAuthorFromDom(out);
      if (!hit || !hit.secUid) return finish({ ok: false, error: '浏览器打开了页面但没找到作者信息，可能被风控，稍后重试或改贴主页链接' });
      finish({
        ok: true,
        secUid: hit.secUid,
        nickname: hit.nickname || '',
        uniqueId: '',
        profileUrl: 'https://www.douyin.com/user/' + hit.secUid,
      });
    });
  });
}

// ---------- 纯 HTTP 解析（不需要浏览器，手机也能用） ----------
// 抖音主页 HTML 现在返回的是 JS 反爬挑战页，抓不到昵称；
// 但 web/api/v2/user/info 这个老接口仍可匿名访问，返回 status_code=0 与 user_info.nickname。
const HTTP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

async function httpJson(url, ms = 12000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': HTTP_UA,
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Referer': 'https://www.douyin.com/',
      },
      redirect: 'follow',
      signal: ac.signal,
    });
    const txt = await res.text();
    let json = null;
    try { json = JSON.parse(txt); } catch (e) { json = null; }
    return { status: res.status, url: res.url || url, json, text: txt };
  } finally {
    clearTimeout(timer);
  }
}

// 三种结果：
//   { handled: true, ok: true, secUid, nickname }  解析成功
//   { handled: true, ok: false, error }            明确了失败原因，不必再动浏览器
//   { handled: false }                             纯 HTTP 拿不到，交给浏览器渲染
async function resolveByHttp(link) {
  const text = String(link || '').trim();
  const parsed = parseCreatorLink(text);
  // 分享口令里常带「看看【某某的作品】」，没有 sec_uid 时先用它兜个昵称
  const nickInText = (text.match(/【([^】]{1,40})的作品】/) || [])[1] || '';

  let secUid = parsed.secUid || '';
  let uniqueId = '';
  if (!secUid) {
    // 直接填抖音号（纯字母数字下划线）也支持
    const q = text.match(/^([A-Za-z0-9_.-]{2,30})$/);
    if (q) uniqueId = q[1];
  }

  if (!secUid && !uniqueId) {
    // 视频/短链：纯 HTTP 拿不到作者，分享文案里有昵称就先记下来
    if (nickInText) return { handled: true, ok: true, secUid: '', nickname: nickInText, note: '昵称取自分享文案' };
    return { handled: false };
  }

  const qs = secUid ? 'sec_uid=' + encodeURIComponent(secUid) : 'unique_id=' + encodeURIComponent(uniqueId);
  let r;
  try {
    r = await httpJson('https://www.iesdouyin.com/web/api/v2/user/info/?' + qs);
  } catch (e) {
    return { handled: false };
  }
  const j = r.json;
  if (!j) return { handled: false };
  if (j.status_code === 5 || !j.user_info) {
    return { handled: true, ok: false, error: '抖音接口没有返回该博主（' + (j.status_msg || '未知原因') + '），请确认主页链接是否完整' };
  }
  const info = j.user_info;
  const nickname = String(info.nickname || '').trim().slice(0, 40);
  const realSec = String(info.sec_uid || secUid || '').trim();
  if (!nickname) return { handled: true, ok: false, error: '抖音接口没有返回昵称' };
  return {
    handled: true,
    ok: true,
    secUid: realSec,
    nickname,
    uniqueId: String(info.unique_id || ''),
    profileUrl: realSec ? 'https://www.douyin.com/user/' + realSec : '',
  };
}

// 统一入口：先走纯 HTTP（快、手机可用），拿不到再退回本机浏览器渲染
async function resolveAuthor(link, cleanTarget) {
  const target = cleanTarget || link;
  let http = null;
  try { http = await resolveByHttp(link); } catch (e) { http = null; }

  if (http && http.handled) {
    if (http.ok && http.secUid) return http;   // 主页链接/抖音号：信息已完整
    if (!http.ok) return http;                 // 明确的失败原因，别再去开浏览器
    // 只有昵称（来自分享文案）：继续试浏览器补 sec_uid
  }

  const br = await resolveByEdge(target);
  if (br && br.ok) return br;
  const pb = await resolveByBrowser(target);
  if (pb && pb.ok) return pb;
  if (http && http.handled) return http;       // 浏览器不可用，就用昵称兜底
  return pb || br || { ok: false, error: '解析失败' };
}

function looksResolvable(link) {
  const s = String(link || '');
  if (/douyin\.com|modal_id=|item_ids=/.test(s)) return true;
  // 只填了抖音号（纯字母数字下划线）也去查一次
  return /^[A-Za-z0-9_.-]{2,30}$/.test(s.trim());
}

// 同一博主可能先按视频链接收录、后来又按主页链接收录：external_key 不同但 sec_uid 相同。
// 解析出 sec_uid 后把重复的那条并进较早的一条，避免一个人出现两条记录。
function mergeCreators(keepId, dupId) {
  if (!keepId || !dupId || keepId === dupId) return keepId;
  const keep = db.prepare('SELECT * FROM creators WHERE id = ?').get(keepId);
  const dup = db.prepare('SELECT * FROM creators WHERE id = ?').get(dupId);
  if (!keep || !dup) return keepId;

  db.prepare(`INSERT OR IGNORE INTO marks (id, creator_id, user_id, reason, created_at)
              SELECT id, ?, user_id, reason, created_at FROM marks WHERE creator_id = ?`).run(keepId, dupId);
  db.prepare(`INSERT OR IGNORE INTO creator_categories (creator_id, category)
              SELECT ?, category FROM creator_categories WHERE creator_id = ?`).run(keepId, dupId);
  if (!keep.external_key && dup.external_key) {
    db.prepare('UPDATE creators SET external_key = ? WHERE id = ?').run(dup.external_key, keepId);
  }
  if (!keep.raw_link && dup.raw_link) {
    db.prepare('UPDATE creators SET raw_link = ? WHERE id = ?').run(dup.raw_link, keepId);
  }
  if ((!keep.reason || !keep.reason.trim()) && dup.reason) {
    db.prepare('UPDATE creators SET reason = ? WHERE id = ?').run(dup.reason, keepId);
  }
  db.prepare('DELETE FROM marks WHERE creator_id = ?').run(dupId);
  db.prepare('DELETE FROM creator_categories WHERE creator_id = ?').run(dupId);
  db.prepare('DELETE FROM creators WHERE id = ?').run(dupId);
  return keepId;
}

// 解析成功后写回博主记录；返回最终生效的记录 id（若发现重复会被合并）
function applyResolved(creatorId, r, keepNickname) {
  const nick = String(r.nickname || '').slice(0, 40);
  const wantNick = (!keepNickname || !String(keepNickname).trim() || keepNickname === '未命名博主') && nick;

  // 只有昵称、没有 sec_uid（例如从分享文案里拿到的）：也值得写回去，至少别再显示「未命名博主」
  if (r.ok && !r.secUid && nick) {
    if (wantNick) {
      db.prepare("UPDATE creators SET nickname = ?, resolve_state = 'ok', resolve_note = ? WHERE id = ?")
        .run(nick, String(r.note || '').slice(0, 200), creatorId);
    } else {
      db.prepare("UPDATE creators SET resolve_state = 'ok', resolve_note = ? WHERE id = ?")
        .run(String(r.note || '').slice(0, 200), creatorId);
    }
    return creatorId;
  }

  if (r.ok && r.secUid) {
    const nick = String(r.nickname || '').slice(0, 40);
    const patchNick = (!keepNickname || !String(keepNickname).trim() || keepNickname === '未命名博主') && nick;
    if (patchNick) {
      db.prepare("UPDATE creators SET sec_uid = ?, nickname = ?, resolve_state = 'ok', resolve_note = '' WHERE id = ?")
        .run(r.secUid, nick, creatorId);
    } else {
      db.prepare("UPDATE creators SET sec_uid = ?, resolve_state = 'ok', resolve_note = '' WHERE id = ?")
        .run(r.secUid, creatorId);
    }
    const twin = db.prepare('SELECT id FROM creators WHERE sec_uid = ? AND id != ?').get(r.secUid, creatorId);
    if (twin) return mergeCreators(twin.id, creatorId);
    return creatorId;
  }
  db.prepare("UPDATE creators SET resolve_state = 'failed', resolve_note = ? WHERE id = ?")
    .run(String(r.error || '解析失败').slice(0, 200), creatorId);
  return creatorId;
}

// ---------- 批量解析：手机同步进来一堆没昵称/没主页的博主，一次跑完，不用一个个点 ----------
const RESOLVE_GAP_MS = 1200;   // 两条之间喘口气，别把抖音打得太狠
let resolveJob = null;         // { userId, total, done, ok, failed, running, current, ... }

function resolveTargetOf(row) {
  if (row.sec_uid) return 'https://www.douyin.com/user/' + row.sec_uid;
  if (row.raw_link) return row.raw_link;
  const k = String(row.external_key || '');
  if (/^[A-Za-z0-9_-]{5,32}$/.test(k)) return 'https://v.douyin.com/' + k + '/';
  return '';
}

// 还缺东西的记录：没有主页 sec_uid，或者还没有像样的昵称
function needsResolve(row) {
  const nick = String(row.nickname || '').trim();
  const hasName = nick && nick !== '未命名博主';
  return !row.sec_uid || !hasName;
}

// 当前用户清单里，所有还没解析出来的、且拿得出可解析链接的记录
function pendingResolveRows(userId) {
  const rows = db.prepare(`
    SELECT c.* FROM creators c
    JOIN marks m ON m.creator_id = c.id AND m.user_id = ?
    WHERE c.status != 'removed'
    ORDER BY c.created_at ASC`).all(userId);
  return rows.filter((r) => needsResolve(r) && looksResolvable(resolveTargetOf(r)));
}

function resolveJobView() {
  const j = resolveJob;
  if (!j) return null;
  return {
    running: !!j.running,
    total: j.total,
    done: j.done,
    ok: j.ok,
    failed: j.failed,
    current: j.current || '',
    startedAt: j.startedAt || 0,
    finishedAt: j.finishedAt || 0,
    lastError: j.lastError || '',
  };
}

async function runResolveBatch(userId) {
  const rows = pendingResolveRows(userId);
  const job = {
    userId, total: rows.length, done: 0, ok: 0, failed: 0,
    running: true, current: '', startedAt: Date.now(), finishedAt: 0, lastError: '', cancel: false,
  };
  resolveJob = job;
  for (const row of rows) {
    if (job.cancel) break;
    job.current = String(row.nickname || '未命名博主');
    db.prepare("UPDATE creators SET resolve_state = 'pending' WHERE id = ?").run(row.id);
    let r;
    try {
      r = await resolveAuthor(resolveTargetOf(row));
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    try {
      applyResolved(row.id, r, row.nickname);
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    job.done += 1;
    if (r && r.ok) job.ok += 1;
    else {
      job.failed += 1;
      job.lastError = String((r && r.error) || '解析失败').slice(0, 120);
    }
    if (job.cancel) break;
    await new Promise((res) => setTimeout(res, RESOLVE_GAP_MS));
  }
  job.running = false;
  job.finishedAt = Date.now();
  job.current = '';
  console.log('[批量解析] 结束：共 ' + job.total + ' 条，成功 ' + job.ok + '，失败 ' + job.failed);
}

function categoriesOf(creatorId) {
  const rows = db.prepare('SELECT category FROM creator_categories WHERE creator_id = ?').all(creatorId);
  return rows.map((r) => r.category);
}

// 组装博主输出对象（含标记次数、当前用户是否已标记）
function shapeCreator(row, userId) {
  const base = db.prepare('SELECT COUNT(*) AS n FROM marks WHERE creator_id = ?').get(row.id).n;
  // 标记次数 = 本站用户标记数 + 导入他人清单时发现的重复证据数
  const markCount = base + (Number(row.mark_bonus) || 0);
  let myMark = false;
  let markedAt = 0;
  if (userId) {
    const m = db.prepare('SELECT created_at FROM marks WHERE creator_id = ? AND user_id = ?').get(row.id, userId);
    myMark = !!m;
    markedAt = m ? m.created_at : 0;
  }
  return {
    id: row.id,
    externalKey: row.external_key || '',
    secUid: row.sec_uid || '',
    rawLink: row.raw_link || '',
    visitUrl: visitUrlOf(row),
    nickname: row.nickname,
    categories: categoriesOf(row.id),
    reason: row.reason || '',
    status: row.status,
    resolveState: row.resolve_state || '',
    resolveNote: row.resolve_note || '',
    blockState: row.block_state || '',
    blockedAt: Number(row.block_at) || 0,
    blockNote: row.block_note || '',
    createdAt: row.created_at,
    markCount,
    myMark,
    markedAt,
  };
}

// ---------- 会话（原型用内存 + 简单 token，正式版应接 OAuth / 账号体系） ----------
const sessions = new Map(); // token -> userId

function getSessionUser(req) {
  const auth = req.headers['authorization'] || '';
  const token = auth.replace(/^Bearer\s+/, '');
  const userId = sessions.get(token);
  return userId ? db.prepare('SELECT * FROM users WHERE id = ?').get(userId) || null : null;
}

// ---------- 我的抖音身份（导出文件名、清单署名都用它） ----------
function shapeMe(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    douyinNickname: user.douyin_nickname || '',
    douyinId: user.douyin_id || '',
    douyinHome: user.douyin_home || '',
  };
}

// 只认能跳转的 http(s) 链接，其余一律存空
function cleanUrl(u) {
  const s = String(u || '').trim();
  return /^https?:\/\//i.test(s) ? s.slice(0, 500) : '';
}

// 本机只有一个访客身份：/api/guest 和局域网同步都用它，避免同步时凭空多出一个用户
function ensureGuestUser() {
  let user = db.prepare('SELECT * FROM users WHERE is_guest = 1').get();
  if (!user) {
    const id = uid('u');
    db.prepare('INSERT INTO users (id, name, is_guest, created_at) VALUES (?, ?, 1, ?)')
      .run(id, '访客_' + crypto.randomBytes(3).toString('hex'), Date.now());
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  }
  return user;
}

// ---------- 路由 ----------
async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // /api/...
  const method = req.method;

  // 匿名访问：原型提供临时访客身份，便于演示标记去重；正式版替换为正式登录。
  if (parts[1] === 'guest' && method === 'POST') {
    let user = db.prepare('SELECT * FROM users WHERE is_guest = 1').get();
    if (!user) {
      user = { id: uid('u'), name: '访客_' + crypto.randomBytes(3).toString('hex'), isGuest: 1, createdAt: Date.now() };
      db.prepare('INSERT INTO users (id, name, is_guest, created_at) VALUES (?, ?, ?, ?)')
        .run(user.id, user.name, user.isGuest, user.createdAt);
    }
    const token = uid('t');
    sessions.set(token, user.id);
    return json(res, 200, { token, user: { id: user.id, name: user.name } });
  }

  const user = getSessionUser(req);

  // 带了 token 却查不到会话（服务端重启过、或换了设备）：明确回 401，
  // 前端据此自动换新访客身份重试。否则会静默返回空列表，页面看起来像「一条都没有」。
  const authHeader = String(req.headers['authorization'] || '');
  if (!user && /^Bearer\s+\S+/.test(authHeader)) {
    return json(res, 401, { error: '身份已过期，请重新获取访客身份' });
  }

  // 分类列表
  if (parts[1] === 'categories' && method === 'GET') {
    return json(res, 200, { categories: CATEGORIES });
  }

  // 我的本地记录/拉黑博主列表（只返回我自己标记过的；移出后即刻消失）
  if (parts[1] === 'creators' && method === 'GET') {
    if (!user) return json(res, 200, { list: [], total: 0, sort: 'time_desc' });
    const rows = db.prepare(`SELECT c.*, m.created_at AS marked_at FROM creators c
                             JOIN marks m ON m.creator_id = c.id
                             WHERE m.user_id = ? AND c.status != 'removed'`).all(user.id);
    const shaped = rows.map((r) => ({ ...shapeCreator(r, user.id), markedAt: r.marked_at }));
    // 「添加时间」：我加过就按我加入的时间，否则按这条被收录的时间
    const list = queryList(shaped, url.searchParams, (c) => c.markedAt || c.createdAt || 0);
    return json(res, 200, { list, total: list.length, sort: url.searchParams.get('sort') || 'time_desc' });
  }

  // 我的移除记录列表：从清单里移出的博主都会留一条记录
  if (parts[1] === 'removed' && method === 'GET') {
    if (!user) return json(res, 200, { list: [] });
    const rows = db.prepare('SELECT * FROM removed_records WHERE user_id = ?').all(user.id);
    const shaped = rows.map((r) => {
      let cats = [];
      try { cats = JSON.parse(r.categories || '[]'); } catch (e) { cats = []; }
      let markCount = 0;
      if (r.creator_id) {
        const c = db.prepare('SELECT * FROM creators WHERE id = ?').get(r.creator_id);
        if (c) {
          markCount = db.prepare('SELECT COUNT(*) AS n FROM marks WHERE creator_id = ?').get(c.id).n
            + (Number(c.mark_bonus) || 0);
        }
      }
      return {
        id: r.id,
        recordId: r.id,
        creatorId: r.creator_id || '',
        nickname: r.nickname || '未命名博主',
        secUid: r.sec_uid || '',
        externalKey: r.external_key || '',
        visitUrl: r.visit_url || '',
        categories: cats,
        reason: r.reason || '',
        markedAt: r.marked_at || 0,
        removedAt: r.removed_at,
        markCount,
        sourceListId: r.source_list_id || '',
        sourceListName: r.source_list_name || '我的本地记录/拉黑博主列表',
      };
    });
    const list = queryList(shaped, url.searchParams, (c) => c.removedAt || 0);
    return json(res, 200, { list, total: list.length });
  }

  // 从「移除记录」里把这条恢复到原来的地方：原来在哪份清单，就放回哪份清单
  if (parts[1] === 'restore' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    if (!body.recordId) return json(res, 400, { error: '缺少 recordId' });
    const rec = db.prepare('SELECT * FROM removed_records WHERE id = ? AND user_id = ?').get(body.recordId, user.id);
    if (!rec) return json(res, 404, { error: '移除记录不存在' });

    // 情形一：从别人分享的清单里删掉的，放回那份清单（清单被删过就一起还原）
    if (rec.source_list_id) {
      const list = db.prepare('SELECT * FROM shared_lists WHERE id = ? AND user_id = ?').get(rec.source_list_id, user.id);
      if (list) {
        let cats = [];
        try { cats = JSON.parse(rec.categories || '[]'); } catch (e) { cats = []; }
        db.prepare(`INSERT INTO shared_list_items (id, list_id, nickname, sec_uid, external_key, visit_url, categories, reason, marked_at, mark_count)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(uid('si'), list.id, rec.nickname || '未命名博主', rec.sec_uid || '', rec.external_key || '',
            rec.visit_url || '', JSON.stringify(cats), rec.reason || '', rec.marked_at || 0, 1);
        db.prepare('UPDATE shared_lists SET item_count = item_count + 1, deleted_at = 0 WHERE id = ?').run(list.id);
        db.prepare('DELETE FROM removed_records WHERE id = ?').run(rec.id);
        return json(res, 200, { target: 'shared', listId: list.id, listName: list.file_name, listWasDeleted: !!Number(list.deleted_at) });
      }
      // 原清单已经在历史里被清掉了：退回我的本地记录，别让这条凭空消失
      const creator = rec.creator_id ? db.prepare('SELECT * FROM creators WHERE id = ?').get(rec.creator_id) : null;
      let cid = creator && creator.id;
      if (!cid) {
        const id = uid('c');
        db.prepare(`INSERT INTO creators (id, external_key, sec_uid, raw_link, nickname, reason, status, created_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
          .run(id, rec.external_key || null, rec.sec_uid || null, rec.visit_url || null,
            rec.nickname || '未命名博主', rec.reason || '', user.id, Date.now());
        cid = id;
      }
      let cats = [];
      try { cats = JSON.parse(rec.categories || '[]'); } catch (e) { cats = []; }
      cats.filter((c) => CATEGORIES.includes(c))
        .forEach((c) => db.prepare('INSERT OR IGNORE INTO creator_categories (creator_id, category) VALUES (?, ?)').run(cid, c));
      db.prepare(`INSERT OR IGNORE INTO marks (id, creator_id, user_id, reason, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(uid('m'), cid, user.id, String(rec.reason || '').slice(0, REASON_MAX), Date.now());
      db.prepare('DELETE FROM removed_records WHERE id = ?').run(rec.id);
      return json(res, 200, {
        target: 'mine', listName: rec.source_list_name || '',
        note: `原清单「${rec.source_list_name || '未知'}」已经不在列表里了，这条给你放回「我的本地记录」了。`,
      });
    }

    // 情形二：从我的本地记录移出的（或原清单早已被清掉的），加回我的清单
    let creator = rec.creator_id ? db.prepare('SELECT * FROM creators WHERE id = ?').get(rec.creator_id) : null;
    if (!creator) {
      // 档案被彻底删过：按留档里的信息重建一条，别让这条卡在移除记录里出不来
      const id = uid('c');
      db.prepare(`INSERT INTO creators (id, external_key, sec_uid, raw_link, nickname, reason, status, created_by, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
        .run(id, rec.external_key || null, rec.sec_uid || null, rec.visit_url || null,
          rec.nickname || '未命名博主', rec.reason || '', user.id, Date.now());
      creator = db.prepare('SELECT * FROM creators WHERE id = ?').get(id);
    }
    db.prepare(`INSERT OR IGNORE INTO marks (id, creator_id, user_id, reason, created_at)
                VALUES (?, ?, ?, ?, ?)`)
      .run(uid('m'), creator.id, user.id, String(rec.reason || '').slice(0, REASON_MAX), Date.now());
    db.prepare('DELETE FROM removed_records WHERE id = ?').run(rec.id);
    const srcName = String(rec.source_list_name || '');
    const note = srcName && !srcName.startsWith('我的本地记录')
      ? `原清单「${srcName}」已经不在列表里了（或被清出了删除历史），这条给你放回「我的本地记录」了。`
      : '';
    return json(res, 200, {
      target: 'mine',
      listName: srcName,
      note,
      creator: shapeCreator(db.prepare('SELECT * FROM creators WHERE id = ?').get(creator.id), user.id),
    });
  }

  // 彻底删除：连博主档案一起删掉（分类、标记、申诉、所有移除留档），等于站点里再没有这个人
  if (parts[1] === 'removed' && parts[2] === 'delete' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    if (!body.recordId) return json(res, 400, { error: '缺少 recordId' });
    const rec = db.prepare('SELECT * FROM removed_records WHERE id = ? AND user_id = ?').get(body.recordId, user.id);
    if (!rec) return json(res, 404, { error: '移除记录不存在' });
    const cid = rec.creator_id || '';
    // 来自「别人分享的清单」的移除记录：只清这条留档，不碰我的本地档案
    if (rec.source_list_id) {
      db.prepare('DELETE FROM removed_records WHERE id = ?').run(rec.id);
      return json(res, 200, { ok: true, creatorId: '', nickname: rec.nickname || '', sharedOnly: true });
    }
    let done = { creator: 0, categories: 0, marks: 0, appeals: 0, records: 0 };
    db.exec('BEGIN');
    try {
      if (cid) {
        done.categories = db.prepare('DELETE FROM creator_categories WHERE creator_id = ?').run(cid).changes;
        done.marks = db.prepare('DELETE FROM marks WHERE creator_id = ?').run(cid).changes;
        done.appeals = db.prepare('DELETE FROM appeals WHERE creator_id = ?').run(cid).changes;
        done.records = db.prepare('DELETE FROM removed_records WHERE creator_id = ?').run(cid).changes;
        done.creator = db.prepare('DELETE FROM creators WHERE id = ?').run(cid).changes;
      }
      // 档案早就没了的孤儿记录，至少把这条留档清掉
      done.records += db.prepare('DELETE FROM removed_records WHERE id = ?').run(rec.id).changes;
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return json(res, 500, { error: '删除失败：' + e.message });
    }
    return json(res, 200, { ok: true, creatorId: cid, nickname: rec.nickname || '', ...done });
  }

  // 「所有列表」下拉用：三个来源的概览（我的记录 / 移除记录 / 导入的清单）
  // 本机防火墙自检：手机连不上，十次有八次是防火墙没放行。
// 只要 netsh 能读，就不需要管理员权限；读不到就返回「不确定」，不吓人。
let netCheckCache = { at: 0, data: null };

function runNetsh(args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const { execFile } = require('child_process');
    execFile('netsh', args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs }, (err, stdout) => {
      resolve({ ok: !err, out: String(stdout || '') });
    });
  });
}

async function firewallCheck() {
  const now = Date.now();
  if (netCheckCache.data && now - netCheckCache.at < 60000) return netCheckCache.data;

  const state = await runNetsh(['advfirewall', 'show', 'allprofiles', 'state']);
  // 英文输出 "State ON"，中文输出「状态  启用 / 开」
  const onCount = (state.out.match(/^(?:State|状态)\s+(?:ON|On|开|启用)\s*$/gim) || []).length;
  const firewallOn = onCount > 0;

  let ruleFound = false;
  let checked = state.ok;
  if (firewallOn) {
    const rules = await runNetsh(['advfirewall', 'firewall', 'show', 'rule', 'name=all', 'dir=in'], 15000);
    if (rules.ok) {
      const exe = path.basename(process.execPath).toLowerCase();
      ruleFound = rules.out.toLowerCase().includes(exe);
    } else {
      checked = false;   // 读不到规则列表，别乱报警
    }
  }

  let warn = '';
  if (firewallOn && checked && !ruleFound) {
    warn = '这台电脑的防火墙是开着的，而且没找到本程序的放行规则，手机大概率连不进来。'
      + '解决办法：关掉浏览器，重新双击「启动」，弹窗里勾上「专用网络」再点允许；'
      + '或者去「Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙」里给 '
      + path.basename(process.execPath) + ' 打勾（专用和公用都勾）。';
  } else if (firewallOn && !checked) {
    warn = '';
  }

  const data = { firewallOn, ruleFound, checked, warn, exe: process.execPath };
  netCheckCache = { at: now, data };
  return data;
}

// 本机局域网地址：给页面显示「手机同步地址」，省得让人去开命令行敲 ipconfig
  if (parts[1] === 'lan-addr' && method === 'GET') {
    const port = Number(process.env.PORT) || 3000;
    const addrs = [];
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const it of ifs[name] || []) {
        if (it.family !== 'IPv4' || it.internal) continue;
        const a = it.address;
        if (/^169\.254\./.test(a)) continue;                     // 自动私有地址，连不通
        addrs.push({ iface: name, address: a, url: 'http://' + a + ':' + port });
      }
    }
    const isPrivate = (a) => /^192\.168\./.test(a) || /^10\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
    // 能让手机连的（私网地址）排前面，虚拟网卡排后面
    addrs.sort((x, y) => (isPrivate(y.address) - isPrivate(x.address)) || /vEthernet|Virtual|VMware|Hyper-V/i.test(x.iface) - /vEthernet|Virtual|VMware|Hyper-V/i.test(y.iface));
    return json(res, 200, { port, addrs });
  }

  if (parts[1] === 'net-check' && method === 'GET') {
    const r = await firewallCheck();
    return json(res, 200, r);
  }

  if (parts[1] === 'lists' && method === 'GET') {
    if (!user) return json(res, 200, { mine: 0, removed: 0, shared: [], deleted: [] });
    const mine = db.prepare('SELECT COUNT(*) AS n FROM marks WHERE user_id = ?').get(user.id).n;
    const removed = db.prepare('SELECT COUNT(*) AS n FROM removed_records WHERE user_id = ?').get(user.id).n;
    const shape = (l) => ({
      id: l.id,
      fileName: l.file_name,
      ownerNickname: l.owner_nickname || '',
      ownerDouyinId: l.owner_douyin_id || '',
      exportedAt: l.exported_at || 0,
      importedAt: l.imported_at,
      count: l.item_count,
      derived: !!l.derived,
      parentId: l.parent_id || '',
      deletedAt: Number(l.deleted_at) || 0,
    });
    const shared = db.prepare('SELECT * FROM shared_lists WHERE user_id = ? AND COALESCE(deleted_at, 0) = 0 ORDER BY imported_at DESC').all(user.id)
      .map(shape);
    const deleted = db.prepare(`SELECT * FROM shared_lists WHERE user_id = ? AND COALESCE(deleted_at, 0) > 0
                                ORDER BY deleted_at DESC LIMIT 10`).all(user.id).map(shape);
    return json(res, 200, { mine, removed, shared, deleted });
  }

  // 编辑已有博主的避雷理由（上限 100 字，清空即删除理由）
  if (parts[1] === 'reason' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    const { creatorId } = body;
    const text = String(body.reason || '').replace(/\r\n/g, '\n').trim();
    if (!creatorId) return json(res, 400, { error: '缺少 creatorId' });
    if (text.length > REASON_MAX) return json(res, 400, { error: `避雷理由最多 ${REASON_MAX} 字` });
    const row = db.prepare('SELECT * FROM creators WHERE id = ?').get(creatorId);
    if (!row) return json(res, 404, { error: '博主不存在' });
    db.prepare('UPDATE creators SET reason = ? WHERE id = ?').run(text, creatorId);
    // 同步自己那条标记上的理由，两处口径一致
    db.prepare('UPDATE marks SET reason = ? WHERE creator_id = ? AND user_id = ?').run(text, creatorId, user.id);
    const fresh = db.prepare('SELECT * FROM creators WHERE id = ?').get(creatorId);
    return json(res, 200, { creator: shapeCreator(fresh, user.id) });
  }

  // 新增 / 收录博主（粘贴链接 + 昵称 + 分类 + 理由）
  if (parts[1] === 'creators' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    const { link, nickname, categories, reason } = body;
    if (!link && !nickname) return json(res, 400, { error: '链接或昵称至少填写一项' });
    if (String(reason || '').length > REASON_MAX) return json(res, 400, { error: `避雷理由最多 ${REASON_MAX} 字` });
    const parsed = parseCreatorLink(link);
    const cats = Array.isArray(categories) ? categories.filter((c) => CATEGORIES.includes(c)) : [];
    // 抖音分享口令一般带「看看【某某的作品】」，先用它当昵称，别再显示「未命名博主」
    const nickInShare = (String(link || '').match(/【([^】]{1,40})的作品】/) || [])[1] || '';
    const inputNick = String(nickname || '').trim() || nickInShare;

    // 仅有可识别链接/标识时才按标识去重；无链接（externalKey 为空）时各自新建，避免两条只填昵称的记录被合并覆盖。
    let row = parsed.externalKey
      ? db.prepare('SELECT * FROM creators WHERE external_key = ?').get(parsed.externalKey)
      : undefined;
    if (!row && parsed.secUid) {
      row = db.prepare('SELECT * FROM creators WHERE sec_uid = ?').get(parsed.secUid);
    }

    if (!row) {
      const id = uid('c');
      db.prepare(`INSERT INTO creators (id, external_key, sec_uid, raw_link, nickname, reason, status, created_by, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
        .run(id, parsed.externalKey || null, parsed.secUid || null, parsed.rawLink || null,
          String(inputNick || '未命名博主').slice(0, 40), String(reason || '').slice(0, REASON_MAX), user.id, Date.now());
      row = db.prepare('SELECT * FROM creators WHERE id = ?').get(id);
    } else {
      if (nickname) db.prepare('UPDATE creators SET nickname = ? WHERE id = ?').run(String(nickname).slice(0, 40), row.id);
      if (reason) db.prepare('UPDATE creators SET reason = ? WHERE id = ?').run(String(reason).slice(0, REASON_MAX), row.id);
      row = db.prepare('SELECT * FROM creators WHERE id = ?').get(row.id);
    }

    // 合并分类（去重）
    const existingCats = categoriesOf(row.id);
    cats.forEach((c) => {
      if (!existingCats.includes(c)) {
        db.prepare('INSERT OR IGNORE INTO creator_categories (creator_id, category) VALUES (?, ?)').run(row.id, c);
      }
    });

    // 同时记录一次当前用户的标记（数据库 UNIQUE 去重）
    db.prepare(`INSERT OR IGNORE INTO marks (id, creator_id, user_id, reason, created_at)
                VALUES (?, ?, ?, ?, ?)`)
      .run(uid('m'), row.id, user.id, String(reason || '').slice(0, REASON_MAX), Date.now());
    clearRemovedRecord(user.id, row.id);

    // 视频链接 → 解析作者主页；主页链接缺昵称 → 解析昵称
    const needName = !row.nickname || !row.nickname.trim() || row.nickname === '未命名博主';
    if (looksResolvable(link) && (!row.sec_uid || needName)) {
      const target = row.sec_uid ? ('https://www.douyin.com/user/' + row.sec_uid) : (parsed.rawLink || link);
      db.prepare("UPDATE creators SET resolve_state = 'pending' WHERE id = ?").run(row.id);
      const r = await resolveAuthor(link, target);
      const effId = applyResolved(row.id, r, row.nickname);
      row = db.prepare('SELECT * FROM creators WHERE id = ?').get(effId)
        || db.prepare('SELECT * FROM creators WHERE id = ?').get(row.id);
    }

    return json(res, 200, { creator: shapeCreator(row, user.id) });
  }

  // 重新解析某条记录的作者（解析失败、或老数据没解析过时用）
  if (parts[1] === 'resolve' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    const row = db.prepare('SELECT * FROM creators WHERE id = ?').get(body.creatorId);
    if (!row) return json(res, 404, { error: '博主不存在' });
    // 已经知道 sec_uid 就直接用主页地址（纯 HTTP 解析，几百毫秒出结果），
    // 别再拿视频短链去开浏览器。
    const target = row.sec_uid
      ? 'https://www.douyin.com/user/' + row.sec_uid
      : (row.raw_link || (row.external_key ? 'https://v.douyin.com/' + row.external_key + '/' : ''));
    if (!looksResolvable(target)) return json(res, 400, { error: '这条记录没有可解析的抖音链接' });
    db.prepare("UPDATE creators SET resolve_state = 'pending' WHERE id = ?").run(row.id);
    const r = await resolveAuthor(target, target);
    const effId = applyResolved(row.id, r, row.nickname);
    const fresh = db.prepare('SELECT * FROM creators WHERE id = ?').get(effId)
      || db.prepare('SELECT * FROM creators WHERE id = ?').get(row.id);
    return json(res, 200, { creator: shapeCreator(fresh, user.id) });
  }

  // 批量解析：把清单里还没解析出来的博主一次跑完（页面打开会自动调一次）
  if (parts[1] === 'resolve-pending' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    if (resolveJob && resolveJob.running) return json(res, 200, Object.assign({ pending: 0 }, resolveJobView()));
    const rows = pendingResolveRows(user.id);
    if (!rows.length) {
      resolveJob = null;
      return json(res, 200, { running: false, total: 0, done: 0, ok: 0, failed: 0, current: '', pending: 0 });
    }
    runResolveBatch(user.id).catch((e) => {
      console.error('[批量解析] 崩了：', e);
      if (resolveJob) { resolveJob.running = false; resolveJob.finishedAt = Date.now(); }
    });
    return json(res, 200, Object.assign({ pending: 0 }, resolveJobView()));
  }

  // 批量解析进度（前端每 2 秒问一次）
  if (parts[1] === 'resolve-status' && method === 'GET') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const view = resolveJobView();
    const idle = !view || !view.running;
    const pending = idle ? pendingResolveRows(user.id).length : 0;
    return json(res, 200, Object.assign({ pending }, view || {
      running: false, total: 0, done: 0, ok: 0, failed: 0, current: '', lastError: '',
    }));
  }

  // 中途叫停
  if (parts[1] === 'resolve-stop' && method === 'POST') {
    if (resolveJob) resolveJob.cancel = true;
    return json(res, 200, { ok: true });
  }

  // ===== 一键拉黑：把清单交给本机的「抖音拉黑管家」，Edge 在后台逐条点 =====
  // 管家只碰自己的 blacklist.json 和 _web_profile，站点这边只读结果
  if (parts[1] === 'blocker' && parts[2] === 'start' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : null;
    let rows = db.prepare(`SELECT c.id, c.sec_uid, c.nickname, c.raw_link FROM creators c
                           JOIN marks m ON m.creator_id = c.id
                           WHERE m.user_id = ? AND c.status != 'removed'
                             AND COALESCE(c.block_state, '') != 'blocked'`).all(user.id);
    if (ids && ids.length) rows = rows.filter((r) => ids.includes(r.id));
    if (!rows.length) return json(res, 200, { ok: false, error: '我的清单里没有可执行的记录' });
    const payload = rows.map((r) => ({
      sec_uid: r.sec_uid || '',
      name: r.nickname || '',
      source: r.raw_link || '',
    }));
    const pushed = blocker.pushCreators(payload);
    const started = blocker.start({ headless: body.headless });
    if (!started.ok) return json(res, 200, { ok: false, error: started.error, pushed });
    return json(res, 200, Object.assign({ ok: true, pushed }, blocker.status(0)));
  }

  // 进度轮询：前端每 1.5 秒问一次，第一次拿到结果时顺手反写本站记录
  if (parts[1] === 'blocker' && parts[2] === 'status' && method === 'GET') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const since = Number(url.searchParams.get('since') || 0);
    const s = blocker.status(since);
    if (s.needFlush && s.results) {
      const rows = db.prepare(`SELECT c.id, c.sec_uid FROM creators c
                               JOIN marks m ON m.creator_id = c.id
                               WHERE m.user_id = ?`).all(user.id);
      const stmt = db.prepare('UPDATE creators SET block_state = ?, block_at = ?, block_note = ? WHERE id = ?');
      for (const r of rows) {
        const hit = s.results[String(r.sec_uid || '')];
        if (!hit || !hit.status) continue;
        const at = Date.now();
        if (hit.status === 'blocked') stmt.run('blocked', at, hit.result || '已拉黑', r.id);
        else if (hit.status === 'muted') stmt.run('muted', at, hit.result || '已屏蔽', r.id);
        else if (hit.status === 'failed') stmt.run('failed', at, hit.result || '没点上', r.id);
      }
      blocker.markFlushed();
    }
    return json(res, 200, s);
  }

  if (parts[1] === 'blocker' && parts[2] === 'stop' && method === 'POST') {
    return json(res, 200, blocker.stop());
  }

  // 管家在哪、默认开不开窗口：前端据此决定按钮显不显示
  if (parts[1] === 'blocker' && parts[2] === 'config' && method === 'GET') {
    const c = blocker.loadCfg();
    const p = blocker.paths(c);
    return json(res, 200, {
      dir: p.dir,
      exe: p.exe,
      headless: !!c.headless,
      ready: fs.existsSync(p.exe),
    });
  }

  // 标记 / 取消标记（加入或移出个人避雷清单）
  if (parts[1] === 'mark' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    const { creatorId, reason, action } = body;
    const row = db.prepare('SELECT * FROM creators WHERE id = ?').get(creatorId);
    if (!row) return json(res, 404, { error: '博主不存在' });

    if (action === 'unmark') {
      // 移出我的清单：先把这条留档进「我的移除记录列表」，再从我的清单里删掉
      const mark = db.prepare('SELECT created_at FROM marks WHERE creator_id = ? AND user_id = ?').get(creatorId, user.id);
      const existed = db.prepare('SELECT id FROM removed_records WHERE user_id = ? AND creator_id = ?').get(user.id, creatorId);
      if (!existed) {
        db.prepare(`INSERT INTO removed_records (id, user_id, creator_id, nickname, sec_uid, external_key, visit_url, categories, reason, marked_at, removed_at, source_list_id, source_list_name)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)`)
          .run(uid('rr'), user.id, creatorId, row.nickname, row.sec_uid || '', row.external_key || '',
            visitUrlOf(row), JSON.stringify(categoriesOf(creatorId)), row.reason || '',
            (mark && mark.created_at) || 0, Date.now(), '我的本地记录/拉黑博主列表');
      }
      db.prepare('DELETE FROM marks WHERE creator_id = ? AND user_id = ?').run(creatorId, user.id);
    } else {
      db.prepare(`INSERT OR IGNORE INTO marks (id, creator_id, user_id, reason, created_at)
                  VALUES (?, ?, ?, ?, ?)`)
        .run(uid('m'), creatorId, user.id, String(reason || '').slice(0, REASON_MAX), Date.now());
      clearRemovedRecord(user.id, creatorId);
    }
    const markCount = db.prepare('SELECT COUNT(*) AS n FROM marks WHERE creator_id = ?').get(creatorId).n
      + (Number(row.mark_bonus) || 0);
    return json(res, 200, { markCount, myMark: action !== 'unmark' });
  }

  // 给已有博主补分类 / 取消分类（列表里点标签即调用）
  if (parts[1] === 'categorize' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    const { creatorId, category, action } = body;
    if (!CATEGORIES.includes(category)) return json(res, 400, { error: '分类不存在' });
    const row = db.prepare('SELECT * FROM creators WHERE id = ?').get(creatorId);
    if (!row) return json(res, 404, { error: '博主不存在' });

    if (action === 'remove') {
      db.prepare('DELETE FROM creator_categories WHERE creator_id = ? AND category = ?').run(creatorId, category);
    } else {
      db.prepare('INSERT OR IGNORE INTO creator_categories (creator_id, category) VALUES (?, ?)').run(creatorId, category);
    }
    const fresh = db.prepare('SELECT * FROM creators WHERE id = ?').get(creatorId);
    return json(res, 200, { creator: shapeCreator(fresh, user.id) });
  }

  // 读 / 写我的抖音身份
  if (parts[1] === 'me' && method === 'GET') {
    return json(res, 200, { me: shapeMe(user) });
  }
  if (parts[1] === 'me' && parts[2] === 'profile' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    const nick = String(body.douyinNickname || '').trim().slice(0, 30);
    const douyinId = String(body.douyinId || '').trim().slice(0, 40);
    let home = String(body.douyinHome || '').trim().slice(0, 500);
    if (home && !/^https?:\/\//i.test(home)) home = 'https://' + home;
    if (home && !/douyin\.com\/user\//i.test(home)) {
      return json(res, 400, { error: '主页链接要形如 https://www.douyin.com/user/MS4w...' });
    }
    db.prepare('UPDATE users SET douyin_nickname = ?, douyin_id = ?, douyin_home = ? WHERE id = ?')
      .run(nick, douyinId, home, user.id);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    return json(res, 200, { me: shapeMe(fresh) });
  }

  // 导出清单（JSON）：不传 listId 导出我的本地记录；传 listId 导出某份他人分享的清单（含本地改动副本）
  if (parts[1] === 'export' && method === 'GET') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const listId = url.searchParams.get('listId') || '';
    if (listId) {
      const list = db.prepare('SELECT * FROM shared_lists WHERE id = ? AND user_id = ?').get(listId, user.id);
      if (!list) return json(res, 404, { error: '清单不存在' });
      if (Number(list.deleted_at) > 0) return json(res, 400, { error: '这份清单在删除历史里，先还原再导出' });
      const items = db.prepare('SELECT * FROM shared_list_items WHERE list_id = ?').all(listId);
      const creators = items.map((it) => {
        let cats = [];
        try { cats = JSON.parse(it.categories || '[]'); } catch (e) { cats = []; }
        return {
          nickname: it.nickname,
          secUid: it.sec_uid || '',
          externalKey: it.external_key || '',
          visitUrl: it.visit_url || '',
          categories: cats,
          reason: it.reason || '',
          markCount: Number(it.mark_count) || 1,
          markedAt: it.marked_at || 0,
        };
      });
      return json(res, 200, {
        app: 'douyin-blocklist',
        version: 2,
        exportedAt: Date.now(),
        listName: list.file_name,
        owner: {
          nickname: list.owner_nickname || '',
          douyinId: list.owner_douyin_id || '',
          home: list.owner_home || '',
        },
        count: creators.length,
        creators,
      });
    }
    const rows = db.prepare(`SELECT c.*, m.created_at AS marked_at FROM creators c
                             JOIN marks m ON m.creator_id = c.id
                             WHERE m.user_id = ? AND c.status != 'removed'
                             ORDER BY marked_at DESC`).all(user.id);
    const creators = rows.map((r) => ({
      nickname: r.nickname,
      secUid: r.sec_uid || '',
      externalKey: r.external_key || '',
      visitUrl: visitUrlOf(r),
      categories: categoriesOf(r.id),
      reason: r.reason || '',
      markCount: db.prepare('SELECT COUNT(*) AS n FROM marks WHERE creator_id = ?').get(r.id).n
        + (Number(r.mark_bonus) || 0),
      markedAt: r.marked_at,
    }));
    return json(res, 200, {
      app: 'douyin-blocklist',
      version: 2,
      exportedAt: Date.now(),
      owner: {
        nickname: user.douyin_nickname || '',
        douyinId: user.douyin_id || '',
        home: user.douyin_home || '',
      },
      count: creators.length,
      creators,
    });
  }

  // 导入别人分享的清单文件：只存成一份「他人分享的列表」，不并进我的本地记录
  if (parts[1] === 'import' && method === 'POST') {
    if (!user) return json(res, 401, { error: '请先获取访客身份' });
    const body = await readBody(req);
    const fileName = String(body.fileName || '分享的清单.json').trim().slice(0, 120) || '分享的清单.json';
    const src = body.data && typeof body.data === 'object' ? body.data : body;
    const creatorsIn = Array.isArray(src) ? src : (Array.isArray(src.creators) ? src.creators : null);
    if (!creatorsIn) return json(res, 400, { error: '文件里没有 creators 列表，可能不是本站导出的清单' });
    if (creatorsIn.length > 1000) return json(res, 400, { error: '单个清单最多 1000 条' });

    const owner = (src && src.owner) || {};
    const listId = uid('s');
    const now = Date.now();

    // 导入前先给「已有记录」建索引：我的本地记录 + 已经导入过的所有清单。
    // 判重口径：sec_uid 优先，其次去掉参数的主页地址；只存了短链标识的老记录也要认出来，
    // 所以同一条会同时按「链接键」和「短链标识 k:xxx」两种键进索引，和「添加到我的记录」的判定保持一致。
    const identityKeys = (secUid, visit, extKey) => {
      const keys = [];
      const k = linkKey({ secUid, visitUrl: visit, externalKey: extKey });
      if (k) keys.push(k);
      const sec = String(secUid || '').trim();
      if (sec && !keys.includes('u:' + sec)) keys.push('u:' + sec);
      const ext = String(extKey || '').trim();
      if (ext && !keys.includes('k:' + ext)) keys.push('k:' + ext);
      return keys;
    };
    const localRows = db.prepare("SELECT id, sec_uid, raw_link, external_key FROM creators WHERE status != 'removed'").all();
    const localMap = new Map();
    localRows.forEach((r) => {
      identityKeys(r.sec_uid, visitUrlOf(r), r.external_key).forEach((k) => localMap.set(k, r));
    });
    const sharedRows = db.prepare(`SELECT i.sec_uid, i.visit_url, i.external_key, i.mark_count
                                   FROM shared_list_items i JOIN shared_lists l ON l.id = i.list_id
                                   WHERE l.user_id = ? AND COALESCE(l.deleted_at, 0) = 0`).all(user.id);
    const sharedMap = new Map();
    sharedRows.forEach((r) => {
      identityKeys(r.sec_uid, r.visit_url, r.external_key).forEach((k) => {
        sharedMap.set(k, Math.max(Number(r.mark_count) || 0, sharedMap.get(k) || 0));
      });
    });

    db.prepare(`INSERT INTO shared_lists (id, user_id, file_name, owner_nickname, owner_douyin_id, owner_home, exported_at, imported_at, item_count, derived, parent_id, origin_name)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?)`)
      .run(listId, user.id, fileName,
        String(owner.nickname || '').slice(0, 30),
        String(owner.douyinId || '').slice(0, 40),
        cleanUrl(owner.home),
        Number(src && src.exportedAt) || 0,
        now,
        creatorsIn.length,
        fileName);

    const ins = db.prepare(`INSERT INTO shared_list_items (id, list_id, nickname, sec_uid, external_key, visit_url, categories, reason, marked_at, mark_count)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let duplicates = 0;
    creatorsIn.forEach((it) => {
      const cats = Array.isArray(it && it.categories) ? it.categories.filter((c) => CATEGORIES.includes(c)) : [];
      const secUid = String((it && it.secUid) || '').slice(0, 200);
      const extKey = String((it && it.externalKey) || '').slice(0, 120);
      const visit = cleanUrl(it && it.visitUrl);
      let count = Math.max(1, Number(it && it.markCount) || 0);
      let dup = false;

      const keys = identityKeys(secUid, visit, extKey);
      if (keys.length) {
        const local = keys.map((k) => localMap.get(k)).find(Boolean);
        if (local) {
          // 同一个博主已经在我自己的记录里：那条的标记次数 +1
          db.prepare('UPDATE creators SET mark_bonus = COALESCE(mark_bonus, 0) + 1 WHERE id = ?').run(local.id);
          const fresh = db.prepare('SELECT mark_bonus FROM creators WHERE id = ?').get(local.id) || {};
          const localCount = db.prepare('SELECT COUNT(*) AS n FROM marks WHERE creator_id = ?').get(local.id).n
            + (Number(fresh.mark_bonus) || 0);
          count = Math.max(count, localCount);
          localMap.set(keys[0], local);
          dup = true;
        }
        const prev = keys.reduce((m, k) => Math.max(m, sharedMap.get(k) || 0), 0);
        if (prev) {
          // 别的清单里已经有这位：这条的标记次数在它基础上 +1
          count = Math.max(count, prev + 1);
          dup = true;
        }
      }
      if (dup) duplicates++;

      ins.run(uid('si'), listId,
        String((it && it.nickname) || '未命名博主').slice(0, 40),
        secUid, extKey, visit,
        JSON.stringify(cats),
        String((it && it.reason) || '').slice(0, REASON_MAX),
        Number(it && it.markedAt) || 0,
        count);
    });
    return json(res, 200, { listId, count: creatorsIn.length, fileName, duplicates });
  }

  // 他人分享的列表：列表页 / 详情（可筛选）/ 批量加入我的记录 / 批量删除后另存 / 删除整份
  if (parts[1] === 'shared-lists') {
    if (!user) return json(res, 200, { lists: [] });
    const listId = parts[2] || '';

    // 选中若干条，一键加入我的本地记录
    if (method === 'POST' && listId && parts[3] === 'to-mine') {
      const list = db.prepare('SELECT * FROM shared_lists WHERE id = ? AND user_id = ?').get(listId, user.id);
      if (!list) return json(res, 404, { error: '清单不存在' });
      const body = await readBody(req);
      const ids = Array.isArray(body.itemIds) ? body.itemIds.map(String) : [];
      if (!ids.length) return json(res, 400, { error: '先选择要加入的博主' });
      const all = db.prepare('SELECT * FROM shared_list_items WHERE list_id = ?').all(listId);
      const picked = all.filter((it) => ids.includes(it.id));
      let added = 0;
      picked.forEach((it) => {
        let cats = [];
        try { cats = JSON.parse(it.categories || '[]'); } catch (e) { cats = []; }
        const secUid = it.sec_uid || '';
        const visit = it.visit_url || '';
        let row = secUid ? db.prepare('SELECT * FROM creators WHERE sec_uid = ?').get(secUid) : null;
        if (!row && visit) row = db.prepare('SELECT * FROM creators WHERE raw_link = ?').get(visit);
        if (!row && it.external_key) row = db.prepare('SELECT * FROM creators WHERE external_key = ?').get(it.external_key);
        if (!row) {
          const id = uid('c');
          db.prepare(`INSERT INTO creators (id, external_key, sec_uid, raw_link, nickname, reason, status, created_by, created_at)
                      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
            .run(id, it.external_key || null, secUid || null, visit || null,
              String(it.nickname || '未命名博主').slice(0, 40), String(it.reason || '').slice(0, REASON_MAX), user.id, Date.now());
          row = db.prepare('SELECT * FROM creators WHERE id = ?').get(id);
        } else if (!row.reason && it.reason) {
          db.prepare('UPDATE creators SET reason = ? WHERE id = ?').run(String(it.reason).slice(0, REASON_MAX), row.id);
        }
        // 分类合并（去重后追加）
        const existing = categoriesOf(row.id);
        cats.filter((c) => CATEGORIES.includes(c) && !existing.includes(c))
          .forEach((c) => db.prepare('INSERT OR IGNORE INTO creator_categories (creator_id, category) VALUES (?, ?)').run(row.id, c));
        // 加进我的清单（已有标记就跳过，不重复计数）
        const r = db.prepare(`INSERT OR IGNORE INTO marks (id, creator_id, user_id, reason, created_at)
                              VALUES (?, ?, ?, ?, ?)`)
          .run(uid('m'), row.id, user.id, String(it.reason || '').slice(0, REASON_MAX), Date.now());
        if (r.changes) added++;
        clearRemovedRecord(user.id, row.id);
      });
      return json(res, 200, { added, total: picked.length });
    }

    // 从这份清单里删掉选中条目：原分享文件不动，另存成「原文件名（本地改动）」，
    // 删掉的每条都进「我的移除记录」，并记下它原来属于哪份清单（供「恢复到原列表」用）
    if (method === 'POST' && listId && parts[3] === 'remove-items') {
      const list = db.prepare('SELECT * FROM shared_lists WHERE id = ? AND user_id = ?').get(listId, user.id);
      if (!list) return json(res, 404, { error: '清单不存在' });
      const body = await readBody(req);
      const ids = Array.isArray(body.itemIds) ? body.itemIds.map(String) : [];
      if (!ids.length) return json(res, 400, { error: '先选择要删除的博主' });
      const all = db.prepare('SELECT * FROM shared_list_items WHERE list_id = ?').all(listId);
      const dropped = all.filter((it) => ids.includes(it.id));
      const keep = all.filter((it) => !ids.includes(it.id));
      if (keep.length === all.length) return json(res, 400, { error: '选中的条目不在本列表里' });

      let targetId = listId;
      let targetName = list.file_name;
      if (!list.derived) {
        // 第一次改动：复制一份出来，原分享文件保持原样
        const base = String(list.origin_name || list.file_name || '分享的清单').replace(/\.json$/i, '');
        targetName = base + '（本地改动）';
        targetId = uid('s');
        db.prepare(`INSERT INTO shared_lists (id, user_id, file_name, owner_nickname, owner_douyin_id, owner_home, exported_at, imported_at, item_count, derived, parent_id, origin_name)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
          .run(targetId, user.id, targetName, list.owner_nickname || '', list.owner_douyin_id || '', list.owner_home || '',
            list.exported_at || 0, Date.now(), keep.length, list.id, base);
        const ins = db.prepare(`INSERT INTO shared_list_items (id, list_id, nickname, sec_uid, external_key, visit_url, categories, reason, marked_at, mark_count)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        keep.forEach((it) => {
          ins.run(uid('si'), targetId, it.nickname, it.sec_uid || '', it.external_key || '', it.visit_url || '',
            it.categories || '[]', it.reason || '', it.marked_at || 0, Number(it.mark_count) || 0);
        });
      } else {
        ids.forEach((id) => db.prepare('DELETE FROM shared_list_items WHERE id = ? AND list_id = ?').run(id, listId));
        db.prepare('UPDATE shared_lists SET item_count = ? WHERE id = ?').run(keep.length, listId);
      }

      // 留档：同一个人已经有一条待恢复的移除记录，就更新来源，别叠出两条
      dropped.forEach((it) => {
        const existing = it.sec_uid
          ? db.prepare('SELECT id FROM removed_records WHERE user_id = ? AND sec_uid = ?').get(user.id, it.sec_uid)
          : (it.external_key ? db.prepare('SELECT id FROM removed_records WHERE user_id = ? AND external_key = ?').get(user.id, it.external_key) : null);
        if (existing) {
          db.prepare('UPDATE removed_records SET source_list_id = ?, source_list_name = ?, removed_at = ? WHERE id = ?')
            .run(targetId, targetName, Date.now(), existing.id);
          return;
        }
        // 如果这个人本来就在我的本地记录里，标记次数才拿得到；没有就留 1
        let localCreator = null;
        if (it.sec_uid) localCreator = db.prepare('SELECT id FROM creators WHERE sec_uid = ?').get(it.sec_uid);
        db.prepare(`INSERT INTO removed_records (id, user_id, creator_id, nickname, sec_uid, external_key, visit_url, categories, reason, marked_at, removed_at, source_list_id, source_list_name)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(uid('rr'), user.id, localCreator ? localCreator.id : '', it.nickname || '未命名博主',
            it.sec_uid || '', it.external_key || '', it.visit_url || '', it.categories || '[]',
            it.reason || '', it.marked_at || 0, Date.now(), targetId, targetName);
      });
      return json(res, 200, { listId: targetId, name: targetName, created: targetId !== listId, removed: dropped.length });
    }

    if (method === 'GET' && !listId) {
      const lists = db.prepare('SELECT * FROM shared_lists WHERE user_id = ? AND COALESCE(deleted_at, 0) = 0 ORDER BY imported_at DESC').all(user.id);
      return json(res, 200, {
        lists: lists.map((l) => ({
          id: l.id,
          fileName: l.file_name,
          ownerNickname: l.owner_nickname || '',
          ownerDouyinId: l.owner_douyin_id || '',
          ownerHome: l.owner_home || '',
          exportedAt: l.exported_at || 0,
          importedAt: l.imported_at,
          count: l.item_count,
          derived: !!l.derived,
          parentId: l.parent_id || '',
        })),
      });
    }
    if (method === 'GET' && listId) {
      const list = db.prepare('SELECT * FROM shared_lists WHERE id = ? AND user_id = ?').get(listId, user.id);
      if (!list) return json(res, 404, { error: '清单不存在' });
      if (Number(list.deleted_at) > 0) return json(res, 404, { error: '这份清单在删除历史里，先还原再打开' });
      const items = db.prepare('SELECT * FROM shared_list_items WHERE list_id = ?').all(list.id).map((it) => {
        let cats = [];
        try { cats = JSON.parse(it.categories || '[]'); } catch (e) { cats = []; }
        return {
          id: it.id,
          nickname: it.nickname,
          secUid: it.sec_uid || '',
          externalKey: it.external_key || '',
          visitUrl: it.visit_url || '',
          categories: cats,
          reason: it.reason || '',
          markedAt: it.marked_at || 0,
          markCount: Number(it.mark_count) || 0,
        };
      });
      // 切换到这份清单时，筛选 / 搜索 / 排序照样生效，而且只作用于这一份
      const filtered = queryList(items, url.searchParams, (c) => c.markedAt || list.imported_at);
      return json(res, 200, {
        list: {
          id: list.id,
          fileName: list.file_name,
          ownerNickname: list.owner_nickname || '',
          ownerDouyinId: list.owner_douyin_id || '',
          ownerHome: list.owner_home || '',
          exportedAt: list.exported_at || 0,
          importedAt: list.imported_at,
          count: list.item_count,
          derived: !!list.derived,
          parentId: list.parent_id || '',
        },
        total: filtered.length,
        items: filtered,
      });
    }
    if ((method === 'DELETE' || method === 'POST') && listId) {
      // 还原一份删掉的清单
      if (parts[3] === 'restore') {
        const row = db.prepare('SELECT * FROM shared_lists WHERE id = ? AND user_id = ?').get(listId, user.id);
        if (!row) return json(res, 404, { error: '这份清单已经不在删除历史里了' });
        db.prepare('UPDATE shared_lists SET deleted_at = 0, imported_at = ? WHERE id = ?').run(Date.now(), listId);
        return json(res, 200, { restored: true, listId, name: row.file_name });
      }
      if (method === 'POST' && parts[3] !== 'delete') return json(res, 404, { error: '接口不存在' });
      // 先确认是自己的清单再删，别误删别人的
      const own = db.prepare('SELECT * FROM shared_lists WHERE id = ? AND user_id = ?').get(listId, user.id);
      if (!own) return json(res, 404, { error: '清单不存在' });
      // 软删除：条目原样留着，进「删除历史记录」，最多留 10 份，随时能还原
      db.prepare('UPDATE shared_lists SET deleted_at = ? WHERE id = ?').run(Date.now(), listId);
      pruneDeletedLists(user.id);
      return json(res, 200, { deleted: true, listId, name: own.file_name });
    }
  }

  // 我的避雷清单
  if (parts[1] === 'my-list' && method === 'GET') {
    if (!user) return json(res, 200, { list: [] });
    const rows = db.prepare(`SELECT c.*, m.created_at AS marked_at FROM creators c
                             JOIN marks m ON m.creator_id = c.id
                             WHERE m.user_id = ? ORDER BY marked_at DESC`).all(user.id);
    const list = rows.map((r) => {
      const shaped = shapeCreator(r, user.id);
      return { ...shaped, markedAt: r.marked_at };
    });
    return json(res, 200, { list });
  }

  // 局域网双向同步：手机单机版把自己的清单推过来，这里补齐本方缺的，
  // 再把本方（合并后）的清单回给它，由手机端自己补另一边缺的。
  // 口径：按主页链接认人；本方已有的一律跳过；新加进来的加入时间用对方的。
  if (parts[1] === 'sync' && method === 'POST') {
    const body = await readBody(req);
    const guest = ensureGuestUser();
    const inMine = Array.isArray(body.creators) ? body.creators : [];
    const inRemoved = Array.isArray(body.removed) ? body.removed : [];
    if (inMine.length + inRemoved > 5000) return json(res, 400, { error: '一次同步的数据太多' });

    const identity = (o) => linkKey(o) || ('n:' + String((o && o.nickname) || '').trim());
    const known = new Set();
    db.prepare("SELECT * FROM creators WHERE status != 'removed'").all().forEach((r) => {
      known.add(identity({ secUid: r.sec_uid, visitUrl: visitUrlOf(r), externalKey: r.external_key }));
    });
    db.prepare('SELECT * FROM removed_records WHERE user_id = ?').all(guest.id).forEach((r) => {
      known.add(identity({ secUid: r.sec_uid, visitUrl: r.visit_url, externalKey: r.external_key }));
    });

    const findCreatorRow = (secUid, visit, ext) => {
      if (secUid) {
        const r = db.prepare('SELECT * FROM creators WHERE sec_uid = ?').get(secUid);
        if (r) return r;
      }
      if (visit) {
        const r = db.prepare('SELECT * FROM creators WHERE raw_link = ?').get(visit);
        if (r) return r;
      }
      if (ext) {
        const r = db.prepare('SELECT * FROM creators WHERE external_key = ?').get(ext);
        if (r) return r;
      }
      return null;
    };

    let addedMine = 0, addedRemoved = 0, skipped = 0;

    inMine.forEach((it) => {
      const secUid = String((it && it.secUid) || '').slice(0, 200);
      const ext = String((it && it.externalKey) || '').slice(0, 120);
      const visit = cleanUrl(it && it.visitUrl);
      const key = identity({ secUid, visitUrl: visit, externalKey: ext, nickname: it && it.nickname });
      if (known.has(key)) { skipped++; return; }
      const markedAt = Number(it && it.markedAt) || Date.now();
      const markCount = Math.max(1, Number(it && it.markCount) || 1);
      const nick = String((it && it.nickname) || '未命名博主').slice(0, 40);
      const reason = String((it && it.reason) || '').slice(0, REASON_MAX);

      let row = findCreatorRow(secUid, visit, ext);
      if (!row) {
        const id = uid('c');
        db.prepare(`INSERT INTO creators (id, external_key, sec_uid, raw_link, nickname, reason, status, created_by, created_at, mark_bonus, resolve_state)
                    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 'ok')`)
          .run(id, ext || null, secUid || null, visit || null, nick, reason, guest.id, markedAt, Math.max(0, markCount - 1));
        row = db.prepare('SELECT * FROM creators WHERE id = ?').get(id);
      }
      const cats = Array.isArray(it && it.categories) ? it.categories.filter((c) => CATEGORIES.includes(c)) : [];
      cats.forEach((c) => db.prepare('INSERT OR IGNORE INTO creator_categories (creator_id, category) VALUES (?, ?)').run(row.id, c));
      db.prepare(`INSERT OR IGNORE INTO marks (id, creator_id, user_id, reason, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(uid('m'), row.id, guest.id, reason, markedAt);
      known.add(key);
      addedMine++;
    });

    inRemoved.forEach((it) => {
      const secUid = String((it && it.secUid) || '').slice(0, 200);
      const ext = String((it && it.externalKey) || '').slice(0, 120);
      const visit = cleanUrl(it && it.visitUrl);
      const key = identity({ secUid, visitUrl: visit, externalKey: ext, nickname: it && it.nickname });
      if (known.has(key)) { skipped++; return; }
      const nick = String((it && it.nickname) || '未命名博主').slice(0, 40);
      const reason = String((it && it.reason) || '').slice(0, REASON_MAX);

      let row = findCreatorRow(secUid, visit, ext);
      if (!row) {
        const id = uid('c');
        db.prepare(`INSERT INTO creators (id, external_key, sec_uid, raw_link, nickname, reason, status, created_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
          .run(id, ext || null, secUid || null, visit || null, nick, reason, guest.id, Date.now());
        row = db.prepare('SELECT * FROM creators WHERE id = ?').get(id);
      }
      const cats = Array.isArray(it && it.categories) ? it.categories.filter((c) => CATEGORIES.includes(c)) : [];
      db.prepare(`INSERT INTO removed_records (id, user_id, creator_id, nickname, sec_uid, external_key, visit_url, categories, reason, marked_at, removed_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(uid('rr'), guest.id, row.id, nick, secUid, ext, visit,
          JSON.stringify(cats), reason, Number(it && it.markedAt) || 0, Number(it && it.removedAt) || Date.now());
      known.add(key);
      addedRemoved++;
    });

    const mineRows = db.prepare(`SELECT c.*, m.created_at AS marked_at FROM creators c
                                 JOIN marks m ON m.creator_id = c.id
                                 WHERE m.user_id = ? AND c.status != 'removed'`).all(guest.id);
    const creators = mineRows.map((r) => ({
      nickname: r.nickname,
      secUid: r.sec_uid || '',
      externalKey: r.external_key || '',
      visitUrl: visitUrlOf(r),
      categories: categoriesOf(r.id),
      reason: r.reason || '',
      markedAt: r.marked_at,
      markCount: db.prepare('SELECT COUNT(*) AS n FROM marks WHERE creator_id = ?').get(r.id).n + (Number(r.mark_bonus) || 0),
    }));
    const removed = db.prepare('SELECT * FROM removed_records WHERE user_id = ?').all(guest.id).map((r) => {
      let cats = [];
      try { cats = JSON.parse(r.categories || '[]'); } catch (e) { cats = []; }
      return {
        nickname: r.nickname || '未命名博主',
        secUid: r.sec_uid || '',
        externalKey: r.external_key || '',
        visitUrl: r.visit_url || '',
        categories: cats,
        reason: r.reason || '',
        markedAt: r.marked_at || 0,
        removedAt: r.removed_at || 0,
      };
    });
    return json(res, 200, { ok: true, addedMine, addedRemoved, skipped, creators, removed });
  }

  return json(res, 404, { error: '接口不存在' });
}

// ---------- 静态文件 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' };

function serveStatic(req, res, url) {
  let filePath = path.join(ROOT, 'public', url.pathname === '/' ? 'index.html' : url.pathname);
  filePath = path.normalize(filePath);
  if (!filePath.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not Found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  // 手机上的单机版页面来自另一个源（file://），局域网同步需要放行跨域
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (url.pathname.startsWith('/api/')) {
    try { await handleApi(req, res, url); } catch (e) { json(res, 500, { error: e.message }); }
  } else {
    serveStatic(req, res, url);
  }
});

server.listen(PORT, () => {
  console.log(`避雷清单原型已启动: http://localhost:${PORT}`);
});

