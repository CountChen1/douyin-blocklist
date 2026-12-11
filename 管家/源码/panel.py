# -*- coding: utf-8 -*-
"""
本地控制面板：把避雷列表站推来的人交给浏览器批量拉黑，并核对是否真的拉黑成功。
名单只存本机文件，不上传云端；这里的名单不等于抖音账号里实际已拉黑的列表。
"""
import argparse
import io
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FROZEN = bool(getattr(sys, "frozen", False))
BASE = Path(sys.executable).resolve().parent if FROZEN else Path(__file__).resolve().parent
if FROZEN and (BASE.parent / "blacklist.json").exists():   # onedir 布局：程序在 runtime 下，数据仍在工程根
    BASE = BASE.parent
sys.path.insert(0, str(BASE))

import douyin_blocker as core  # noqa: E402

# 抖音避雷列表站的库（只读）。改过目录就用环境变量 SITE_DB 指过去
SITE_DB = Path(os.environ.get("SITE_DB") or r"E:\抖音避雷列表\data\blocklist.db")

PY = sys.executable
LOG = []
LOG_LOCK = threading.Lock()
PROCS = {"web": None}
PORT_NOW = 8765


def log(msg):
    with LOG_LOCK:
        LOG.append(f"[{datetime.now():%H:%M:%S}] {msg}")
        if len(LOG) > 800:
            del LOG[:200]


def find_edge():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"):
        if os.path.exists(p):
            return p
    return None


def open_app_login():
    """在面板窗口那个浏览器配置里登一次抖音，之后点「主页↗」就带登录态。
    跟拉黑用的 _web_profile 是两个配置，互不干扰。"""
    edge = find_edge()
    if not edge:
        return {"ok": False, "error": "没找到 Edge"}
    try:
        subprocess.Popen([edge, f"--user-data-dir={BASE / '_app_profile'}",
                          "--new-window", "https://www.douyin.com",
                          "--no-first-run", "--no-default-browser-check"],
                         creationflags=0x08000000 if os.name == "nt" else 0)
    except Exception as e:
        return {"ok": False, "error": str(e)}
    return {"ok": True}


def site_items():
    """读抖音避雷列表站里"还在清单上"的博主（只读，不动站的库）。
    站上的清单 = creators 里被人 marks 过的，移出清单会删 mark，所以这里必须按 mark 过滤。
    返回 list；库打不开返回 None，好让面板区分"空的"和"读不了"。"""
    if not SITE_DB.exists():
        return None
    sql = ("SELECT c.sec_uid, c.nickname, c.block_state, c.block_at, c.created_at, c.raw_link "
           "FROM creators c WHERE COALESCE(c.sec_uid,'') <> '' AND c.status <> 'removed' "
           "AND EXISTS (SELECT 1 FROM marks m WHERE m.creator_id = c.id) "
           "ORDER BY c.created_at")
    rows = None
    try:
        con = sqlite3.connect(f"file:{SITE_DB.as_posix()}?mode=ro", uri=True, timeout=3)
        rows = con.execute(sql).fetchall()
        con.close()
    except Exception:
        try:  # 被站占用读不了就复制一份再读
            tmp = Path(tempfile.gettempdir()) / "_site_readonly.db"
            shutil.copy2(SITE_DB, tmp)
            con = sqlite3.connect(str(tmp))
            rows = con.execute(sql).fetchall()
            con.close()
            tmp.unlink(missing_ok=True)
        except Exception as e:
            log(f"读避雷列表站失败：{e}")
            return None
    out = []
    for sec_uid, name, bstate, bat, cat, raw in rows:
        out.append({
            "sec_uid": sec_uid,
            "name": (name or "").strip(),
            "site_state": bstate or "",
            "site_at": datetime.fromtimestamp((cat or 0) / 1000).strftime("%m-%d %H:%M") if cat else "",
            "raw_link": raw or "",
        })
    return out


def import_site(only=None):
    """把避雷站里的博主塞进管家名单（已经在名单里的跳过），返回加了几条。"""
    site = site_items() or []
    have = {i.get("sec_uid") for i in core.load_items()}
    added = 0
    for s in site:
        if only and s["sec_uid"] != only:
            continue
        if s["sec_uid"] in have:
            continue
        core.upsert({
            "sec_uid": s["sec_uid"],
            "name": s["name"],
            "status": "pending",
            "added_at": core.now_str(),
            "source": ("避雷列表站 " + s["site_at"]).strip(),
        })
        added += 1
    return added


def site_remove(sec_uid):
    """在管家这边移除时，把站上那条也从清单里移出（等于站点自己的"移出"：删 mark + 留档）。
    返回站点上被移出的条数，0 表示站上没有这个人。"""
    if not SITE_DB.exists():
        return 0
    now = int(time.time() * 1000)
    n = 0
    try:
        con = sqlite3.connect(str(SITE_DB), timeout=4)
        rows = con.execute(
            "SELECT m.user_id, c.id, c.nickname, c.sec_uid, c.external_key, c.reason, m.created_at "
            "FROM creators c JOIN marks m ON m.creator_id = c.id "
            "WHERE c.sec_uid = ? AND c.status <> 'removed'", (sec_uid,)).fetchall()
        for user_id, cid, nick, sid, ekey, reason, marked_at in rows:
            cats = [r[0] for r in con.execute(
                "SELECT category FROM creator_categories WHERE creator_id = ?", (cid,)).fetchall()]
            have = con.execute("SELECT id FROM removed_records WHERE user_id = ? AND creator_id = ?",
                               (user_id, cid)).fetchone()
            if not have:
                con.execute(
                    "INSERT INTO removed_records (id, user_id, creator_id, nickname, sec_uid, "
                    "external_key, visit_url, categories, reason, marked_at, removed_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    ("rr_" + uuid.uuid4().hex[:16], user_id, cid, nick, sid, ekey or "",
                     f"https://www.douyin.com/user/{sid}", json.dumps(cats, ensure_ascii=False),
                     reason or "", marked_at or 0, now))
            con.execute("DELETE FROM marks WHERE creator_id = ? AND user_id = ?", (cid, user_id))
            n += 1
        con.commit()
        con.close()
    except Exception as e:
        log(f"同步移除到避雷站失败：{e}")
        return 0
    return n


def site_gone():
    """避雷站上"已经不在清单里"的人（creator 还在库里，但没人 marks 了，或者被删了）。
    返回 set；库打不开返回空集。"""
    if not SITE_DB.exists():
        return set()
    try:
        con = sqlite3.connect(f"file:{SITE_DB}?mode=ro", uri=True, timeout=4)
        alive = {r[0] for r in con.execute(
            "SELECT c.sec_uid FROM creators c WHERE COALESCE(c.sec_uid,'') <> '' "
            "AND c.status <> 'removed' AND EXISTS (SELECT 1 FROM marks m WHERE m.creator_id = c.id)")}
        known = {r[0] for r in con.execute(
            "SELECT sec_uid FROM creators WHERE COALESCE(sec_uid,'') <> ''")}
        con.close()
    except Exception as e:
        log(f"读避雷站移出名单失败：{e}")
        return set()
    return known - alive


def prune_site_gone(items, site, gone):
    """站点上已经移出的人，管家名单里也删掉，两边保持一致。"""
    if site is None or not gone:
        return items, 0
    kept = [i for i in items if i.get("sec_uid") not in gone]
    return kept, len(items) - len(kept)


def only_args(only):
    """把要处理的人传给子进程。人多了就走文件，避免命令行太长。"""
    if not only:
        return []
    if len(only) > 30:
        f = BASE / "_only_ids.txt"
        f.write_text("\n".join(only), encoding="utf-8")
        return ["--only-file", str(f)]
    return ["--only", ",".join(only)]


def spawn(kind, args):
    if PROCS.get(kind) and PROCS[kind].poll() is None:
        log(f"{kind} 已经在跑了")
        return
    script = "web_blocker.py"
    if FROZEN:
        cmd = [sys.executable, "--run", script] + args
    else:
        cmd = [PY, str(BASE / script)] + args
    flags = 0x08000000 if os.name == "nt" else 0   # CREATE_NO_WINDOW
    p = subprocess.Popen(cmd, cwd=str(BASE), stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT, text=True,
                         encoding="utf-8", errors="replace", bufsize=1,
                         creationflags=flags)
    PROCS[kind] = p
    log(f"启动 {kind} (pid {p.pid})")

    def pump():
        for line in p.stdout:
            log(line.rstrip())
        log(f"{kind} 结束，返回码 {p.poll()}")
    threading.Thread(target=pump, daemon=True).start()


HTML = r"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>抖音拉黑管家</title>
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0f1116">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="apple-touch-icon" href="/icon.png">
<style>
:root{--bg:#0f1116;--card:#171a21;--line:#262b36;--txt:#e8eaf0;--dim:#8b93a5;--acc:#fe2c55;--ok:#2ecc71}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:26px 18px 60px}
h1{font-size:19px;margin:0 0 4px}
.sub{color:var(--dim);font-size:12px;margin-bottom:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:14px}
textarea{width:100%;min-height:76px;background:#0c0e13;color:var(--txt);border:1px solid var(--line);
border-radius:9px;padding:10px;font:13px/1.6 inherit;resize:vertical;outline:none}
textarea:focus{border-color:#3a4254}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px}
button{background:#232936;color:var(--txt);border:1px solid var(--line);border-radius:8px;
padding:8px 14px;font-size:13px;cursor:pointer;transition:.15s}
button:hover{background:#2b3242}
button.primary{background:var(--acc);border-color:var(--acc);color:#fff;font-weight:600}
button.primary:hover{filter:brightness(1.08)}
button.ghost{background:transparent}
.stat{font-size:12px;color:var(--dim)}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px;background:#666;vertical-align:1px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:middle}
th{color:var(--dim);font-weight:500;font-size:12px}
td.n{max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill{font-size:11px;padding:2px 7px;border-radius:20px;white-space:nowrap}
.p-pending{background:#2a2f3d;color:#c3cad9}
.p-blocked{background:rgba(46,204,113,.15);color:#57d98a}
.p-failed{background:rgba(254,44,85,.15);color:#ff6b8a}
.log{background:#0a0c11;border:1px solid var(--line);border-radius:9px;height:220px;overflow:auto;
padding:10px;font:12px/1.65 ui-monospace,Consolas,monospace;color:#a8b0c0;white-space:pre-wrap}
.mini{font-size:12px;color:var(--dim);cursor:pointer}
@media (max-width:640px){
 .wrap{padding:16px 12px 70px}
 h1{font-size:17px}
 button{padding:9px 12px}
 td.n{max-width:130px}
}
.mini:hover{color:#fff}
#tbWrap{position:relative;user-select:none}
#tbWrap input.ck{width:14px;height:14px;accent-color:#fe2c55;cursor:pointer;margin:0}
#tbWrap input#ckAll{width:14px;height:14px;accent-color:#fe2c55;cursor:pointer;margin:0}
tr.sel td{background:rgba(254,44,85,.10)}
tr.sel td:first-child{box-shadow:inset 3px 0 0 #fe2c55}
#marquee{position:absolute;border:1px solid #fe2c55;background:rgba(254,44,85,.12);
border-radius:3px;pointer-events:none;display:none;z-index:9}
</style></head><body><div class="wrap">
<h1>抖音拉黑管家</h1>
<div class="sub">名单来自抖音避雷列表站；勾好要处理的人，交给浏览器在后台拉黑</div>
<div class="stat" style="margin:4px 0 12px;line-height:1.8">管家全程在本机运行，名单只存本机、不上传也不抓取云端（只有点「执行 / 校验 / 登录」时才会去访问抖音）；下面这份名单是你自己加进去的，<b>不等于抖音账号里实际已拉黑的列表</b>。</div>

<div class="stat" id="msg" style="margin:0 0 10px"></div>

<div class="card">
  <div class="row" style="margin:0 0 8px">
    <span class="stat" title="点右边按钮可重新登录"><span class="dot" id="dot2"></span>抖音：<b id="who">检测中</b></span>
    <span class="stat">｜待处理 <b id="cnt">0</b>｜已拉黑 <b id="done">0</b></span>
  </div>
  <div class="row" style="margin:0 0 10px">
    <button class="primary" onclick="run('web')">一键执行（电脑）</button>
    <button onclick="run('check')">校验是否已拉黑</button>
    <button onclick="login()">登录抖音拉黑管家（拉起浏览器）</button>
    <button class="ghost" onclick="stopall()">全部停止</button>
  </div>
  <div class="stat" style="margin:-4px 0 8px">手动点击博主主页查看使用另一份登录凭据，需再次扫码登录，避免程序bug</div>
  <div class="stat" style="margin:-2px 0 8px" id="siteLine"></div>
  <div class="stat" style="margin:-2px 0 6px" id="selLine">已选 <b id="selN">0</b> 个 · <span class="mini" onclick="clearSel()">清空</span> ｜ 勾选框、点行、或在名单里按住鼠标拉个框都行；拉框时按住 Ctrl 可以接着上一批继续选，拖到列表上下边缘会自动滚；一个不选就是处理全部待办</div>
  <div id="tbWrap">
  <table><thead><tr><th style="width:30px"><input type="checkbox" id="ckAll" title="全选 / 全不选"></th><th>博主</th><th>状态</th><th>加入</th><th></th></tr></thead>
  <tbody id="tb"><tr><td colspan="5" class="stat">加载中…</td></tr></tbody></table>
  <div id="marquee"></div>
  </div>
</div>

<div class="card">
  <div class="row" style="margin:0 0 6px">
    <b style="font-size:13px">抖音账号里的黑名单</b>
    <span class="stat" id="rmeta" style="margin-left:8px"></span>
  </div>
  <div class="stat" style="margin-bottom:8px">来自手机脚本同步（含你在手机上手动拉黑的人）；没同步过就是空的。只有这一栏是账号里实际的拉黑名单，跟上面表格不是一回事。</div>
  <div id="remote" class="stat" style="max-height:180px;overflow:auto;line-height:1.9"></div>
</div>

<div class="card">
  <div class="row" style="margin:0 0 8px"><b style="font-size:13px">运行日志</b>
  <span style="flex:1"></span><span class="mini" onclick="clearLog()">清空显示</span>
  <span class="mini" onclick="quitApp()" style="margin-left:14px;color:#ff6b8a">退出程序</span></div>
  <div class="log" id="log"></div>
</div>
</div>
<script>
let since = 0, timer;
function esc(s){return (s||"").replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]))}
async function api(p,body){
  const r = await fetch(p,{method:body?"POST":"GET",headers:{"Content-Type":"application/json"},
    body:body?JSON.stringify(body):null});
  return r.json();
}
async function refresh(){
  const d = await api("/api/list");
  const tb = document.getElementById("tb");
  const site = d.site || [];
  const local = d.items || [];
  LAST = {list: local, site: site};
  // 数据没变就别重画表格（每 6 秒整表重建会让窗口一直重绘、看起来在闪）
  const sig = JSON.stringify([
    local.map(x=>[x.sec_uid, x.status, x.name, x.on_site?1:0, x.site_state||""]),
    site.map(x=>[x.sec_uid, x.site_state||""]),
  ]);
  if(sig !== LAST_SIG){
    LAST_SIG = sig;
    if(!local.length && !site.length){tb.innerHTML='<tr><td colspan="5" class="stat">名单空的，先去避雷列表站加人</td></tr>';}
    else{
      const m={pending:["p-pending","待处理"],muted:["p-blocked","已屏蔽"],blocked:["p-blocked","已拉黑"],failed:["p-failed","失败"]};
      const rows = local.slice().reverse().map(it=>{
        const s=m[it.status]||["p-pending",it.status||"待处理"];
        const badge = it.on_site
          ? `<span class="pill" style="background:#243b32;color:#6fe3a7;margin-left:6px" title="避雷列表站里的状态：${esc(it.site_state||"待拉黑")}">站</span>`
          : "";
        return `<tr data-id="${it.sec_uid}"><td><input type="checkbox" class="ck" data-id="${it.sec_uid}"></td>
        <td class="n" title="${esc(it.name||it.sec_uid)}">${esc(it.name||"(未取到昵称)")}${badge}
        <a class="mini" style="margin-left:6px" href="https://www.douyin.com/user/${it.sec_uid}" target="_blank">主页↗</a></td>
        <td><span class="pill ${s[0]}">${s[1]}</span></td>
        <td class="stat">${esc((it.added_at||"").slice(5))}</td>
        <td><span class="mini" onclick="rename('${it.sec_uid}','${esc(it.name||"")}')">改名</span> · <span class="mini" onclick="del('${it.sec_uid}','${esc(it.name||"")}')">移除</span></td></tr>`;
      }).join("");
      const sm={blocked:["p-blocked","已拉黑"],failed:["p-failed","失败"]};
      const srows = site.map(s=>{
        const st=sm[s.site_state]||["p-pending","待拉黑"];
        return `<tr data-id="${s.sec_uid}"><td><input type="checkbox" class="ck" data-id="${s.sec_uid}"></td>
        <td class="n" title="抖音避雷列表站里的博主">${esc(s.name||"(未取到昵称)")}
        <span class="pill" style="background:#2b3550;color:#9fb3ff;margin-left:6px">避雷站</span>
        <a class="mini" style="margin-left:6px" href="https://www.douyin.com/user/${s.sec_uid}" target="_blank">主页↗</a></td>
        <td><span class="pill ${st[0]}">${st[1]}</span></td>
        <td class="stat">${esc(s.site_at||"")}</td>
        <td><span class="mini" onclick="importOne('${s.sec_uid}')">导入管家</span></td></tr>`;
      }).join("");
      tb.innerHTML = rows + srows;
    }
  }
  const sl = document.getElementById("siteLine");
  const siteTxt = !d.site_ok
    ? `避雷列表站没读到（${esc(d.site_db)}）：站点可能没开，或者库不在这个位置`
    : `避雷列表站：共 ${d.site_total} 条，还没拉黑 ${d.site_todo} 条 · `;
  const siteHtml = !d.site_ok ? siteTxt
    : siteTxt + (site.length ? `<span class="mini" onclick="importSite()">没导入的 ${site.length} 条全部加进管家</span>` : "都已经在管家里了");
  if(sl.dataset.html !== siteHtml){ sl.dataset.html = siteHtml; sl.innerHTML = siteHtml; }
  const ids = new Set([...local, ...site].map(x=>x.sec_uid));
  sel = new Set([...sel].filter(x=>ids.has(x)));
  paintSel();
  setText("cnt", d.pending);
  setText("done", d.blocked);
}
function setText(id, v){
  const el = document.getElementById(id);
  if(el && el.textContent !== String(v)) el.textContent = v;
}

/* ---------- 多选：打勾 / 点行 / 拉框 ---------- */
let sel = new Set();
let LAST = {list:[], site:[]};
let LAST_SIG = "";
function paintSel(){
  document.querySelectorAll("#tb tr[data-id]").forEach(tr=>{
    const on = sel.has(tr.dataset.id);
    if(tr.classList.contains("sel") !== on) tr.classList.toggle("sel", on);
    const ck = tr.querySelector("input.ck");
    if(ck && ck.checked !== on) ck.checked = on;
  });
  const n = document.getElementById("selN");
  if(n && n.textContent !== String(sel.size)) n.textContent = sel.size;
  const all = document.querySelectorAll("#tb tr[data-id]");
  const ca = document.getElementById("ckAll");
  const allOn = all.length > 0 && sel.size >= all.length;
  if(ca && ca.checked !== allOn) ca.checked = allOn;
}
function clearSel(){ sel = new Set(); paintSel(); }
function toggleSel(id){
  if(sel.has(id)) sel.delete(id); else sel.add(id);
  paintSel();
}
document.getElementById("tb").addEventListener("change", e=>{
  const ck = e.target.closest("input.ck");
  if(!ck) return;
  if(ck.checked) sel.add(ck.dataset.id); else sel.delete(ck.dataset.id);
  paintSel();
});
document.getElementById("ckAll").addEventListener("change", e=>{
  sel = new Set();
  if(e.target.checked) document.querySelectorAll("#tb tr[data-id]").forEach(tr=>sel.add(tr.dataset.id));
  paintSel();
});
(function marquee(){
  const wrap = document.getElementById("tbWrap");
  const boxEl = document.getElementById("marquee");
  let down = null, moved = false, base = new Set();
  let startDoc = {x:0, y:0}, wrapDoc = {x:0, y:0}, pt = {x:0, y:0}, raf = 0, mods = false;

  function paint(){
    const startX = startDoc.x - window.scrollX, startY = startDoc.y - window.scrollY;
    const l = Math.min(startX, pt.x), t = Math.min(startY, pt.y);
    const w = Math.abs(pt.x - startX), h = Math.abs(pt.y - startY);
    boxEl.style.display = "block";
    boxEl.style.left = (Math.min(startDoc.x, pt.x + window.scrollX) - wrapDoc.x) + "px";
    boxEl.style.top = (Math.min(startDoc.y, pt.y + window.scrollY) - wrapDoc.y) + "px";
    boxEl.style.width = w + "px";
    boxEl.style.height = h + "px";
    const R = {l:l, t:t, r:l + w, b:t + h};
    sel = new Set(mods ? base : []);
    document.querySelectorAll("#tb tr[data-id]").forEach(tr=>{
      const b = tr.getBoundingClientRect();
      if(b.right > R.l && b.left < R.r && b.bottom > R.t && b.top < R.b) sel.add(tr.dataset.id);
    });
    paintSel();
  }

  function autoScroll(){
    if(!down) return;
    const vh = window.innerHeight, edge = 72, sp = 14;
    let dy = 0;
    if(pt.y < edge) dy = -sp;
    else if(pt.y > vh - edge) dy = sp;
    if(dy){
      const before = window.scrollY;
      window.scrollBy(0, dy);
      if(window.scrollY !== before) paint();
    }
    raf = requestAnimationFrame(autoScroll);
  }

  wrap.addEventListener("mousedown", e=>{
    if(e.button !== 0) return;
    if(e.target.closest("a,.mini,input,button")) return;   // 链接、改名/移除、勾选框不拉框
    const wr = wrap.getBoundingClientRect();
    down = true; moved = false; base = new Set(sel);
    mods = !!(e.ctrlKey || e.metaKey || e.shiftKey);
    startDoc = {x:e.clientX + window.scrollX, y:e.clientY + window.scrollY};
    wrapDoc = {x:wr.left + window.scrollX, y:wr.top + window.scrollY};
    pt = {x:e.clientX, y:e.clientY};
    cancelAnimationFrame(raf); raf = requestAnimationFrame(autoScroll);
  });

  // 鼠标在页面任何地方移动都要跟上（拉框时指针可能拖到表格外面）
  document.addEventListener("mousemove", e=>{
    if(!down) return;
    pt = {x:e.clientX, y:e.clientY};
    mods = !!(e.ctrlKey || e.metaKey || e.shiftKey);
    const dx = e.clientX - (startDoc.x - window.scrollX);
    const dy = e.clientY - (startDoc.y - window.scrollY);
    if(!moved && Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
    moved = true;
    paint();
  });

  // 拉框时滚轮照常滚页面，滚完把框和选中重新算一遍（框按文档坐标，跟着内容走）
  document.addEventListener("wheel", ()=>{
    if(!down) return;
    setTimeout(()=>{ if(down && moved) paint(); }, 0);
  }, {passive:true});

  document.addEventListener("mouseup", e=>{
    if(!down) return;
    const wasMoved = moved;
    down = null; boxEl.style.display = "none";
    cancelAnimationFrame(raf);
    if(!wasMoved && e.target.closest){
      const tr = e.target.closest("#tb tr[data-id]");
      if(tr) toggleSel(tr.dataset.id);
    }
  });
})();
async function del(id, name){
  if(!confirm(`把「${name||id}」从名单里移除？\n\n避雷列表站上也会一起移出清单（站点里会留一条移出记录）。\n抖音账号里已经拉黑/屏蔽的状态不会撤销。`)) return;
  const r = await api("/api/delete",{sec_uid:id});
  document.getElementById("msg").textContent = r.site_removed
    ? `已移除「${name||id}」，避雷列表站上也同步移出了`
    : `已从管家名单移除「${name||id}」（避雷列表站上本来就没有这个人）`;
  refresh();
}
async function importSite(){
  const r = await api("/api/importsite",{});
  document.getElementById("msg").textContent = `已从避雷列表站导入 ${r.added} 条，可以点「一键执行（电脑）」了`;
  refresh();
}
async function importOne(id){
  await api("/api/importsite",{sec_uid:id});
  document.getElementById("msg").textContent = "已加进管家名单";
  refresh();
}
async function rename(id,old){
  const n = prompt("改成抖音上显示的昵称（方便你自己认人）：", old||"");
  if(n===null) return;
  await api("/api/rename",{sec_uid:id,name:n.trim()});
  refresh();
}
async function run(kind){
  const d = await api("/api/list");
  const pool = [
    ...(d.items||[]).map(i=>({sec_uid:i.sec_uid, name:i.name, status:i.status, from:"list"})),
    ...(d.site||[]).map(s=>({sec_uid:s.sec_uid, name:s.name, status:"", from:"site"})),
  ];
  let target;
  if(sel.size){
    target = pool.filter(x=>sel.has(x.sec_uid));
    if(!target.length){ document.getElementById("msg").textContent = "选中的这些人已经不在列表里了，刷新一下"; return; }
  }else if(kind==="check"){
    target = pool;
    if(!target.length){ document.getElementById("msg").textContent = "名单是空的"; return; }
  }else{
    target = pool.filter(x=>x.status!=="muted"&&x.status!=="blocked");
    if(!target.length){ document.getElementById("msg").textContent="没有待处理"; return; }
  }
  const what = kind==="check" ? "校验是否已拉黑" : "网页端拉黑";
  const head = sel.size ? `选中的 ${target.length} 个` : `全部 ${target.length} 个`;
  const skipN = kind==="check" ? 0 : target.filter(x=>x.status==="muted"||x.status==="blocked").length;
  const names = target.slice(0,15).map(i=>"· "+(i.name||i.sec_uid.slice(0,10))).join("\n")
    + (target.length>15 ? `\n… 还有 ${target.length-15} 个` : "");
  if(!confirm(`即将对${head}账号执行（${what}）：\n\n${names}\n\n`
      + (skipN ? `注意：其中 ${skipN} 个已经标了已拉黑/已屏蔽，执行时会跳过。\n` : "")
      + `确认继续？`)) return;
  const r = await api("/api/run", {kind, only: target.map(x=>x.sec_uid)});
  if(!r.ok) document.getElementById("msg").textContent = r.error;
  else document.getElementById("msg").textContent = `已开始：${head}（${what}）`;
  refresh();
}
async function login(){ await api("/api/login",{}); document.getElementById("msg").textContent="已打开浏览器，扫码登录后关掉它"; }
async function loginApp(){
  const r = await api("/api/loginapp",{});
  document.getElementById("msg").textContent = r.ok
    ? "已开一个抖音窗口：扫码登录一次，以后面板里点「主页↗」就带登录态了"
    : ("失败：" + (r.error || "打不开浏览器"));
}
async function loadRemote(){
  try{
    const d = await api("/api/remote");
    setText("rmeta", d.count ? (d.count + " 人｜同步于 " + d.at) : "还没同步过");
    setText("remote", (d.names||[]).join("、"));
  }catch(e){}
}
async function quitApp(){ if(!confirm("关掉服务和后台任务？")) return; await api("/api/quit",{}); window.close(); }
async function stopall(){ await api("/api/stop",{}); refresh(); }
async function clearLog(){ document.getElementById("log").textContent=""; }
async function poll(){
  const d = await api("/api/log?since="+since);
  since = d.next;
  const el = document.getElementById("log");
  if(d.lines.length){
    el.textContent += d.lines.join("\n")+"\n";
    el.scrollTop = el.scrollHeight;
  }
}
refresh(); poll();
timer = setInterval(poll, 1200);
setInterval(refresh, 6000);
async function who(){
  try{
    const d = await api("/api/whoami");
    setText("who", d.logged ? (d.name || "已登录") : "未登录");
    const dot = document.getElementById("dot2");
    const col = d.logged ? "#2ecc71" : "#fe2c55";
    if(dot && dot.style.background !== col) dot.style.background = col;
  }catch(e){}
}
who(); setInterval(who, 120000);
loadRemote(); setInterval(loadRemote, 60000);
</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/":
            return self._send(200, HTML, "text/html; charset=utf-8")
        if u.path == "/manifest.webmanifest":
            return self._send(200, json.dumps({
                "name": "抖音拉黑管家", "short_name": "拉黑管家",
                "start_url": "/", "display": "standalone",
                "background_color": "#0f1116", "theme_color": "#0f1116",
                "icons": [{"src": "/icon.png", "sizes": "512x512", "type": "image/png"}],
            }, ensure_ascii=False), "application/manifest+json; charset=utf-8")
        if u.path == "/icon.png":
            return self._send(200, make_icon(), "image/png")
        if u.path == "/api/remote":
            f = BASE / "remote_blacklist.json"
            if f.exists():
                return self._json(json.loads(f.read_text(encoding="utf-8")))
            return self._json({"at": "", "count": 0, "names": []})
        if u.path == "/api/list":
            items = core.load_items()
            site = site_items()
            items, gone = prune_site_gone(items, site, site_gone())  # 站点上移出的人，这里也跟着删
            if gone:
                core.save_items(items)
                log(f"同步：避雷站上已移出 {gone} 人，管家名单里同步删掉")
            done = [i for i in items if i.get("status") in ("muted", "blocked")]
            have = {i.get("sec_uid") for i in items}
            site_map = {s["sec_uid"]: s for s in (site or [])}
            for it in items:  # 名单里的人也把站的进度带出来
                s = site_map.get(it.get("sec_uid"))
                if s:
                    it["site_state"] = s["site_state"]
                    it["on_site"] = True
            site_only = [s for s in (site or []) if s["sec_uid"] not in have]
            site_todo = [s for s in (site or []) if s["site_state"] != "blocked"]
            return self._json({
                "items": items,
                "pending": len(items) - len(done),
                "blocked": len(done),
                "site": site_only,
                "site_ok": site is not None,
                "site_total": len(site or []),
                "site_todo": len(site_todo),
                "site_db": str(SITE_DB),
                "lan": f"http://{lan_ip()}:{PORT_NOW}/",
                "web_running": bool(PROCS["web"] and PROCS["web"].poll() is None),
            })
        if u.path == "/api/whoami":
            try:
                import web_blocker as wb
                return self._json(wb.whoami())
            except Exception as e:
                return self._json({"logged": False, "name": "", "error": str(e)})

        if u.path == "/api/log":
            q = parse_qs(u.query)
            start = int((q.get("since") or ["0"])[0])
            with LOG_LOCK:
                lines = LOG[start:]
                nxt = len(LOG)
            return self._json({"lines": lines, "next": nxt})
        return self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        u = urlparse(self.path)
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            body = {}

        if u.path == "/api/importsite":
            only = (body.get("sec_uid") or "").strip() or None
            n = import_site(only)
            return self._json({"ok": True, "added": n})

        if u.path == "/api/import":
            names = body.get("names") or []
            names = [str(n).strip() for n in names if str(n).strip()]
            (BASE / "remote_blacklist.json").write_text(json.dumps({
                "at": datetime.now().strftime("%Y-%m-%d %H:%M"),
                "count": len(names), "names": names,
            }, ensure_ascii=False, indent=1), encoding="utf-8")
            log(f"收到手机同步的黑名单：{len(names)} 人")
            return self._json({"ok": True, "count": len(names)})

        if u.path == "/api/rename":
            sid, nm = body.get("sec_uid"), (body.get("name") or "").strip()
            items = core.load_items()
            for it in items:
                if it.get("sec_uid") == sid:
                    it["name"] = nm
            core.save_items(items)
            return self._json({"ok": True})

        if u.path == "/api/delete":
            sid = body.get("sec_uid")
            items = [i for i in core.load_items() if i.get("sec_uid") != sid]
            core.save_items(items)
            n = site_remove(sid)   # 站点上也移出清单，两边保持一致
            if n:
                log("同步：避雷站上的清单里也把这个人移出了")
            return self._json({"ok": True, "site_removed": n})

        if u.path == "/api/run":
            kind = body.get("kind")
            only = [s for s in (body.get("only") or []) if s]
            extra = []
            if only:
                for sid in only:  # 选中的要是避雷站里还没导入的，先补进名单
                    import_site(sid)
                extra = only_args(only)
            if kind == "check":
                spawn("web", ["--check"] + extra)
                return self._json({"ok": True, "only": len(only)})
            spawn("web", ["--debug"] + extra)
            return self._json({"ok": True, "only": len(only)})

        if u.path == "/api/login":
            spawn("web", ["--login"])
            return self._json({"ok": True})

        if u.path == "/api/loginapp":
            return self._json(open_app_login())

        if u.path == "/api/quit":
            log("退出程序")
            threading.Timer(0.4, lambda: os._exit(0)).start()
            return self._json({"ok": True})

        if u.path == "/api/stop":
            for k, p in PROCS.items():
                if p and p.poll() is None:
                    p.terminate()
                    log(f"{k} 已停止")
            return self._json({"ok": True})

        return self._json({"ok": False, "error": "not found"}, 404)


def make_icon():
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (512, 512), "#0f1116")
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((96, 96, 416, 416), radius=76, fill="#fe2c55")
    d.rounded_rectangle((176, 176, 336, 336), radius=40, outline="#ffffff", width=26)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("223.5.5.5", 80))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--lan", action="store_true", help="允许手机同一 WiFi 打开")
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()

    global PORT_NOW
    PORT_NOW = args.port
    host = "0.0.0.0" if args.lan else "127.0.0.1"
    srv = ThreadingHTTPServer((host, args.port), Handler)
    url = f"http://127.0.0.1:{args.port}/"
    print(f"入口已启动：{url}")
    if args.lan:
        print(f"手机可访问：http://{lan_ip()}:{args.port}/")
    print("关掉这个窗口就停止服务")
    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()