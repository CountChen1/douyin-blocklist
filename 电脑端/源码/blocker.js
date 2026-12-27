'use strict';
// 抖音拉黑管家 · 桥接层
// 站点把「我的本地记录」推给管家，管家拉起 Edge 在后台逐条点「屏蔽 / 拉黑」，
// 这里负责：写名单 -> 起进程 -> 收日志 -> 把结果反写回站点。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = __dirname;
const CFG_FILE = path.join(ROOT, 'blocker.config.json');
const DEFAULT_CFG = {
  // 管家目录：里面要有 抖音拉黑管家.exe、blacklist.json、_web_profile
  dir: 'E:\\Doubao Works\\抖音拉黑管家',
  exe: '',
  // true = 浏览器不开窗口（纯后台，不抢焦点）；false = 开可见窗口，方便手动过验证码
  headless: true,
};

function loadCfg() {
  let cfg = { ...DEFAULT_CFG };
  try {
    const raw = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    cfg = { ...cfg, ...raw };
  } catch (e) { /* 没有配置文件就用默认 */ }
  return cfg;
}

function saveCfg(cfg) {
  try { fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2), 'utf8'); } catch (e) { /* 忽略 */ }
}

function resolveExe(dir) {
  // 新包装成 onedir：exe 在 runtime 子目录里（旁边跟一个 _internal）
  const inRuntime = path.join(dir, 'runtime', '抖音拉黑管家.exe');
  if (fs.existsSync(inRuntime)) return inRuntime;
  return path.join(dir, '抖音拉黑管家.exe');
}

function paths(cfg) {
  const c = cfg || loadCfg();
  // dir 可以是绝对路径，也可以写相对站点目录的路径（比如 "..\\抖音拉黑管家"），
  // 这样整套东西换盘、换目录搬走都不用改配置。
  const dir = c.dir ? (path.isAbsolute(c.dir) ? c.dir : path.join(ROOT, c.dir)) : ROOT;
  return {
    cfg: c,
    dir,
    exe: c.exe ? (path.isAbsolute(c.exe) ? c.exe : path.join(ROOT, c.exe)) : resolveExe(dir),
    list: path.join(dir, 'blacklist.json'),
  };
}

function nowStr(d) {
  const t = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}

function readList(cfg) {
  const p = paths(cfg);
  try {
    const raw = JSON.parse(fs.readFileSync(p.list, 'utf8'));
    return Array.isArray(raw.items) ? raw.items : [];
  } catch (e) {
    return [];
  }
}

function writeList(items, cfg) {
  const p = paths(cfg);
  fs.writeFileSync(p.list, JSON.stringify({ updated: nowStr(), items }, null, 2), 'utf8');
}

// ---------- 运行状态 ----------
const state = {
  running: false,
  startedAt: 0,
  total: 0,
  done: 0,
  ok: 0,
  fail: 0,
  current: '',
  lastError: '',
  finishedAt: 0,
  headless: true,
  // 撞上抖音图形验证码 / 登录态失效：前端要弹醒目提示，让用户取消静默认手动过
  captcha: { hit: false, at: 0, count: 0, failed: 0 },
  loginExpired: { hit: false, at: 0 },
};
let child = null;
let lines = [];
let seq = 0;
let flushed = false; // 结果是否已经反写过站点

function pushLine(text) {
  const t = new Date();
  const p = (n) => String(n).padStart(2, '0');
  seq += 1;
  lines.push(`[${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}] ${text}`);
  if (lines.length > 600) lines.splice(0, 200);

  const s = String(text);

  // 撞码检测：静默模式下没人能手动过验证码，记下时间并掐掉进程，别让它空转三分钟
  if (/弹了验证码/.test(s)) {
    state.captcha.hit = true;
    state.captcha.count += 1;
    if (!state.captcha.at) state.captcha.at = Date.now();
  }
  if (/没停在这个主页（验证码/.test(s) || /已跳走，已放弃/.test(s)) {
    state.captcha.hit = true;
    state.captcha.failed += 1;
    if (!state.captcha.at) state.captcha.at = Date.now();
  }
  if (/还没登录/.test(s)) {
    state.loginExpired.hit = true;
    if (!state.loginExpired.at) state.loginExpired.at = Date.now();
  }
  if (state.running && state.headless && (state.captcha.hit || state.loginExpired.hit) && !state.aborted) {
    state.aborted = true;
    const why = (state.loginExpired.hit && !state.captcha.count) ? '登录态失效' : '图形验证码';
    pushLine(`⛔ 静默模式没法手动处理${why}，已自动停下；取消勾选「后台静默」重跑，在可见窗口里手动过一下`);
    try { if (child) child.kill(); } catch (e) { /* 忽略 */ }
  }
  const m = s.match(/^\[(\d+)\/(\d+)\]\s*(.+)$/);
  if (m) {
    state.done = Number(m[1]) - 1;
    state.total = Number(m[2]);
    state.current = m[3].trim();
  }
  if (/^\s*[✓√]/.test(s)) { state.ok += 1; state.done += 1; }
  if (/^\s*[✗×]/.test(s)) { state.fail += 1; state.done += 1; }
  const done = s.match(/完成：成功\s*(\d+)[，,]\s*失败\s*(\d+)/);
  if (done) {
    state.ok = Number(done[1]);
    state.fail = Number(done[2]);
  }
}

// ---------- 把站点记录推给管家 ----------
// rows: [{sec_uid, name, source}]
function pushCreators(rows, cfg) {
  const items = readList(cfg);
  const byUid = new Map(items.map((it) => [String(it.sec_uid || ''), it]));
  const added = [];
  const already = [];
  const failed = [];
  for (const r of rows) {
    const sec = String(r.sec_uid || '').trim();
    if (!sec) { failed.push({ name: r.name || '', why: '没有 sec_uid，先解析出主页再说' }); continue; }
    const old = byUid.get(sec);
    if (old) {
      if (old.status === 'blocked') { already.push(old.name || sec); continue; }
      // 之前失败过 / 待处理的，重新排队
      if (old.status !== 'pending') { old.status = 'pending'; }
      if (r.name && !old.name) old.name = r.name;
      continue;
    }
    const item = {
      sec_uid: sec,
      name: r.name || '',
      status: 'pending',
      added_at: nowStr(),
      source: String(r.source || '').slice(0, 200),
    };
    items.push(item);
    byUid.set(sec, item);
    added.push(item.name || sec);
  }
  writeList(items, cfg);
  return { added, already, failed, pending: items.filter((i) => i.status === 'pending').length };
}

function listSnapshot(cfg) {
  const items = readList(cfg);
  const out = {};
  for (const it of items) {
    if (!it.sec_uid) continue;
    out[String(it.sec_uid)] = {
      status: it.status || '',
      result: it.last_result || '',
      triedAt: it.tried_at || '',
      name: it.name || '',
    };
  }
  return out;
}

function exeReady(cfg) {
  const p = paths(cfg);
  return fs.existsSync(p.exe) && fs.existsSync(p.dir);
}

// ---------- 启动 / 停止 ----------
function start(opts) {
  const o = opts || {};
  const cfg = loadCfg();
  if (state.running) return { ok: false, error: '上一轮还没跑完，等它结束或先停下' };
  const p = paths(cfg);
  if (!exeReady(cfg)) {
    return { ok: false, error: `找不到拉黑管家：${p.exe}（改 blocker.config.json 里的 dir）` };
  }
  const headless = o.headless === undefined ? !!cfg.headless : !!o.headless;
  const args = ['--run', 'web_blocker.py', '--debug'];
  if (headless) args.push('--headless');

  state.running = true;
  state.startedAt = Date.now();
  state.finishedAt = 0;
  state.total = 0; state.done = 0; state.ok = 0; state.fail = 0;
  state.current = ''; state.lastError = '';
  state.headless = headless;
  lines = []; seq = 0; flushed = false; state.aborted = false;
  state.captcha = { hit: false, at: 0, count: 0, failed: 0 };
  state.loginExpired = { hit: false, at: 0 };
  pushLine(headless ? '启动：后台静默模式（不开窗口）' : '启动：可见窗口模式');

  try {
    // .bat/.cmd 不能直接 spawn（Node 20+ 会报 EINVAL），交给 cmd /c
    const isScript = /\.(bat|cmd)$/i.test(p.exe);
    const cmd = isScript ? 'cmd.exe' : p.exe;
    const argv = isScript ? ['/c', p.exe, ...args] : args;
    child = spawn(cmd, argv, {
      cwd: p.dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    state.running = false;
    state.lastError = String(e.message || e);
    return { ok: false, error: state.lastError };
  }

  const dec = new TextDecoder('utf-8');
  let buf = '';
  const onData = (chunk) => {
    buf += dec.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.trim()) pushLine(line.trim());
    }
  };
  if (child.stdout) child.stdout.on('data', onData);
  if (child.stderr) child.stderr.on('data', onData);

  child.on('error', (e) => {
    pushLine('进程出错：' + (e.message || e));
    state.lastError = String(e.message || e);
  });
  child.on('exit', (code) => {
    if (buf.trim()) pushLine(buf.trim());
    state.running = false;
    state.finishedAt = Date.now();
    child = null;
    if (code) {
      pushLine('进程退出，返回码 ' + code);
      if (!state.ok && !state.fail) state.lastError = '管家进程异常退出（返回码 ' + code + '）';
    } else {
      pushLine('本轮结束');
    }
  });
  return { ok: true, headless, exe: p.exe };
}

function stop() {
  if (!child) return { ok: false, error: '没有在跑的进程' };
  try { child.kill(); } catch (e) { /* 忽略 */ }
  pushLine('已手动停止');
  return { ok: true };
}

function status(since) {
  const from = Math.max(0, Number(since) || 0);
  return {
    running: state.running,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    total: state.total,
    done: state.done,
    okCount: state.ok,
    failCount: state.fail,
    current: state.current,
    lastError: state.lastError,
    headless: state.headless,
    captcha: state.captcha,
    loginExpired: state.loginExpired,
    lines: lines.slice(Math.min(from, lines.length)),
    next: seq,
    // 只有跑完才需要反写，避免读到写一半的文件
    results: state.running ? null : listSnapshot(),
    needFlush: !state.running && !!state.finishedAt && !flushed,
  };
}

function markFlushed() { flushed = true; }

module.exports = { loadCfg, saveCfg, paths, pushCreators, start, stop, status, markFlushed, readList, _pushLine: pushLine };