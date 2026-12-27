/* 单机版本地接口层：把原来跑在 Node 里的 /api/* 全部搬到浏览器本地存储里。
   页面照样用 app.js，不改一行前端代码——这里直接接管 fetch('/api/...')。
   数据存在浏览器 localStorage，换浏览器 / 清缓存会丢，记得定期导出清单。 */
(function () {
  const KEY = 'bl_local_v1';
  const CATEGORIES = ['营销号', '一剪没', '带货博主', '官号推销', '搬运抄袭', '跟风硬吹', '其他'];
  const REASON_MAX = 100;
  const MARKS_RULES = {
    lt50: (n) => n < 50,
    lt200: (n) => n < 200,
    lt500: (n) => n < 500,
    lt1000: (n) => n < 1000,
    gt2000: (n) => n > 2000,
  };

  const empty = () => ({ me: { nickname: '', douyinId: '', home: '' }, creators: [], removed: [], shared: [] });
  let db = empty();
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw);
      db = { me: p.me || empty().me, creators: p.creators || [], removed: p.removed || [], shared: p.shared || [] };
    }
  } catch (e) { db = empty(); }

  // 有些浏览器打开本地文件时会禁用本地存储；先探一次，免得录了一堆才发现在存不下
  let storageOK = true;
  try {
    localStorage.setItem('bl_probe', '1');
    localStorage.removeItem('bl_probe');
  } catch (e) { storageOK = false; }
  if (!storageOK) {
    const warn = () => alert('这个浏览器不允许本地网页保存数据（可能是无痕模式或有安全限制）。\n换夸克 / Via / Chrome 打开这个文件就能正常保存。');
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(warn, 400));
    else setTimeout(warn, 400);
  }

  let saveFailed = false;
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(db));
    } catch (e) {
      if (!saveFailed) {
        saveFailed = true;
        alert('浏览器本地存储写入失败（可能是无痕模式或空间已满）。\n请先导出清单备份，再清理一下浏览器空间。');
      }
    }
  }

  const uid = (p) => p + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const cleanUrl = (u) => { const s = String(u || '').trim(); return /^https?:\/\//i.test(s) ? s.slice(0, 500) : ''; };
  const text = (v) => String(v == null ? '' : v);

  /* ---------- 链接解析（纯本地，不联网） ---------- */
  function parseCreatorLink(link) {
    const s = text(link).trim();
    let secUid = '', key = '', visitUrl = '';
    const userM = s.match(/douyin\.com\/user\/([^/?#&\s]+)/);
    if (userM) {
      secUid = userM[1];
      key = secUid;
      visitUrl = 'https://www.douyin.com/user/' + secUid;
    }
    if (!key) {
      const workM = s.match(/douyin\.com\/(?:video|note)\/(\d+)/);
      if (workM) {
        key = workM[1];
        visitUrl = 'https://www.douyin.com/' + (s.includes('/note/') ? 'note/' : 'video/') + workM[1];
      }
    }
    if (!key) {
      const shortM = s.match(/v\.douyin\.com\/([A-Za-z0-9_-]+)/);
      if (shortM) {
        key = shortM[1];
        visitUrl = 'https://v.douyin.com/' + shortM[1] + '/';
      }
    }
    if (!visitUrl) {
      const anyM = s.match(/https?:\/\/[^\s，。、；）)】"'<>]+/);
      if (anyM) visitUrl = anyM[0];
    }
    if (!key) key = s.replace(/^https?:\/\//, '').slice(0, 64);
    return { externalKey: key, secUid, rawLink: visitUrl };
  }

  function visitUrlOf(c) {
    if (c.secUid) return 'https://www.douyin.com/user/' + c.secUid;
    if (c.rawLink && /^https?:\/\//i.test(c.rawLink)) return c.rawLink;
    const k = c.externalKey || '';
    if (/^[A-Za-z0-9_-]{5,32}$/.test(k)) return 'https://v.douyin.com/' + k + '/';
    return '';
  }

  function linkKey(o) {
    const sec = text(o && o.secUid).trim();
    if (sec) return 'u:' + sec;
    const raw = text(o && (o.visitUrl || o.rawLink)).trim();
    const m = raw.match(/douyin\.com\/user\/([^/?#&\s]+)/);
    if (m) return 'u:' + m[1];
    if (raw) return 'l:' + raw.replace(/^https?:\/\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
    return '';
  }

  const nameKey = (s) => { const v = text(s).trim(); return (/^[0-9A-Za-z]/.test(v) ? '0' : '1') + v; };
  const cmpName = (a, b) => nameKey(a.nickname).localeCompare(nameKey(b.nickname), 'zh-Hans-CN');

  function queryList(list, sp, timeOf) {
    const cat = sp.get('category') || '';
    const marks = sp.get('marks') || '';
    const q = (sp.get('q') || '').trim().toLowerCase();
    const sort = sp.get('sort') || 'time_desc';
    const from = parseInt(sp.get('from') || '0', 10) || 0;
    const to = parseInt(sp.get('to') || '0', 10) || 0;

    let out = list;
    if (cat) out = out.filter((c) => (c.categories || []).includes(cat));
    if (marks && MARKS_RULES[marks]) out = out.filter((c) => MARKS_RULES[marks](c.markCount || 0));
    if (q) {
      out = out.filter((c) => text(c.nickname).toLowerCase().includes(q)
        || text(c.externalKey).toLowerCase().includes(q)
        || text(c.reason).toLowerCase().includes(q));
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
      default: arr.sort((a, b) => timeOf(b) - timeOf(a));
    }
    return arr;
  }

  /* ---------- 记录组装 ---------- */
  const markCountOf = (c) => (c.markedAt ? 1 : 0) + (Number(c.markBonus) || 0);

  function shapeCreator(c) {
    return {
      id: c.id,
      externalKey: c.externalKey || '',
      secUid: c.secUid || '',
      rawLink: c.rawLink || '',
      visitUrl: visitUrlOf(c),
      nickname: c.nickname,
      categories: (c.cats || []).slice(),
      reason: c.reason || '',
      status: c.status || 'active',
      resolveState: c.resolveState || '',
      resolveNote: c.resolveNote || '',
      createdAt: c.createdAt,
      markCount: markCountOf(c),
      myMark: !!c.markedAt,
      markedAt: c.markedAt || 0,
    };
  }

  const findCreator = (id) => db.creators.find((c) => c.id === id);
  const findCreatorByKey = (o) => {
    const k = linkKey(o);
    if (!k) return null;
    return db.creators.find((c) => linkKey(c) === k) || null;
  };
  function dropRemoved(creatorId) {
    db.removed = db.removed.filter((r) => r.creatorId !== creatorId);
  }
  function addCat(c, cat) {
    c.cats = c.cats || [];
    if (CATEGORIES.includes(cat) && !c.cats.includes(cat)) c.cats.push(cat);
  }

  /* ---------- 本地“解析”：只从链接里取 sec_uid / 分享文案里取昵称 ---------- */
  function localResolve(link, target) {
    const src = text(link) + ' ' + text(target);
    const p = parseCreatorLink(text(link).trim() || text(target));
    const nickInShare = (src.match(/【([^】]{1,40})的作品】/) || [])[1] || '';
    if (p.secUid) return { ok: true, secUid: p.secUid, nickname: nickInShare, note: '' };
    if (nickInShare) return { ok: true, secUid: '', nickname: nickInShare, note: '昵称取自分享文案' };
    return {
      ok: false,
      error: '单机版不联网，取不到昵称。请贴博主主页链接（含 douyin.com/user/… 那种），或直接用分享文案。',
    };
  }

  function applyResolved(c, r) {
    if (r.ok && r.secUid) {
      c.secUid = r.secUid;
      if ((!c.nickname || c.nickname === '未命名博主') && r.nickname) c.nickname = r.nickname.slice(0, 40);
      c.resolveState = 'ok';
      c.resolveNote = '';
      // 同一个 sec_uid 出现两条时合并成一条
      const twin = db.creators.find((x) => x !== c && x.secUid === r.secUid);
      if (twin) return mergeCreators(twin, c);
      return c;
    }
    if (r.ok && r.nickname) {
      if (!c.nickname || c.nickname === '未命名博主') c.nickname = r.nickname.slice(0, 40);
      c.resolveState = 'ok';
      c.resolveNote = r.note || '';
      return c;
    }
    c.resolveState = 'failed';
    c.resolveNote = text(r.error || '解析失败').slice(0, 200);
    return c;
  }

  function mergeCreators(keep, dup) {
    if (keep.markedAt && dup.markedAt) keep.markedAt = Math.min(keep.markedAt, dup.markedAt);
    else keep.markedAt = keep.markedAt || dup.markedAt;
    keep.markBonus = (Number(keep.markBonus) || 0) + (Number(dup.markBonus) || 0);
    (dup.cats || []).forEach((x) => addCat(keep, x));
    if (!keep.reason && dup.reason) keep.reason = dup.reason;
    if (!keep.rawLink && dup.rawLink) keep.rawLink = dup.rawLink;
    if (!keep.externalKey && dup.externalKey) keep.externalKey = dup.externalKey;
    db.creators = db.creators.filter((c) => c.id !== dup.id);
    return keep;
  }

  /* ---------- 路由 ---------- */
  function handle(path, method, body) {
    const [pathOnly, qs] = path.split('?');
    const sp = new URLSearchParams(qs || '');
    const parts = pathOnly.split('/').filter(Boolean); // e.g. ['shared-lists','s_1','to-mine']

    if (parts[0] === 'guest' && method === 'POST') {
      return { body: { token: 'local', user: { id: 'local', name: '本机' } } };
    }
    if (parts[0] === 'categories') return { body: { categories: CATEGORIES } };

    // 单机版拿不到本机网卡信息（浏览器没有这个能力），返回空数组让页面隐藏那张卡
    if (parts[0] === 'lan-addr') return { body: { port: 0, addrs: [] } };
    // 浏览器里查不了防火墙，单机版不需要这条提醒
    if (parts[0] === 'net-check') return { body: { firewallOn: false, ruleFound: true, checked: false, warn: '' } };
    // 手机上没有浏览器解析器，批量解析做不了：回一句实话，前端会把按钮藏起来
    if (parts[0] === 'resolve-status' || parts[0] === 'resolve-pending') {
      return { body: { unsupported: true, pending: 0, running: false, total: 0, done: 0, ok: 0, failed: 0 } };
    }
    if (parts[0] === 'resolve-stop') return { body: { ok: true, unsupported: true } };
    // 一键拉黑要本机有个能在后台点鼠标的电脑，手机单机版做不到：全部回 unsupported，前端藏按钮
    if (parts[0] === 'blocker') {
      return { body: { ok: true, unsupported: true, ready: false, running: false, lines: [], next: 0, total: 0, done: 0, ok: 0, fail: 0 } };
    }

    if (parts[0] === 'lists') {
      const alive = db.shared.filter((l) => !Number(l.deletedAt));
      const dead = db.shared.filter((l) => Number(l.deletedAt))
        .sort((a, b) => Number(b.deletedAt) - Number(a.deletedAt)).slice(0, 10);
      const shape = (l) => ({
        id: l.id, fileName: l.fileName, ownerNickname: l.owner.nickname || '',
        ownerDouyinId: l.owner.douyinId || '', exportedAt: l.exportedAt || 0,
        importedAt: l.importedAt, count: l.items.length, derived: !!l.derived, parentId: l.parentId || '',
        deletedAt: Number(l.deletedAt) || 0,
      });
      return {
        body: {
          mine: db.creators.filter((c) => c.markedAt && c.status !== 'removed').length,
          removed: db.removed.length,
          shared: alive.map(shape),
          deleted: dead.map(shape),
        },
      };
    }

    if (parts[0] === 'creators' && method === 'GET') {
      const rows = db.creators.filter((c) => c.markedAt && c.status !== 'removed').map(shapeCreator);
      const list = queryList(rows, sp, (c) => c.markedAt || c.createdAt || 0);
      return { body: { list, total: list.length, sort: sp.get('sort') || 'time_desc' } };
    }

    if (parts[0] === 'creators' && method === 'POST') {
      const link = text(body.link).trim();
      const nickname = text(body.nickname).trim();
      const reason = text(body.reason);
      if (!link && !nickname) return { status: 400, body: { error: '链接或昵称至少填写一项' } };
      if (reason.length > REASON_MAX) return { status: 400, body: { error: '避雷理由最多 ' + REASON_MAX + ' 字' } };

      const parsed = parseCreatorLink(link);
      const cats = Array.isArray(body.categories) ? body.categories.filter((c) => CATEGORIES.includes(c)) : [];
      const nickInShare = (link.match(/【([^】]{1,40})的作品】/) || [])[1] || '';
      const inputNick = nickname || nickInShare;

      let row = db.creators.find((c) => (parsed.externalKey && c.externalKey === parsed.externalKey))
        || (parsed.secUid ? db.creators.find((c) => c.secUid === parsed.secUid) : null);

      if (!row) {
        row = {
          id: uid('c'), externalKey: parsed.externalKey || '', secUid: parsed.secUid || '',
          rawLink: parsed.rawLink || '', nickname: (inputNick || '未命名博主').slice(0, 40),
          reason: reason.slice(0, REASON_MAX), status: 'active', resolveState: '', resolveNote: '',
          markBonus: 0, createdAt: Date.now(), markedAt: Date.now(), cats: [],
        };
        db.creators.push(row);
      } else {
        if (nickname) row.nickname = nickname.slice(0, 40);
        if (reason) row.reason = reason.slice(0, REASON_MAX);
        row.markedAt = row.markedAt || Date.now();
      }
      cats.forEach((c) => addCat(row, c));
      dropRemoved(row.id);

      if (link && (!row.secUid || !row.nickname || row.nickname === '未命名博主')) {
        applyResolved(row, localResolve(link, parsed.rawLink || link));
      }
      save();
      return { body: { creator: shapeCreator(row) } };
    }

    if (parts[0] === 'resolve' && method === 'POST') {
      const c = findCreator(body.creatorId);
      if (!c) return { status: 404, body: { error: '博主不存在' } };
      const target = c.secUid ? 'https://www.douyin.com/user/' + c.secUid : (c.rawLink || '');
      const r = localResolve(c.rawLink || target, target);
      if (!r.ok) {
        // 单机版拿不到昵称时，让用户自己填一个，也算把这条救回来
        const typed = window.prompt('单机版不联网取不到昵称。\n直接输入这位博主的昵称（留空则放弃）：', c.nickname && c.nickname !== '未命名博主' ? c.nickname : '');
        if (typed && typed.trim()) {
          c.nickname = typed.trim().slice(0, 40);
          c.resolveState = 'ok';
          c.resolveNote = '昵称手动填写';
          save();
          return { body: { creator: shapeCreator(c) } };
        }
        c.resolveState = 'failed';
        c.resolveNote = r.error.slice(0, 200);
        save();
        return { body: { creator: shapeCreator(c) } };
      }
      applyResolved(c, r);
      save();
      return { body: { creator: shapeCreator(c) } };
    }

    if (parts[0] === 'mark' && method === 'POST') {
      const c = findCreator(body.creatorId);
      if (!c) return { status: 404, body: { error: '博主不存在' } };
      if (body.action === 'unmark') {
        if (!db.removed.some((r) => r.creatorId === c.id)) {
          db.removed.push({
            id: uid('rr'), creatorId: c.id, nickname: c.nickname, secUid: c.secUid || '',
            externalKey: c.externalKey || '', visitUrl: visitUrlOf(c), categories: (c.cats || []).slice(),
            reason: c.reason || '', markedAt: c.markedAt || 0, removedAt: Date.now(),
            sourceListId: '', sourceListName: '我的本地记录/拉黑博主列表',
          });
        }
        c.markedAt = 0;
      } else {
        c.markedAt = Date.now();
        if (body.reason && !c.reason) c.reason = text(body.reason).slice(0, REASON_MAX);
        dropRemoved(c.id);
      }
      save();
      return { body: { markCount: markCountOf(c), myMark: body.action !== 'unmark' } };
    }

    if (parts[0] === 'categorize' && method === 'POST') {
      const cat = body.category;
      if (!CATEGORIES.includes(cat)) return { status: 400, body: { error: '分类不存在' } };
      const c = findCreator(body.creatorId);
      if (!c) return { status: 404, body: { error: '博主不存在' } };
      c.cats = c.cats || [];
      if (body.action === 'remove') c.cats = c.cats.filter((x) => x !== cat);
      else if (!c.cats.includes(cat)) c.cats.push(cat);
      save();
      return { body: { creator: shapeCreator(c) } };
    }

    if (parts[0] === 'reason' && method === 'POST') {
      const c = findCreator(body.creatorId);
      if (!c) return { status: 404, body: { error: '博主不存在' } };
      const t = text(body.reason).replace(/\r\n/g, '\n').trim();
      if (t.length > REASON_MAX) return { status: 400, body: { error: '避雷理由最多 ' + REASON_MAX + ' 字' } };
      c.reason = t;
      save();
      return { body: { creator: shapeCreator(c) } };
    }

    if (parts[0] === 'removed' && method === 'GET') {
      const rows = db.removed.map((r) => {
        const c = r.creatorId ? findCreator(r.creatorId) : null;
        return {
          id: r.id, recordId: r.id, creatorId: r.creatorId || '',
          nickname: r.nickname || '未命名博主', secUid: r.secUid || '',
          externalKey: r.externalKey || '', visitUrl: r.visitUrl || '',
          categories: r.categories || [], reason: r.reason || '',
          markedAt: r.markedAt || 0, removedAt: r.removedAt, markCount: c ? markCountOf(c) : 0,
          sourceListId: r.sourceListId || '', sourceListName: r.sourceListName || '我的本地记录/拉黑博主列表',
        };
      });
      const list = queryList(rows, sp, (c) => c.removedAt || 0);
      return { body: { list, total: list.length } };
    }

    if (parts[0] === 'restore' && method === 'POST') {
      const rec = db.removed.find((r) => r.id === body.recordId);
      if (!rec) return { status: 404, body: { error: '移除记录不存在' } };

      // 从别人分享的清单里删掉的：放回那份清单（清单被删过就一起还原）
      if (rec.sourceListId) {
        const list = db.shared.find((l) => l.id === rec.sourceListId);
        if (list) {
          const wasDeleted = !!Number(list.deletedAt);
          list.items.push({
            id: uid('si'), nickname: rec.nickname || '未命名博主', secUid: rec.secUid || '',
            externalKey: rec.externalKey || '', visitUrl: rec.visitUrl || '',
            categories: (rec.categories || []).slice(), reason: rec.reason || '',
            markedAt: rec.markedAt || 0, markCount: 1,
          });
          list.deletedAt = 0;
          db.removed = db.removed.filter((r) => r.id !== rec.id);
          save();
          return { body: { target: 'shared', listId: list.id, listName: list.fileName, listWasDeleted: wasDeleted } };
        }
        // 原清单已经清掉了：退回我的本地记录
        let c = rec.creatorId ? findCreator(rec.creatorId) : null;
        if (!c) {
          c = {
            id: uid('c'), externalKey: rec.externalKey || '', secUid: rec.secUid || '',
            rawLink: rec.visitUrl || '', nickname: text(rec.nickname || '未命名博主').slice(0, 40),
            reason: text(rec.reason).slice(0, REASON_MAX), status: 'active', resolveState: '',
            resolveNote: '', markBonus: 0, createdAt: Date.now(), markedAt: 0, cats: [],
          };
          db.creators.push(c);
        }
        (rec.categories || []).forEach((x) => addCat(c, x));
        c.markedAt = Date.now();
        db.removed = db.removed.filter((r) => r.id !== rec.id);
        save();
        return {
          body: {
            target: 'mine', listName: rec.sourceListName || '',
            note: `原清单「${rec.sourceListName || '未知'}」已经不在列表里了，这条给你放回「我的本地记录」了。`,
          },
        };
      }

      const c = findCreator(rec.creatorId) || (() => {
        const fresh = {
          id: uid('c'), externalKey: rec.externalKey || '', secUid: rec.secUid || '',
          rawLink: rec.visitUrl || '', nickname: text(rec.nickname || '未命名博主').slice(0, 40),
          reason: text(rec.reason).slice(0, REASON_MAX), status: 'active', resolveState: '',
          resolveNote: '', markBonus: 0, createdAt: Date.now(), markedAt: 0, cats: [],
        };
        db.creators.push(fresh);
        return fresh;
      })();
      c.markedAt = Date.now();
      db.removed = db.removed.filter((r) => r.id !== rec.id);
      save();
      const srcName = text(rec.sourceListName || '');
      return {
        body: {
          target: 'mine', listName: srcName,
          note: srcName && srcName.indexOf('我的本地记录') !== 0
            ? `原清单「${srcName}」已经不在列表里了，这条给你放回「我的本地记录」了。`
            : '',
          creator: shapeCreator(c),
        },
      };
    }

    // 彻底删除：连博主档案一起删（分类等信息都在档案里），移除留档一并清掉
    if (parts[0] === 'removed' && parts[1] === 'delete' && method === 'POST') {
      const rec = db.removed.find((r) => r.id === body.recordId);
      if (!rec) return { status: 404, body: { error: '移除记录不存在' } };
      // 来自别人分享清单的：只清这条留档，不动我的档案
      if (rec.sourceListId) {
        db.removed = db.removed.filter((r) => r.id !== rec.id);
        save();
        return { body: { ok: true, creatorId: '', nickname: rec.nickname || '', sharedOnly: true } };
      }
      const cid = rec.creatorId || '';
      if (cid) {
        db.creators = db.creators.filter((c) => c.id !== cid);
        db.removed = db.removed.filter((r) => r.creatorId !== cid);
      }
      db.removed = db.removed.filter((r) => r.id !== rec.id);
      save();
      return { body: { ok: true, creatorId: cid, nickname: rec.nickname || '' } };
    }

    if (parts[0] === 'shared-lists') {
      const listId = parts[1] || '';

      if (method === 'POST' && listId && parts[2] === 'to-mine') {
        const list = db.shared.find((l) => l.id === listId);
        if (!list) return { status: 404, body: { error: '清单不存在' } };
        const ids = Array.isArray(body.itemIds) ? body.itemIds.map(String) : [];
        if (!ids.length) return { status: 400, body: { error: '先选择要加入的博主' } };
        const picked = list.items.filter((it) => ids.includes(it.id));
        let added = 0;
        picked.forEach((it) => {
          let c = (it.secUid && db.creators.find((x) => x.secUid === it.secUid))
            || (it.visitUrl && db.creators.find((x) => x.rawLink === it.visitUrl))
            || (it.externalKey && db.creators.find((x) => x.externalKey === it.externalKey))
            || null;
          if (!c) {
            c = {
              id: uid('c'), externalKey: it.externalKey || '', secUid: it.secUid || '',
              rawLink: it.visitUrl || '', nickname: text(it.nickname || '未命名博主').slice(0, 40),
              reason: text(it.reason).slice(0, REASON_MAX), status: 'active', resolveState: '',
              resolveNote: '', markBonus: 0, createdAt: Date.now(), markedAt: 0, cats: [],
            };
            db.creators.push(c);
          } else if (!c.reason && it.reason) {
            c.reason = text(it.reason).slice(0, REASON_MAX);
          }
          (it.categories || []).forEach((x) => addCat(c, x));
          if (!c.markedAt) { c.markedAt = Date.now(); added++; }
          dropRemoved(c.id);
        });
        save();
        return { body: { added, total: picked.length } };
      }

      if (method === 'POST' && listId && parts[2] === 'remove-items') {
        const list = db.shared.find((l) => l.id === listId);
        if (!list) return { status: 404, body: { error: '清单不存在' } };
        const ids = Array.isArray(body.itemIds) ? body.itemIds.map(String) : [];
        if (!ids.length) return { status: 400, body: { error: '先选择要删除的博主' } };
        const keep = list.items.filter((it) => !ids.includes(it.id));
        const dropped = list.items.filter((it) => ids.includes(it.id));
        if (keep.length === list.items.length) return { status: 400, body: { error: '选中的条目不在本列表里' } };

        let target = list;
        if (!list.derived) {
          const base = text(list.originName || list.fileName || '分享的清单').replace(/\.json$/i, '');
          const newName = base + '（本地改动）';
          target = {
            id: uid('s'), fileName: newName, owner: list.owner, exportedAt: list.exportedAt || 0,
            importedAt: Date.now(), derived: true, parentId: list.id, originName: base,
            items: keep.map((it) => Object.assign({}, it)),
          };
          db.shared.unshift(target);
        } else {
          list.items = keep;
        }

        // 删掉的每条进「我的移除记录」，记下来源清单，供「恢复到原列表」用
        dropped.forEach((it) => {
          const existing = it.secUid
            ? db.removed.find((r) => r.secUid === it.secUid)
            : (it.externalKey ? db.removed.find((r) => r.externalKey === it.externalKey) : null);
          if (existing) {
            existing.sourceListId = target.id;
            existing.sourceListName = target.fileName;
            existing.removedAt = Date.now();
            return;
          }
          const local = (it.secUid && db.creators.find((c) => c.secUid === it.secUid))
            || (it.externalKey && db.creators.find((c) => c.externalKey === it.externalKey))
            || (it.visitUrl && db.creators.find((c) => c.rawLink === it.visitUrl)) || null;
          db.removed.push({
            id: uid('rr'), creatorId: local ? local.id : '', nickname: it.nickname || '未命名博主',
            secUid: it.secUid || '', externalKey: it.externalKey || '', visitUrl: it.visitUrl || '',
            categories: (it.categories || []).slice(), reason: it.reason || '',
            markedAt: it.markedAt || 0, removedAt: Date.now(),
            sourceListId: target.id, sourceListName: target.fileName,
          });
        });
        save();
        return { body: { listId: target.id, name: target.fileName, created: target !== list, removed: dropped.length } };
      }

      if (method === 'GET' && !listId) {
        return {
          body: {
            lists: db.shared.filter((l) => !Number(l.deletedAt)).map((l) => ({
              id: l.id, fileName: l.fileName, ownerNickname: l.owner.nickname || '',
              ownerDouyinId: l.owner.douyinId || '', ownerHome: l.owner.home || '',
              exportedAt: l.exportedAt || 0, importedAt: l.importedAt, count: l.items.length,
              derived: !!l.derived, parentId: l.parentId || '',
            })),
          },
        };
      }

      if (method === 'GET' && listId) {
        const l = db.shared.find((x) => x.id === listId);
        if (!l) return { status: 404, body: { error: '清单不存在' } };
        if (Number(l.deletedAt)) return { status: 404, body: { error: '这份清单在删除历史里，先还原再打开' } };
        const items = l.items.map((it) => ({
          id: it.id, nickname: it.nickname, secUid: it.secUid || '', externalKey: it.externalKey || '',
          visitUrl: it.visitUrl || '', categories: it.categories || [], reason: it.reason || '',
          markedAt: it.markedAt || 0, markCount: Number(it.markCount) || 0,
        }));
        const filtered = queryList(items, sp, (c) => c.markedAt || l.importedAt);
        return {
          body: {
            list: {
              id: l.id, fileName: l.fileName, ownerNickname: l.owner.nickname || '',
              ownerDouyinId: l.owner.douyinId || '', ownerHome: l.owner.home || '',
              exportedAt: l.exportedAt || 0, importedAt: l.importedAt, count: l.items.length,
              derived: !!l.derived, parentId: l.parentId || '',
            },
            total: filtered.length,
            items: filtered,
          },
        };
      }

      if ((method === 'DELETE' || method === 'POST') && listId) {
        const l = db.shared.find((x) => x.id === listId);
        if (!l) return { status: 404, body: { error: '清单不存在' } };
        // 还原一份删掉的清单
        if (parts[2] === 'restore') {
          l.deletedAt = 0;
          l.importedAt = Date.now();
          save();
          return { body: { restored: true, listId, name: l.fileName } };
        }
        if (method === 'POST' && parts[2] !== 'delete') return { status: 404, body: { error: '接口不存在' } };
        // 软删除：条目留着，进删除历史，最多 10 份
        l.deletedAt = Date.now();
        const dead = db.shared.filter((x) => Number(x.deletedAt))
          .sort((a, b) => Number(b.deletedAt) - Number(a.deletedAt));
        dead.slice(10).forEach((x) => { db.shared = db.shared.filter((y) => y.id !== x.id); });
        // 归档里指向已不存在清单的来源 id 清掉，名字留着
        db.removed.forEach((r) => {
          if (r.sourceListId && !db.shared.some((x) => x.id === r.sourceListId)) r.sourceListId = '';
        });
        save();
        return { body: { deleted: true, listId, name: l.fileName } };
      }
    }

    if (parts[0] === 'me' && method === 'GET') {
      return { body: { me: { id: 'local', name: '本机', douyinNickname: db.me.nickname || '', douyinId: db.me.douyinId || '', douyinHome: db.me.home || '' } } };
    }
    if (parts[0] === 'me' && parts[1] === 'profile' && method === 'POST') {
      const nick = text(body.douyinNickname).trim().slice(0, 30);
      const douyinId = text(body.douyinId).trim().slice(0, 40);
      let home = text(body.douyinHome).trim().slice(0, 500);
      if (home && !/^https?:\/\//i.test(home)) home = 'https://' + home;
      if (home && !/douyin\.com\/user\//i.test(home)) {
        return { status: 400, body: { error: '主页链接要形如 https://www.douyin.com/user/MS4w...' } };
      }
      db.me = { nickname: nick, douyinId: douyinId, home: home };
      save();
      return { body: { me: { id: 'local', name: '本机', douyinNickname: nick, douyinId, douyinHome: home } } };
    }

    if (parts[0] === 'export' && method === 'GET') {
      const listId = sp.get('listId') || '';
      if (listId) {
        const l = db.shared.find((x) => x.id === listId);
        if (!l) return { status: 404, body: { error: '清单不存在' } };
        if (Number(l.deletedAt)) return { status: 400, body: { error: '这份清单在删除历史里，先还原再导出' } };
        return {
          body: {
            app: 'douyin-blocklist',
            version: 2,
            exportedAt: Date.now(),
            listName: l.fileName,
            owner: { nickname: l.owner.nickname || '', douyinId: l.owner.douyinId || '', home: l.owner.home || '' },
            count: l.items.length,
            creators: l.items.map((it) => ({
              nickname: it.nickname, secUid: it.secUid || '', externalKey: it.externalKey || '',
              visitUrl: it.visitUrl || '', categories: (it.categories || []).slice(), reason: it.reason || '',
              markCount: Number(it.markCount) || 1, markedAt: it.markedAt || 0,
            })),
          },
        };
      }
      const rows = db.creators.filter((c) => c.markedAt && c.status !== 'removed')
        .sort((a, b) => (b.markedAt || 0) - (a.markedAt || 0));
      return {
        body: {
          app: 'douyin-blocklist',
          version: 2,
          exportedAt: Date.now(),
          owner: { nickname: db.me.nickname || '', douyinId: db.me.douyinId || '', home: db.me.home || '' },
          count: rows.length,
          creators: rows.map((c) => ({
            nickname: c.nickname, secUid: c.secUid || '', externalKey: c.externalKey || '',
            visitUrl: visitUrlOf(c), categories: (c.cats || []).slice(), reason: c.reason || '',
            markCount: markCountOf(c), markedAt: c.markedAt || 0,
          })),
        },
      };
    }

    if (parts[0] === 'import' && method === 'POST') {
      const fileName = (text(body.fileName).trim() || '分享的清单.json').slice(0, 120);
      const src = body.data && typeof body.data === 'object' ? body.data : (body || {});
      const creatorsIn = Array.isArray(src) ? src : (Array.isArray(src.creators) ? src.creators : null);
      if (!creatorsIn) return { status: 400, body: { error: '文件里没有 creators 列表，可能不是本站导出的清单' } };
      if (creatorsIn.length > 1000) return { status: 400, body: { error: '单个清单最多 1000 条' } };

      const owner = src.owner || {};
      const localMap = new Map();
      db.creators.filter((c) => c.status !== 'removed').forEach((c) => {
        const k = linkKey(c);
        if (k) localMap.set(k, c);
      });
      const sharedMap = new Map();
      db.shared.filter((l) => !Number(l.deletedAt)).forEach((l) => l.items.forEach((it) => {
        const k = linkKey(it);
        if (!k) return;
        sharedMap.set(k, Math.max(Number(it.markCount) || 0, sharedMap.get(k) || 0));
      }));

      const list = {
        id: uid('s'), fileName, owner: {
          nickname: text(owner.nickname).slice(0, 30), douyinId: text(owner.douyinId).slice(0, 40),
          home: cleanUrl(owner.home),
        },
        exportedAt: Number(src.exportedAt) || 0, importedAt: Date.now(), derived: false,
        parentId: '', originName: fileName, items: [],
      };
      let duplicates = 0;
      creatorsIn.forEach((it) => {
        const cats = Array.isArray(it && it.categories) ? it.categories.filter((c) => CATEGORIES.includes(c)) : [];
        const item = {
          id: uid('si'), nickname: text(it && it.nickname || '未命名博主').slice(0, 40),
          secUid: text(it && it.secUid).slice(0, 200), externalKey: text(it && it.externalKey).slice(0, 120),
          visitUrl: cleanUrl(it && it.visitUrl), categories: cats,
          reason: text(it && it.reason).slice(0, REASON_MAX), markedAt: Number(it && it.markedAt) || 0,
          markCount: Math.max(1, Number(it && it.markCount) || 0),
        };
        const key = linkKey(item);
        let dup = false;
        if (key) {
          const local = localMap.get(key);
          if (local) {
            local.markBonus = (Number(local.markBonus) || 0) + 1;
            item.markCount = Math.max(item.markCount, markCountOf(local));
            dup = true;
          }
          const prev = sharedMap.get(key) || 0;
          if (prev) { item.markCount = Math.max(item.markCount, prev + 1); dup = true; }
        }
        if (dup) duplicates++;
        list.items.push(item);
      });
      db.shared.unshift(list);
      save();
      return { body: { listId: list.id, count: creatorsIn.length, fileName, duplicates } };
    }

    return { status: 404, body: { error: '接口不存在' } };
  }

  /* ---------- 局域网同步：和电脑上的站点双向互补 ---------- */
  const SYNC_KEY = 'bl_sync_addr';
  const identity = (o) => linkKey(o) || ('n:' + text(o && o.nickname).trim());

  // 本机现有的两份清单，打包成可以发给电脑的格式
  function snapshot() {
    return {
      creators: db.creators.filter((c) => c.markedAt && c.status !== 'removed').map((c) => ({
        nickname: c.nickname, secUid: c.secUid || '', externalKey: c.externalKey || '',
        visitUrl: visitUrlOf(c), categories: (c.cats || []).slice(), reason: c.reason || '',
        markedAt: c.markedAt || 0, markCount: markCountOf(c),
      })),
      removed: db.removed.map((r) => ({
        nickname: r.nickname, secUid: r.secUid || '', externalKey: r.externalKey || '',
        visitUrl: r.visitUrl || '', categories: (r.categories || []).slice(), reason: r.reason || '',
        markedAt: r.markedAt || 0, removedAt: r.removedAt || 0,
      })),
    };
  }

  // 把电脑那份并进来：只补本机没有的，加入时间用电脑那边的
  function mergePeer(peer) {
    const have = new Set();
    db.creators.forEach((c) => { if (c.markedAt) have.add(identity(c)); });
    db.removed.forEach((r) => have.add(identity(r)));
    let addedMine = 0, addedRemoved = 0, skipped = 0;

    (Array.isArray(peer.creators) ? peer.creators : []).forEach((it) => {
      if (!it) return;
      const k = identity(it);
      if (have.has(k)) { skipped++; return; }
      const at = Number(it.markedAt) || Date.now();
      db.creators.push({
        id: uid('c'),
        externalKey: text(it.externalKey).slice(0, 120),
        secUid: text(it.secUid).slice(0, 200),
        rawLink: cleanUrl(it.visitUrl),
        nickname: text(it.nickname || '未命名博主').slice(0, 40),
        reason: text(it.reason).slice(0, REASON_MAX),
        status: 'active',
        resolveState: 'ok',
        resolveNote: '来自电脑同步',
        markBonus: Math.max(0, (Number(it.markCount) || 1) - 1),
        createdAt: at,
        markedAt: at,
        cats: Array.isArray(it.categories) ? it.categories.filter((x) => CATEGORIES.includes(x)) : [],
      });
      have.add(k);
      addedMine++;
    });

    (Array.isArray(peer.removed) ? peer.removed : []).forEach((it) => {
      if (!it) return;
      const k = identity(it);
      if (have.has(k)) { skipped++; return; }
      db.removed.push({
        id: uid('rr'),
        creatorId: '',
        nickname: text(it.nickname || '未命名博主').slice(0, 40),
        secUid: text(it.secUid).slice(0, 200),
        externalKey: text(it.externalKey).slice(0, 120),
        visitUrl: cleanUrl(it.visitUrl),
        categories: Array.isArray(it.categories) ? it.categories.filter((x) => CATEGORIES.includes(x)) : [],
        reason: text(it.reason).slice(0, REASON_MAX),
        markedAt: Number(it.markedAt) || 0,
        removedAt: Number(it.removedAt) || Date.now(),
      });
      have.add(k);
      addedRemoved++;
    });

    save();
    return { addedMine, addedRemoved, skipped };
  }

  async function syncWithPeer(addr) {
    const base = (/^https?:\/\//i.test(addr) ? addr : 'http://' + addr).replace(/\/+$/, '');
    const res = await fetch(base + '/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshot()),
    });
    if (!res.ok) throw new Error('电脑端返回 HTTP ' + res.status);
    const data = await res.json();
    if (data && data.error) throw new Error(data.error);
    const local = mergePeer(data || {});
    return { server: data || {}, local };
  }

  function wireSyncUI() {
    const card = document.getElementById('syncCard');
    if (!card) return;
    card.hidden = false;
    const inp = document.getElementById('syncAddr');
    const btn = document.getElementById('syncBtn');
    const msg = document.getElementById('syncMsg');
    try { inp.value = localStorage.getItem(SYNC_KEY) || ''; } catch (e) { /* 忽略 */ }

    const say = (t, bad) => { msg.textContent = t; msg.className = 'sync-msg' + (bad ? ' bad' : ''); };

    btn.addEventListener('click', async () => {
      const addr = inp.value.trim();
      if (!addr) { say('先填电脑地址，比如 192.168.8.181:3000', true); inp.focus(); return; }
      btn.disabled = true;
      btn.textContent = '同步中…';
      say('正在和电脑对账…');
      try {
        const r = await syncWithPeer(addr);
        try { localStorage.setItem(SYNC_KEY, addr); } catch (e) { /* 忽略 */ }
        const s = r.server, l = r.local;
        say(`同步完成：电脑补了 ${s.addedMine || 0} 条本地记录、${s.addedRemoved || 0} 条移除记录；`
          + `本机补了 ${l.addedMine} 条本地记录、${l.addedRemoved} 条移除记录；重复跳过 ${l.skipped} 条。`);
        if (typeof window.refreshLists === 'function') await window.refreshLists();
        if (typeof window.loadList === 'function') await window.loadList();
      } catch (e) {
        say('同步失败：' + e.message + '。确认电脑开着站点、地址和端口对、两台设备在同一个 WiFi。', true);
      } finally {
        btn.disabled = false;
        btn.textContent = '立即双向同步';
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireSyncUI);
  else wireSyncUI();

  /* ---------- 接管 fetch('/api/...') ---------- */
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (input, init) {
    let url = '';
    try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (e) { url = ''; }
    if (url.startsWith('/api/')) {
      const method = ((init && init.method) || 'GET').toUpperCase();
      let body = {};
      try { body = init && init.body ? JSON.parse(init.body) : {}; } catch (e) { body = {}; }
      let out;
      try {
        out = handle(url.slice(4), method, body);
      } catch (e) {
        out = { status: 500, body: { error: '本地处理出错：' + e.message } };
      }
      return Promise.resolve(new Response(JSON.stringify(out.body || {}), {
        status: out.status || 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    }
    return origFetch ? origFetch(input, init) : Promise.reject(new Error('fetch 不可用'));
  };
})();