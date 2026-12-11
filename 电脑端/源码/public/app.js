// 原型前端：访客身份存 localStorage；接口走相对路径 /api。
let token = localStorage.getItem('bl_token') || '';
let categories = [];
const selectedCats = new Set();

// 当前正在看哪份列表：mine = 我的本地记录，removed = 我的移除记录，shared = 某份他人清单
let cur = { kind: 'mine', id: '', name: '我的本地记录/拉黑博主列表' };
let sharedLists = [];
let deletedLists = [];    // 删除历史（最多 10 份），可在下拉里还原
let histOpen = false;     // 删除历史默认折叠，每次打开站点都从折叠开始
let mineCount = 0;
let removedCount = 0;
let curItems = [];        // 当前列表渲染出来的数据（全选要用）
const picked = new Set(); // 他人清单里勾选中的条目 id

// 别让浏览器记住这里粘贴过的链接：每次打开页面给输入框换一个随机 name，
// 浏览器表单历史是按 name 记的，换名之后就匹配不上，下拉里不会再冒旧记录。
['link', 'reason', 'search'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.setAttribute('name', 'f_' + Math.random().toString(36).slice(2, 9));
});

// 服务端会话存在内存里，重启后旧 token 会失效；这里遇到 401 自动换新身份并重试一次
async function api(path, options = {}, retried = false) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch('/api' + path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !retried) {
    token = '';
    localStorage.removeItem('bl_token');
    await ensureGuest();
    return api(path, options, true);
  }
  return data;
}

// 直接用 fetch 换身份，避免和 api() 互相递归
async function ensureGuest() {
  if (token) return;
  const res = await fetch('/api/guest', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const r = await res.json().catch(() => ({}));
  if (r.token) { token = r.token; localStorage.setItem('bl_token', token); }
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}
function escapeAttr(s) { return escapeHtml(s); }

function fmtTime(ts) {
  const n = Number(ts || 0);
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtShort(ts) {
  const n = Number(ts || 0);
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 北京时间 YYYYMMDDHHmm（文件名用），不依赖设备时区，显式按 UTC+8 算
function stampBeijing(d) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}`;
}

// 文件名里不能出现的字符一律换成下划线
function safeFileName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
}

// 只认后端给的 visitUrl（已清洗成 https 地址），绝不退回 '#'，否则点一下只会刷新本页
function hrefOf(c) {
  return /^https?:\/\//i.test(String(c.visitUrl || '')) ? c.visitUrl : '';
}

/* ---------------- 点开主页的时间留痕 ----------------
   点「博主主页链接」或「抖音APP内打开」后，按钮下方记下点开的年月日时分秒。
   存在浏览器本地（localStorage），刷新、关掉页面再打开都还在，方便判断自己是不是已经去验证过。 */
const VISIT_STORE = 'bl_visits';
let visitMap = {};
try {
  visitMap = JSON.parse(localStorage.getItem(VISIT_STORE) || '{}') || {};
} catch (e) { visitMap = {}; }

function visitKeyOf(c) {
  const sec = String((c && c.secUid) || '').trim();
  if (sec) return sec;
  const ext = String((c && c.externalKey) || '').trim();
  if (ext) return ext;
  return 'n:' + String((c && c.nickname) || '');
}

function saveVisits() {
  const keys = Object.keys(visitMap);
  if (keys.length > 800) {
    keys.sort((a, b) => visitMap[b] - visitMap[a]);
    const keep = {};
    keys.slice(0, 800).forEach((k) => { keep[k] = visitMap[k]; });
    visitMap = keep;
  }
  try { localStorage.setItem(VISIT_STORE, JSON.stringify(visitMap)); } catch (e) { /* 隐私模式下忽略 */ }
}

function bindVisit(item, c) {
  const note = item.querySelector('.visit-note');
  if (!note) return;
  const key = visitKeyOf(c);
  const paint = () => {
    const t = visitMap[key];
    note.hidden = !t;
    note.textContent = t ? '点开过：' + fmtTime(t) : '';
  };
  item.querySelectorAll('.link-btn, .app-btn').forEach((a) => {
    a.addEventListener('click', () => {
      visitMap[key] = Date.now();
      saveVisits();
      paint();
    });
  });
  paint();
}

// 抖音 App 的深链：sec_uid 必须放在查询参数里，写成 snssdk1128://user/profile?sec_uid=<sec_uid>。
// （写成 /user/profile/<sec_uid> 也能唤起 App、进到主页页面，但 App 拿不到 uid，页面是空白骨架——实测踩过）
// 手机浏览器都认裸 scheme，点一下弹「打开抖音」确认即可；电脑端没有 App，退回网页版主页。
function appOpenHref(c) {
  if (!c.secUid) return '';
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) {
    return 'snssdk1128://user/profile?sec_uid=' + encodeURIComponent(c.secUid);
  }
  return 'https://www.douyin.com/user/' + c.secUid;
}

/* ---------------- 分类 ---------------- */
function renderCatBox() {
  const box = document.getElementById('catBox');
  box.innerHTML = '';
  categories.forEach((c) => {
    const el = document.createElement('div');
    el.className = 'chip' + (selectedCats.has(c) ? ' active' : '');
    el.textContent = c;
    el.onclick = () => { selectedCats.has(c) ? selectedCats.delete(c) : selectedCats.add(c); renderCatBox(); };
    box.appendChild(el);
  });
}

async function loadCategories() {
  const r = await api('/categories');
  categories = r.categories || [];
  const sel = document.getElementById('filterCat');
  categories.forEach((c) => {
    const o = document.createElement('option'); o.value = c; o.textContent = c; sel.appendChild(o);
  });
  renderCatBox();
}

/* ---------------- 所有列表（下拉切换） ---------------- */
function renderMenu() {
  const el = document.getElementById('listsMenu');
  const rows = [];
  rows.push(`<button type="button" class="lm-item${cur.kind === 'mine' ? ' on' : ''}" data-kind="mine">
      我的本地记录/拉黑博主列表<span class="lm-n">${mineCount} 位</span></button>`);
  rows.push(`<button type="button" class="lm-item${cur.kind === 'removed' ? ' on' : ''}" data-kind="removed">
      我的移除记录列表<span class="lm-n">${removedCount} 位</span></button>`);
  rows.push('<div class="lm-div">他人分享的列表</div>');
  if (!sharedLists.length) {
    rows.push('<div class="lm-empty">还没有导入别人的清单，点上面的「导入分享列表」选一个 .json</div>');
  }
  sharedLists.forEach((l) => {
    const on = cur.kind === 'shared' && cur.id === l.id;
    rows.push(`<div class="lm-row">
        <button type="button" class="lm-item${on ? ' on' : ''}" data-id="${escapeAttr(l.id)}">
          <span class="lm-file">${escapeHtml(l.fileName)}</span>
          ${l.derived ? '<span class="lm-tag">本地改动</span>' : ''}
          <span class="lm-n">${l.count} 位</span>
        </button>
        <button type="button" class="lm-del" data-del="${escapeAttr(l.id)}" title="删除这份清单（进删除历史，可还原）">×</button>
      </div>`);
  });

  // 删除历史：默认折叠，点标题才展开，最多 10 份，每份都能还原
  rows.push(`<div class="lm-hist-wrap">
      <button type="button" class="lm-hist-toggle">
        删除历史记录<span class="lm-n">${deletedLists.length} 份</span><span class="lm-caret">${histOpen ? '▴' : '▾'}</span>
      </button>`);
  if (histOpen) {
    if (!deletedLists.length) {
      rows.push('<div class="lm-empty">还没删过清单。删掉的清单会先放这里，最多留 10 份，随时能还原。</div>');
    } else {
      rows.push('<div class="lm-hist">');
      deletedLists.forEach((l) => {
        rows.push(`<div class="lm-hist-row">
            <div class="lm-hist-main">
              <span class="lm-file">${escapeHtml(l.fileName)}</span>
              <span class="lm-hist-time">删除于 ${fmtTime(l.deletedAt)} · ${l.count} 位</span>
            </div>
            <button type="button" class="lm-undo" data-undo="${escapeAttr(l.id)}">还原</button>
          </div>`);
      });
      rows.push('</div>');
    }
  }
  rows.push('</div>');
  el.innerHTML = rows.join('');
}

async function refreshLists() {
  const r = await api('/lists');
  mineCount = Number(r.mine || 0);
  removedCount = Number(r.removed || 0);
  sharedLists = r.shared || [];
  deletedLists = r.deleted || [];
  renderMenu();
  renderExportMenu();
}

function openMenu() {
  document.getElementById('listsMenu').hidden = false;
}
function closeMenu() {
  document.getElementById('listsMenu').hidden = true;
}

document.getElementById('btnLists').onclick = (e) => {
  e.stopPropagation();
  const m = document.getElementById('listsMenu');
  if (m.hidden) openMenu(); else closeMenu();
};

document.getElementById('listsMenu').addEventListener('click', async (e) => {
  e.stopPropagation();
  // 展开 / 收起删除历史（不影响菜单本身，不关下拉）
  const ht = e.target.closest('.lm-hist-toggle');
  if (ht) {
    histOpen = !histOpen;
    renderMenu();
    return;
  }
  const undo = e.target.closest('.lm-undo');
  if (undo) {
    const id = undo.dataset.undo;
    undo.disabled = true;
    const r = await api('/shared-lists/' + encodeURIComponent(id) + '/restore', { method: 'POST' });
    if (r.error) { undo.disabled = false; alert(r.error); return; }
    await refreshLists();
    return;
  }
  const del = e.target.closest('.lm-del');
  if (del) {
    const id = del.dataset.del;
    const target = sharedLists.find((l) => l.id === id);
    if (!confirm(`删除这份清单「${target ? target.fileName : ''}」？\n\n会放进下面的「删除历史记录」，最多保留 10 份，随时可以点「还原」拿回来。\n原有的分享文件和你自己的本地记录都不受影响。`)) return;
    const r = await api('/shared-lists/' + id, { method: 'DELETE' });
    if (r.error) { alert(r.error); return; }
    if (cur.kind === 'shared' && cur.id === id) switchTo({ kind: 'mine', id: '', name: '我的本地记录/拉黑博主列表' });
    await refreshLists();
    return;
  }
  const item = e.target.closest('.lm-item');
  if (!item) return;
  if (item.dataset.kind === 'mine') {
    switchTo({ kind: 'mine', id: '', name: '我的本地记录/拉黑博主列表' });
  } else if (item.dataset.kind === 'removed') {
    switchTo({ kind: 'removed', id: '', name: '我的移除记录列表' });
  } else if (item.dataset.id) {
    const l = sharedLists.find((x) => x.id === item.dataset.id);
    switchTo({ kind: 'shared', id: item.dataset.id, name: l ? l.fileName : '他人分享的列表' });
  }
});

document.addEventListener('click', (e) => {
  const wrap = document.querySelector('.list-switch');
  if (wrap && !wrap.contains(e.target)) closeMenu();
});

function updateTitle() {
  // 列表名只显示在筛选栏那个按钮上（原「所有列表」的位置），下面卡片顶部不再重复
  const nameEl = document.getElementById('btnListsName');
  if (nameEl) nameEl.textContent = cur.name;
  const btn = document.getElementById('btnLists');
  if (btn) btn.title = '当前：' + cur.name + '（点这里切换列表）';
  const bar = document.getElementById('bulkBar');
  bar.hidden = cur.kind !== 'shared';
  if (cur.kind !== 'shared') picked.clear();
  renderBulk();
}

function switchTo(next) {
  cur = next;
  picked.clear();
  updateTitle();
  renderMenu();
  closeMenu();
  loadList();
}

/* ---------------- 列表 ---------------- */
function buildParams() {
  const params = new URLSearchParams();
  const cat = document.getElementById('filterCat').value;
  const marks = document.getElementById('filterMarks').value;
  const q = document.getElementById('search').value;
  const sort = document.getElementById('sort').value;
  const fromVal = document.getElementById('fromTime').value;
  const toVal = document.getElementById('toTime').value;
  if (cat) params.set('category', cat);
  if (marks) params.set('marks', marks);
  if (q) params.set('q', q);
  // datetime-local 是「本地时间、精确到分钟」，转成毫秒时间戳；结束时间要包含整分钟
  if (fromVal) params.set('from', String(new Date(fromVal).getTime()));
  if (toVal) params.set('to', String(new Date(toVal).getTime() + 59999));
  params.set('sort', sort);
  return params;
}

function hasFilter() {
  return !!document.getElementById('filterCat').value
    || !!document.getElementById('filterMarks').value
    || !!document.getElementById('search').value
    || !!document.getElementById('fromTime').value
    || !!document.getElementById('toTime').value;
}

// 理由行：电脑悬停 / 单击、手机点击，都在站内浮窗里看全文
function bindReasonRow(row, c, canEdit) {
  if (!row) return;
  const editBtn = row.querySelector('.reason-edit');
  if (editBtn) {
    editBtn.onclick = (e) => { e.stopPropagation(); openReasonEditor(c); };
    editBtn.onmouseenter = (e) => { e.stopPropagation(); };
  }
  if (!c.reason) return;
  row.onclick = (e) => {
    e.stopPropagation();
    if (popPinned && popOwner === row) hideReason();
    else showReason(c, row, true);
  };
  row.onmouseenter = () => {
    if (popPinned) return;
    clearTimeout(popTimer);
    popTimer = setTimeout(() => showReason(c, row, false), 160);
  };
  row.onmouseleave = () => {
    clearTimeout(popTimer);
    if (popPinned) return;
    popTimer = setTimeout(() => { if (!pop.matches(':hover')) hideReason(); }, 260);
  };
}

function reasonRowHtml(c, canEdit) {
  if (c.reason) {
    return `<div class="reason-row" title="点击 / 悬停查看完整避雷理由">
        <span class="reason-key">避雷理由</span>
        <span class="reason-snippet">${escapeHtml(c.reason)}</span>
        <span class="reason-open">展开</span>
        ${canEdit ? '<button type="button" class="reason-edit">编辑</button>' : ''}
      </div>`;
  }
  return `<div class="reason-row empty-reason">
      <span class="reason-key">避雷理由</span>
      <span class="reason-snippet">未填写</span>
      ${canEdit ? '<button type="button" class="reason-edit">添加理由</button>' : ''}
    </div>`;
}

function staticChips(cats) {
  const list = Array.isArray(cats) ? cats : [];
  if (!list.length) return '';
  return `<div class="cat-edit readonly"><span class="cat-hint">分类：</span>${list
    .map((t) => `<span class="cat-chip on static">${escapeHtml(t)}</span>`).join('')}</div>`;
}

function renderMine(list) {
  const box = document.getElementById('list');
  list.forEach((c) => {
    const item = document.createElement('div');
    item.className = 'item';
    const mine = Array.isArray(c.categories) ? c.categories : [];
    const chips = categories.map((t) =>
      `<span class="cat-chip${mine.includes(t) ? ' on' : ''}" data-cat="${escapeAttr(t)}">${escapeHtml(t)}</span>`
    ).join('');
    item.innerHTML = `
      <div class="item-top">
        <div>
          <div class="nick">${escapeHtml(c.nickname)}</div>
          ${c.myMark && c.markedAt ? `<div class="meta added-time">加入清单的时间：${fmtTime(c.markedAt)}</div>` : ''}
        </div>
        <div class="count-badge">被标记 ${c.markCount} 次</div>
      </div>
      <div class="cat-edit" title="点一下标记分类，再点一下取消">
        <span class="cat-hint">分类：</span>${chips}
      </div>
      ${reasonRowHtml(c, true)}
      <div class="item-actions">
        <button class="btn mark">移出我的清单</button>
        ${(c.secUid && c.nickname && c.nickname !== '未命名博主') ? '' : `<button class="btn resolve">${c.secUid ? '解析博主昵称' : '解析成博主主页'}</button>`}
        <a class="btn link-btn" href="${escapeAttr(hrefOf(c))}" target="_blank" rel="noopener" ${hrefOf(c) ? '' : 'hidden'}>${c.secUid ? '博主主页链接' : '去抖音打开对应视频'}</a>
        ${c.secUid ? `<a class="btn app-btn" href="${escapeAttr(appOpenHref(c))}" rel="noopener">抖音APP内打开</a>` : ''}
        <span class="btn disabled" ${hrefOf(c) ? 'hidden' : ''}>这条没存链接，去抖音搜昵称</span>
      </div>
      <div class="visit-note" hidden></div>
      ${c.resolveState === 'failed' && c.resolveNote ? `<div class="resolve-note">上次解析没成功：${escapeHtml(c.resolveNote)}</div>` : ''}
      ${c.blockState ? `<div class="block-note block-${escapeHtml(c.blockState)}">${c.blockState === 'blocked' ? '已在抖音拉黑' : (c.blockState === 'muted' ? '已在抖音屏蔽' : '上次没拉黑成功')}${c.blockNote ? '：' + escapeHtml(c.blockNote) : ''}</div>` : ''}`;

    item.querySelectorAll('.cat-chip').forEach((chip) => {
      chip.onclick = async () => {
        if (chip.dataset.busy) return;
        chip.dataset.busy = '1';
        const cat = chip.dataset.cat;
        const on = chip.classList.contains('on');
        const r = await api('/categorize', {
          method: 'POST',
          body: JSON.stringify({ creatorId: c.id, category: cat, action: on ? 'remove' : 'add' }),
        });
        delete chip.dataset.busy;
        if (r.error) { alert(r.error); return; }
        chip.classList.toggle('on', !on);
        if (document.getElementById('filterCat').value) loadList();
      };
    });

    bindReasonRow(item.querySelector('.reason-row'), c, true);
    bindVisit(item, c);

    // 移出我的清单：这条立刻从列表消失，并留档到「我的移除记录列表」
    item.querySelector('.mark').onclick = async () => {
      await api('/mark', { method: 'POST', body: JSON.stringify({ creatorId: c.id, action: 'unmark' }) });
      await refreshLists();
      loadList();
    };
    const rb = item.querySelector('.resolve');
    if (rb) {
      rb.onclick = async () => {
        rb.disabled = true;
        rb.textContent = '解析中…（约 10 秒）';
        const r = await api('/resolve', { method: 'POST', body: JSON.stringify({ creatorId: c.id }) });
        if (r.error) alert(r.error);
        loadList();
      };
    }
    box.appendChild(item);
  });
}

// 他人分享的列表 / 本地改动副本：只读展示 + 勾选批量操作
function renderShared(list) {
  const box = document.getElementById('list');
  list.forEach((it) => {
    const item = document.createElement('div');
    item.className = 'item';
    const checked = picked.has(it.id) ? ' checked' : '';
    item.innerHTML = `
      <div class="item-top">
        <div class="nick-wrap">
          <input type="checkbox" class="pick-box" value="${escapeAttr(it.id)}"${checked} aria-label="选择这位博主" />
          <span class="nick">${escapeHtml(it.nickname)}</span>
        </div>
        <div class="count-badge">被标记 ${it.markCount || 0} 次</div>
      </div>
      ${staticChips(it.categories)}
      ${reasonRowHtml(it, false)}
      ${it.markedAt ? `<div class="meta">加入清单的时间：${fmtTime(it.markedAt)}</div>` : ''}
      <div class="item-actions">
        ${hrefOf(it) ? `<a class="btn link-btn" href="${escapeAttr(hrefOf(it))}" target="_blank" rel="noopener">博主主页链接</a>` : ''}
        ${it.secUid ? `<a class="btn app-btn" href="${escapeAttr(appOpenHref(it))}" rel="noopener">抖音APP内打开</a>` : ''}
      </div>
      <div class="visit-note" hidden></div>`;

    const box2 = item.querySelector('.pick-box');
    box2.onchange = () => {
      if (box2.checked) picked.add(it.id); else picked.delete(it.id);
      item.classList.toggle('item-picked', box2.checked);
      renderBulk();
    };
    item.classList.toggle('item-picked', box2.checked);
    bindReasonRow(item.querySelector('.reason-row'), it, false);
    bindVisit(item, it);
    box.appendChild(item);
  });
}

// 我的移除记录：留档 + 一键恢复
function renderRemoved(list) {
  const box = document.getElementById('list');
  list.forEach((it) => {
    const item = document.createElement('div');
    item.className = 'item';
    item.innerHTML = `
      <div class="item-top">
        <div>
          <div class="nick">${escapeHtml(it.nickname)}</div>
          ${it.markedAt ? `<div class="meta">加入清单的时间：${fmtTime(it.markedAt)}</div>` : ''}
          <div class="meta">移出清单的时间：${fmtTime(it.removedAt)}</div>
          <div class="meta">原所属清单：${escapeHtml(it.sourceListName || '我的本地记录/拉黑博主列表')}</div>
        </div>
        <div class="count-badge">被标记 ${it.markCount || 0} 次</div>
      </div>
      ${staticChips(it.categories)}
      ${reasonRowHtml(it, false)}
      <div class="item-actions">
        ${hrefOf(it) ? `<a class="btn link-btn" href="${escapeAttr(hrefOf(it))}" target="_blank" rel="noopener">博主主页链接</a>` : ''}
        ${it.secUid ? `<a class="btn app-btn" href="${escapeAttr(appOpenHref(it))}" rel="noopener">抖音APP内打开</a>` : ''}
        <button class="btn restore">恢复到原列表</button>
        <button class="btn danger delete-forever">彻底删除</button>
      </div>
      <div class="visit-note" hidden></div>`;

    bindReasonRow(item.querySelector('.reason-row'), it, false);
    bindVisit(item, it);
    item.querySelector('.restore').onclick = async () => {
      const r = await api('/restore', { method: 'POST', body: JSON.stringify({ recordId: it.recordId }) });
      if (r.error) { alert(r.error); return; }
      await refreshLists();
      loadList();
      if (r.note) alert(r.note);
      else if (cur.kind === 'removed' && r.target === 'shared') alert(`已放回「${r.listName}」这份清单。`);
    };
    item.querySelector('.delete-forever').onclick = async () => {
      const name = it.nickname || '这位博主';
      const fromShared = !!it.sourceListId;
      const tip = fromShared
        ? `彻底删除「${name}」这条移除记录？\n\n它来自别人分享的清单「${it.sourceListName}」，只删这条留档，你自己的博主档案和那份清单都不动，删完找不回来。\n\n只想留着它，点「取消」。`
        : `彻底删除「${name}」？\n\n站点里存的这条博主档案、分类、标记和移除记录都会一起删掉，删完就找不回来了（再想收录只能重新粘贴链接添加一遍）。\n\n如果你只是想让它留在移除记录里，点「取消」。`;
      if (!confirm(tip)) return;
      const r = await api('/removed/delete', { method: 'POST', body: JSON.stringify({ recordId: it.recordId }) });
      if (r.error) { alert(r.error); return; }
      await refreshLists();
      loadList();
    };
    box.appendChild(item);
  });
}

async function loadList() {
  const params = buildParams();
  const box = document.getElementById('list');
  box.innerHTML = '';
  hideReason();
  let list = [];
  let errText = '';

  if (cur.kind === 'mine') {
    const r = await api('/creators?' + params.toString());
    list = r.list || [];
    curItems = list;
    renderMine(list);
  } else if (cur.kind === 'removed') {
    const r = await api('/removed?' + params.toString());
    list = r.list || [];
    curItems = list;
    renderRemoved(list);
  } else {
    const r = await api('/shared-lists/' + encodeURIComponent(cur.id) + '?' + params.toString());
    if (r.error) { errText = r.error; curItems = []; }
    else { list = r.items || []; curItems = list; renderShared(list); }
  }

  document.getElementById('countTip').textContent = `共 ${list.length} 位`;
  const emptyEl = document.getElementById('empty');
  emptyEl.hidden = list.length > 0 || !!errText;
  // 是筛出来 0 条，还是本来就一条都没有，文案要分开，别让人以为清单空了
  emptyEl.textContent = errText || (hasFilter()
    ? '没有符合筛选条件的博主，放宽条件再试试。'
    : (cur.kind === 'mine'
      ? '暂无收录，粘贴上面的链接添加第一位博主。'
      : (cur.kind === 'removed' ? '还没有移出过博主。' : '这份清单是空的。')));
  renderBulk();
}

/* ---------------- 多选批量操作 ---------------- */
function renderBulk() {
  const bar = document.getElementById('bulkBar');
  if (!bar || cur.kind !== 'shared') return;
  document.getElementById('bulkCount').textContent = `已选 ${picked.size} 位`;
  const allOn = curItems.length > 0 && curItems.every((it) => picked.has(it.id));
  document.getElementById('bulkAll').textContent = allOn ? '取消全选' : '全选';
  document.getElementById('bulkAdd').disabled = picked.size === 0;
  document.getElementById('bulkDel').disabled = picked.size === 0;
}

document.getElementById('bulkAll').onclick = () => {
  const allOn = curItems.length > 0 && curItems.every((it) => picked.has(it.id));
  picked.clear();
  if (!allOn) curItems.forEach((it) => picked.add(it.id));
  document.querySelectorAll('.pick-box').forEach((b) => {
    b.checked = picked.has(b.value);
    const card = b.closest('.item');
    if (card) card.classList.toggle('item-picked', b.checked);
  });
  renderBulk();
};

document.getElementById('bulkClear').onclick = () => {
  picked.clear();
  document.querySelectorAll('.pick-box').forEach((b) => {
    b.checked = false;
    const card = b.closest('.item');
    if (card) card.classList.remove('item-picked');
  });
  renderBulk();
};

document.getElementById('bulkAdd').onclick = async () => {
  if (!picked.size) return;
  const btn = document.getElementById('bulkAdd');
  btn.disabled = true;
  const r = await api('/shared-lists/' + encodeURIComponent(cur.id) + '/to-mine', {
    method: 'POST',
    body: JSON.stringify({ itemIds: Array.from(picked) }),
  });
  btn.disabled = false;
  if (r.error) { alert(r.error); return; }
  const n = r.added;
  picked.clear();
  await refreshLists();
  loadList();
  alert(n > 0
    ? `已把 ${n} 位加入我的本地记录${r.total - n > 0 ? `（另外 ${r.total - n} 位本来就在我的记录里）` : ''}。`
    : '选的这几位本来就在我的本地记录里，没有重复添加。');
};

document.getElementById('bulkDel').onclick = async () => {
  if (!picked.size) return;
  const n = picked.size;
  if (!confirm(`从本列表删除选中的 ${n} 位？\n\n原分享的清单文件不会被改动，删除后会另存成「原文件名（本地改动）」这份新列表。\n删掉的这几位会进「我的移除记录」，想找回来点「恢复到原列表」就行。`)) return;
  const r = await api('/shared-lists/' + encodeURIComponent(cur.id) + '/remove-items', {
    method: 'POST',
    body: JSON.stringify({ itemIds: Array.from(picked) }),
  });
  if (r.error) { alert(r.error); return; }
  picked.clear();
  await refreshLists();
  cur = { kind: 'shared', id: r.listId, name: r.name };
  updateTitle();
  renderMenu();
  loadList();
};

/* ---------------- 新增博主 ---------------- */
document.getElementById('addForm').onsubmit = async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]');
  const old = btn.textContent;
  const body = {
    link: document.getElementById('link').value,
    categories: Array.from(selectedCats),
    reason: document.getElementById('reason').value,
  };
  btn.disabled = true;
  btn.textContent = '解析博主主页中…（约 10 秒）';
  try {
    const r = await api('/creators', { method: 'POST', body: JSON.stringify(body) });
    if (r.error) { alert(r.error); return; }
    if (r.creator && r.creator.resolveState === 'failed') {
      alert('已收录，但没解析出博主名字：' + (r.creator.resolveNote || '') + '\n可以点列表里那条的「解析博主昵称」重试。');
    }
    document.getElementById('addForm').reset();
    selectedCats.clear(); renderCatBox();
    document.getElementById('reasonCount').textContent = '0';
    if (cur.kind !== 'mine') cur = { kind: 'mine', id: '', name: '我的本地记录/拉黑博主列表' };
    await refreshLists();
    updateTitle(); renderMenu();
    loadList();
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
};

['filterCat', 'filterMarks', 'search', 'sort'].forEach((id) => {
  document.getElementById(id).oninput = loadList;
});
['fromTime', 'toTime'].forEach((id) => {
  document.getElementById(id).onchange = loadList;
});
document.getElementById('clearTime').onclick = () => {
  document.getElementById('fromTime').value = '';
  document.getElementById('toTime').value = '';
  loadList();
};
document.getElementById('reload').onclick = loadList;

// 理由字数计数（上限 100，与服务端同一口径）
const reasonEl = document.getElementById('reason');
const reasonCountEl = document.getElementById('reasonCount');
reasonEl.addEventListener('input', () => { reasonCountEl.textContent = String(reasonEl.value.length); });

/* ---------------- 我的抖音信息（默认折叠成一行） ---------------- */
const meNick = document.getElementById('meNick');
const meId = document.getElementById('meId');
const meHome = document.getElementById('meHome');
const meTip = document.getElementById('meTip');
const meBody = document.getElementById('meBody');
const meSummary = document.getElementById('meSummary');
const meToggle = document.getElementById('meToggle');

function renderMeSummary() {
  const nick = (meNick.value || '').trim();
  const id = (meId.value || '').trim();
  if (!nick && !id && !(meHome.value || '').trim()) {
    meSummary.textContent = '未填写（导出时文件名会用默认值）';
    meSummary.classList.add('empty');
    return;
  }
  meSummary.classList.remove('empty');
  meSummary.textContent = [nick || '未填昵称', id].filter(Boolean).join(' · ');
}

meToggle.onclick = () => {
  const open = meBody.hidden;
  meBody.hidden = !open;
  meToggle.textContent = open ? '收起' : '展开填写';
};

async function loadMe() {
  const r = await api('/me');
  const me = (r && r.me) || {};
  meNick.value = me.douyinNickname || '';
  meId.value = me.douyinId || '';
  meHome.value = me.douyinHome || '';
  renderMeSummary();
}

function meTipShow(text, bad) {
  meTip.textContent = text;
  meTip.style.color = bad ? '#d4380d' : '#52a852';
  clearTimeout(meTipShow._t);
  meTipShow._t = setTimeout(() => { meTip.textContent = ''; }, 3000);
}

document.getElementById('meSave').onclick = async () => {
  const btn = document.getElementById('meSave');
  btn.disabled = true;
  const r = await api('/me/profile', {
    method: 'POST',
    body: JSON.stringify({ douyinNickname: meNick.value, douyinId: meId.value, douyinHome: meHome.value }),
  });
  btn.disabled = false;
  if (r.error) { meTipShow(r.error, true); return; }
  meNick.value = r.me.douyinNickname || '';
  meId.value = r.me.douyinId || '';
  meHome.value = r.me.douyinHome || '';
  renderMeSummary();
  meTipShow('已保存');
};

/* ---------------- 导出清单（先选列表） ---------------- */
const exportMask = document.getElementById('exportMask');
const exportName = document.getElementById('exportName');
const exportCount = document.getElementById('exportCount');
const exportMenuEl = document.getElementById('exportMenu');
const exportSwitchEl = exportMenuEl.closest('.export-switch');
let exportPayload = null;
let exportPickedName = '';

// 下拉里放：我的本地记录 + 每份导入的清单（含「本地改动」副本）
function renderExportMenu() {
  const rows = [];
  rows.push(`<button type="button" class="lm-item" data-export-kind="mine">
      <span class="lm-file">我的本地记录/拉黑博主列表</span><span class="lm-n">${mineCount} 位</span></button>`);
  rows.push('<div class="lm-div">导入的清单（含本地改动副本）</div>');
  if (!sharedLists.length) {
    rows.push('<div class="lm-empty">还没有导入别人的清单，现在只能导出我自己的记录。</div>');
  }
  sharedLists.forEach((l) => {
    rows.push(`<button type="button" class="lm-item" data-export-id="${escapeAttr(l.id)}">
        <span class="lm-file">${escapeHtml(l.fileName)}</span>
        ${l.derived ? '<span class="lm-tag">本地改动</span>' : ''}
        <span class="lm-n">${l.count} 位</span>
      </button>`);
  });
  exportMenuEl.innerHTML = rows.join('');
}

function closeExportMenu() { exportMenuEl.hidden = true; }

async function openExport(listId = '') {
  const r = await api('/export' + (listId ? '?listId=' + encodeURIComponent(listId) : ''));
  if (r.error) { alert(r.error); return; }
  exportPayload = r;
  const stamp = stampBeijing(new Date());
  if (listId) {
    const base = String(r.listName || '导入的清单').replace(/\.json$/i, '');
    exportName.value = `${base}_${stamp}`;
    exportPickedName = r.listName || '';
    exportCount.textContent = `「${r.listName || ''}」共 ${(r.creators || []).length} 位`;
  } else {
    const nick = r.owner.nickname || '未填昵称';
    const did = r.owner.douyinId || '未填抖音号';
    exportName.value = `${nick}_${did}_${stamp}`;
    exportPickedName = '我的本地记录/拉黑博主列表';
    exportCount.textContent = `我的本地记录 共 ${(r.creators || []).length} 位`;
  }
  exportMask.hidden = false;
  setTimeout(() => { exportName.focus(); exportName.select(); }, 40);
}

function closeExport() { exportMask.hidden = true; exportPayload = null; }

document.getElementById('btnExport').onclick = (e) => {
  e.stopPropagation();
  if (exportMenuEl.hidden) { renderExportMenu(); exportMenuEl.hidden = false; }
  else closeExportMenu();
};
exportMenuEl.addEventListener('click', (e) => {
  e.stopPropagation();
  const item = e.target.closest('.lm-item');
  if (!item) return;
  closeExportMenu();
  openExport(item.dataset.exportId || '');
});
document.addEventListener('click', (e) => {
  if (exportSwitchEl && !exportSwitchEl.contains(e.target)) closeExportMenu();
});
document.getElementById('exportCancel').onclick = closeExport;
exportMask.addEventListener('click', (e) => { if (e.target === exportMask) closeExport(); });
document.getElementById('exportDo').onclick = () => {
  if (!exportPayload) return;
  let name = safeFileName(exportName.value)
    || `${safeFileName(exportPickedName || '拉黑清单')}_${stampBeijing(new Date())}`;
  if (!/\.json$/i.test(name)) name += '.json';
  const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  closeExport();
};

/* ---------------- 导入分享列表 ---------------- */
document.getElementById('btnImport').onclick = () => document.getElementById('importFile').click();
document.getElementById('importFile').onchange = async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (err) {
    alert('这个文件不是合法的 JSON，打不开。');
    e.target.value = '';
    return;
  }
  const r = await api('/import', { method: 'POST', body: JSON.stringify({ fileName: file.name, data }) });
  e.target.value = '';
  if (r.error) { alert(r.error); return; }
  await refreshLists();
  // 导入后直接切到这份清单，方便马上看、马上勾选
  switchTo({ kind: 'shared', id: r.listId, name: r.fileName });
  const dupTip = r.duplicates ? `\n其中 ${r.duplicates} 位和你已有记录重复，标记次数已 +1。` : '';
  alert(`已导入「${r.fileName}」，共 ${r.count} 位。${dupTip}`);
};

/* ---------------- 理由编辑弹窗 ---------------- */
const reMask = document.getElementById('reasonEditMask');
const reInput = document.getElementById('reInput');
const reCountEl = document.getElementById('reCount');
const reNameEl = document.getElementById('reName');
let editingCreator = null;

function openReasonEditor(c) {
  hideReason();
  editingCreator = c;
  reNameEl.textContent = c.nickname || '';
  reInput.value = c.reason || '';
  reCountEl.textContent = String(reInput.value.length);
  reMask.hidden = false;
  setTimeout(() => reInput.focus(), 30);
}

function closeReasonEditor() {
  reMask.hidden = true;
  editingCreator = null;
}

reInput.addEventListener('input', () => { reCountEl.textContent = String(reInput.value.length); });
document.getElementById('reCancel').onclick = closeReasonEditor;
// 删除理由：先把编辑框里的文字全清空，再点保存才真正落库（等于删除这条理由）
document.getElementById('reClear').onclick = () => {
  reInput.value = '';
  reCountEl.textContent = '0';
  reInput.focus();
};
reMask.addEventListener('click', (e) => { if (e.target === reMask) closeReasonEditor(); });
document.getElementById('reSave').onclick = async () => {
  if (!editingCreator) return;
  const btn = document.getElementById('reSave');
  btn.disabled = true;
  const r = await api('/reason', {
    method: 'POST',
    body: JSON.stringify({ creatorId: editingCreator.id, reason: reInput.value }),
  });
  btn.disabled = false;
  if (r.error) { alert(r.error); return; }
  closeReasonEditor();
  loadList();
};
// Ctrl / ⌘ + Enter 快速保存
reInput.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') document.getElementById('reSave').click();
});

/* ---------------- 避雷理由浮窗 ---------------- */
const pop = document.getElementById('reasonPop');
const popBody = document.getElementById('reasonPopBody');
const popName = document.getElementById('reasonPopName');
let popPinned = false;
let popOwner = null;
let popTimer = null;

function isNarrow() { return window.matchMedia('(max-width: 600px)').matches; }

// 桌面端贴在触发那一行下方；下方放不开就翻到上方。窄屏交给 CSS 做成底部卡片。
function placePop(anchor) {
  if (isNarrow()) {
    pop.style.left = ''; pop.style.top = ''; pop.style.width = '';
    return;
  }
  const r = anchor.getBoundingClientRect();
  const w = Math.min(420, window.innerWidth - 32);
  pop.style.width = w + 'px';
  const ph = pop.offsetHeight || 160;
  const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - w - 8));
  let top = r.bottom + 8;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 8);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}

function showReason(c, anchor, pinned) {
  popName.textContent = c.nickname || '';
  popBody.textContent = c.reason || '（这条没有填写避雷理由）';
  popOwner = anchor;
  pop.hidden = false;
  placePop(anchor);
  if (pinned) popPinned = true;
}

function hideReason() {
  if (pop.hidden) { popPinned = false; popOwner = null; return; }
  pop.hidden = true;
  popPinned = false;
  popOwner = null;
}

pop.addEventListener('mouseenter', () => clearTimeout(popTimer));
pop.addEventListener('mouseleave', () => {
  clearTimeout(popTimer);
  if (popPinned) return;
  popTimer = setTimeout(hideReason, 260);
});
document.getElementById('reasonPopClose').onclick = hideReason;
document.addEventListener('click', (e) => {
  if (pop.hidden) return;
  if (pop.contains(e.target)) return;
  if (popOwner && popOwner.contains(e.target)) return;
  hideReason();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!reMask.hidden) { closeReasonEditor(); return; }
  if (!exportMask.hidden) { closeExport(); return; }
  hideReason();
});
window.addEventListener('resize', () => {
  if (pop.hidden) return;
  if (popPinned && popOwner) placePop(popOwner); else hideReason();
});
window.addEventListener('scroll', () => {
  if (pop.hidden) return;
  if (popPinned && popOwner) placePop(popOwner); else hideReason();
}, true);

// 防火墙自检：只有真发现问题才在页面顶上顶一条红条，别平时也吓人
async function wireFirewallWarn() {
  const bar = document.getElementById('fwWarn');
  if (!bar) return;
  let r = null;
  try { r = await api('/net-check'); } catch (e) { return; }
  if (!r || !r.warn) return;
  document.getElementById('fwWarnText').textContent = r.warn;
  bar.hidden = false;
  document.getElementById('fwWarnClose').addEventListener('click', () => { bar.hidden = true; });
}

// 电脑版：把本机局域网地址显示出来，省得让人去开命令行查 ipconfig
async function wireLanCard() {
  const card = document.getElementById('lanCard');
  if (!card) return;
  let data = null;
  try { data = await api('/lan-addr'); } catch (e) { data = null; }
  const addrs = (data && data.addrs) || [];
  if (!addrs.length) return;                 // 单机版 / 没有可用网卡时保持隐藏

  const main = addrs[0];
  const addrEl = document.getElementById('lanAddr');
  addrEl.textContent = main.address + ':' + (data.port || 3000);
  card.hidden = false;

  const hint = document.getElementById('lanHint');
  const others = addrs.slice(1).map((a) => a.address + ':' + (data.port || 3000) + '（' + a.iface + '）');
  if (others.length) {
    hint.textContent += ' 本机还有这些地址：' + others.join('、') + '。哪个能连上就用哪个。';
  }

  const tip = document.getElementById('lanTip');
  document.getElementById('lanCopy').addEventListener('click', async () => {
    const text = addrEl.textContent.trim();
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (e) { ok = false; }
    if (!ok) {
      // http:// 页面里 navigator.clipboard 不可用，退回老办法
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
    }
    tip.textContent = ok ? '已复制' : '复制失败，手动选中复制吧';
    setTimeout(() => { tip.textContent = ''; }, 2500);
  });
}

// 批量解析：同步进来的记录里，没昵称或没主页的，打开页面就自动挨个跑一遍
let resolveTimer = null;

function paintResolve(s) {
  const btn = document.getElementById('btnResolveAll');
  const tip = document.getElementById('resolveTip');
  if (!btn || !tip) return;
  if (!s || s.unsupported) { btn.hidden = true; tip.textContent = ''; return; }
  btn.hidden = false;
  if (s.running) {
    btn.disabled = true;
    btn.textContent = '解析中…';
    tip.textContent = s.total ? `正在解析 ${s.done}/${s.total}：${s.current || ''}` : '正在解析…';
    return;
  }
  btn.disabled = false;
  btn.textContent = s.pending ? `自动解析未解析的博主（${s.pending}）` : '自动解析未解析的博主';
  if (s.done) {
    tip.textContent = `上次解析：成功 ${s.ok} 条，失败 ${s.failed} 条`
      + (s.failed ? `（${s.lastError || '多半是网络或抖音限流，可以再点一次重试'}）` : '，全部搞定');
  } else if (!s.pending) {
    tip.textContent = '清单里的博主都已经解析好了';
  } else {
    tip.textContent = '';
  }
}

async function pollResolve() {
  let s = null;
  try { s = await api('/resolve-status'); } catch (e) { resolveTimer = null; return; }
  paintResolve(s);
  if (s && s.running) { resolveTimer = setTimeout(pollResolve, 2000); return; }
  resolveTimer = null;
  if (s && s.total) await loadList();
}

async function startResolve() {
  if (resolveTimer) return;
  let s = null;
  try { s = await api('/resolve-pending', { method: 'POST' }); } catch (e) { return; }
  if (!s || s.unsupported) { paintResolve({ unsupported: true }); return; }
  if (s.error && !s.running) {
    const tip = document.getElementById('resolveTip');
    if (tip) tip.textContent = s.error;
    return;
  }
  paintResolve(s);
  if (s.running) pollResolve();
}

async function wireResolveAll() {
  const btn = document.getElementById('btnResolveAll');
  if (!btn) return;
  btn.addEventListener('click', () => { startResolve(); });
  let s = null;
  try { s = await api('/resolve-status'); } catch (e) { return; }
  if (!s || s.unsupported) { paintResolve({ unsupported: true }); return; }
  paintResolve(s);
  if (s.running) { pollResolve(); return; }
  // 打开页面就自动跑一次；10 分钟内不重复触发，免得刷几次页面就把抖音打麻烦
  if (s.pending > 0) {
    let last = 0;
    try { last = Number(sessionStorage.getItem('bl_auto_resolve_at') || 0); } catch (e) { last = 0; }
    if (Date.now() - last > 10 * 60 * 1000) {
      try { sessionStorage.setItem('bl_auto_resolve_at', String(Date.now())); } catch (e) { /* 忽略 */ }
      startResolve();
    }
  }
}

// ===== 一键拉黑：把「我的清单」交给电脑上的抖音拉黑管家，Edge 在后台逐条点 =====
let blockTimer = null;
let blockSince = 0;

function appendBlockLog(lines) {
  const el = document.getElementById('blockLog');
  if (!el || !lines || !lines.length) return;
  el.textContent = (el.textContent || '') + lines.join('\n') + '\n';
}

function fmtClock(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function paintBlockAlert(s) {
  const bar = document.getElementById('blockAlert');
  const txt = document.getElementById('blockAlertText');
  if (!bar || !txt) return;
  const cap = s && s.captcha;
  const lg = s && s.loginExpired;
  if (cap && cap.hit) {
    const n = cap.failed || cap.count || 0;
    txt.innerHTML = `<strong>${fmtClock(cap.at)} 撞上抖音图形验证码</strong>，静默模式没法手动过，已自动停下`
      + (n ? `（这一轮有 ${n} 条没做成）` : '')
      + '。取消勾选「后台静默」再点一次，浏览器会自己开出来，手动过完它接着往下跑。';
    bar.hidden = false;
    return;
  }
  if (lg && lg.hit) {
    txt.innerHTML = `<strong>${fmtClock(lg.at)} 抖音登录态失效</strong>，需要重新扫码一次。`
      + '取消勾选「后台静默」再点，在弹出的窗口里扫一下码就行。';
    bar.hidden = false;
    return;
  }
  bar.hidden = true;
  txt.textContent = '';
}

function paintBlock(s) {
  const btn = document.getElementById('btnBlockAll');
  const tip = document.getElementById('blockTip');
  const card = document.getElementById('blockLogCard');
  const stop = document.getElementById('btnBlockStop');
  const logEl = document.getElementById('blockLog');
  if (!btn || !s) return;
  if (s.running) {
    btn.disabled = true;
    btn.textContent = '正在拉黑…';
    if (stop) stop.hidden = false;
    if (card) card.hidden = false;
    const idx = s.total ? Math.min(s.done + 1, s.total) : 0;
    tip.textContent = s.total ? `第 ${idx}/${s.total} 条：${s.current || ''}` : '正在启动浏览器…';
  } else {
    btn.disabled = false;
    btn.textContent = '一键拉黑（自动）';
    if (stop) stop.hidden = true;
    if (s.finishedAt) {
      if (card) card.hidden = false;
      tip.textContent = `上次执行：成功 ${s.okCount} 条，失败 ${s.failCount} 条`
        + (s.failCount ? '（失败的可以再点一次重试）' : '');
    } else {
      tip.textContent = '';
    }
  }
  paintBlockAlert(s);
  if (s.lines && s.lines.length) appendBlockLog(s.lines);
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
}

async function pollBlock() {
  let s = null;
  try { s = await api('/blocker/status?since=' + blockSince); } catch (e) { blockTimer = null; return; }
  if (s && typeof s.next === 'number') blockSince = s.next;
  paintBlock(s);
  if (s && s.running) { blockTimer = setTimeout(pollBlock, 1500); return; }
  blockTimer = null;
  if (s && s.finishedAt) { try { await loadList(); } catch (e) { /* 忽略 */ } }
}

async function startBlock() {
  if (blockTimer) return;
  const cb = document.getElementById('blockHeadless');
  const headless = cb ? cb.checked : true;
  const tip = document.getElementById('blockTip');
  let r = null;
  try {
    r = await api('/blocker/start', { method: 'POST', body: JSON.stringify({ headless }) });
  } catch (e) {
    if (tip) tip.textContent = '连不上本地服务，确认站点是在电脑上跑的那份';
    return;
  }
  if (!r || r.ok === false) {
    if (tip) tip.textContent = (r && r.error) || '启动失败';
    return;
  }
  const logEl = document.getElementById('blockLog');
  if (logEl) logEl.textContent = '';
  const bar = document.getElementById('blockAlert');
  if (bar) bar.hidden = true;
  blockSince = typeof r.next === 'number' ? r.next : 0;
  paintBlock(r);
  if (r.running) pollBlock();
}

async function wireBlockAll() {
  const btn = document.getElementById('btnBlockAll');
  if (!btn) return;
  let cfg = null;
  try { cfg = await api('/blocker/config'); } catch (e) { return; }
  if (!cfg || cfg.unsupported || !cfg.ready) { btn.hidden = true; return; }
  btn.hidden = false;
  const wrap = document.getElementById('blockHeadlessWrap');
  if (wrap) wrap.hidden = false;
  const cb = document.getElementById('blockHeadless');
  if (cb) cb.checked = cfg.headless !== false;
  const hint = document.getElementById('blockCaptchaHint');
  if (hint) hint.hidden = false;
  const retry = document.getElementById('btnBlockRetryVisible');
  if (retry) {
    retry.addEventListener('click', () => {
      if (cb) cb.checked = false;
      startBlock();
    });
  }
  btn.addEventListener('click', () => { startBlock(); });
  const stop = document.getElementById('btnBlockStop');
  if (stop) {
    stop.addEventListener('click', async () => {
      try { await api('/blocker/stop', { method: 'POST' }); } catch (e) { /* 忽略 */ }
    });
  }
  let s = null;
  try { s = await api('/blocker/status?since=0'); } catch (e) { return; }
  if (s && typeof s.next === 'number') blockSince = s.next;
  paintBlock(s);
  if (s && s.running) pollBlock();
}

(async () => {
  await ensureGuest();
  await loadCategories();
  await loadMe();
  await refreshLists();
  updateTitle();
  await loadList();
  wireLanCard();
  wireFirewallWarn();
  wireResolveAll();
  wireBlockAll();
})();