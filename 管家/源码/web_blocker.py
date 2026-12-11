# -*- coding: utf-8 -*-
"""
电脑网页端执行器（Playwright + 你本机 Edge/Chrome）
优先级：屏蔽该用户 > 拉黑（哪个能点到就用哪个；"不感兴趣"只作用于单条视频，不用）

第一次跑会打开浏览器，扫码登录一次，之后登录态保存在 _web_profile，不用再登。
菜单文字不写死，运行时对比"点开菜单前后多出来的文字"来自动识别，抖音改文案也能跟上。
"""
import argparse
import json
import sys
import time
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BASE = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
if getattr(sys, "frozen", False) and (BASE.parent / "blacklist.json").exists():  # onedir 布局：程序在 runtime 下，数据仍在工程根
    BASE = BASE.parent
sys.path.insert(0, str(BASE))

from douyin_blocker import load_items, now_str, upsert, append_log  # noqa: E402

PROFILE_DIR = BASE / "_web_profile"
SHOT_DIR = BASE / "_web_shots"
SHOT_DIR.mkdir(exist_ok=True)

# 命中顺序：只认屏蔽，屏蔽点不到就拉黑；"不感兴趣"是单条视频的弱操作，不参与
PRIORITY = [
    ("屏蔽", "muted", "已屏蔽"),
    ("拉黑", "blocked", "已拉黑"),
    ("加入黑名单", "blocked", "已拉黑"),
]
MENU_HINTS = ["举报", "分享", "收藏", "复制链接", "不感兴趣", "屏蔽", "拉黑", "投诉"]
CONFIRM_HINTS = ["确定", "确认", "屏蔽", "拉黑"]


def log(msg):
    print(msg, flush=True)


def short_texts(page):
    """页面上所有可见的短文本（叶子节点），用于对比菜单前后差异"""
    return page.evaluate("""() => {
      const out = new Set();
      for (const el of document.querySelectorAll('div,span,li,p,a,b')) {
        if (el.children.length) continue;
        const t = (el.innerText || '').trim();
        if (!t || t.length > 12) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        if (r.bottom < 0 || r.top > innerHeight) continue;
        out.add(t);
      }
      return [...out];
    }""")


def close_overlays(page):
    for sel in ["[aria-label='关闭']", ".dy-account-close", "text=关闭"]:
        try:
            page.locator(sel).first.click(timeout=800)
            return True
        except Exception:
            continue
    page.keyboard.press("Escape")
    return False


def goto(page, url, wait=5.0):
    page.goto(url, wait_until="domcontentloaded", timeout=60000)
    time.sleep(wait)


def click_new_text(page, before, words, shot_tag=None):
    """在"新出现的文字"里按 words 找元素并点击"""
    for w in words:
        try:
            loc = page.get_by_text(w, exact=False).last
            if loc.is_visible():
                loc.click(timeout=3000)
                return w
        except Exception:
            continue
    return ""


def _is_menu(page, before):
    time.sleep(1.2)
    new = [t for t in short_texts(page) if t not in before]
    if any(any(h in t for h in MENU_HINTS) for t in new):
        return new
    page.keyboard.press("Escape")
    time.sleep(0.4)
    return None


def open_more_menu(page):
    """点开"更多"菜单，返回 (菜单项列表, 方式)；失败返回 ([], "")"""
    # 1) 主页：以"分享主页"为锚点，点它右边那个"…"
    try:
        share = page.get_by_text("分享主页", exact=True).first
        if share.count() and share.is_visible():
            b = share.bounding_box()
            if b:
                before = set(short_texts(page))
                page.mouse.click(int(b["x"] + b["width"] + 22), int(b["y"] + b["height"] / 2))
                got = _is_menu(page, before)
                if got:
                    return got, "主页省略号"
    except Exception:
        pass

    # 2) 视频页：播放器自带的"更多"
    for sel, why in [('[data-e2e="video-play-more"]', "视频页更多"),
                     ("[aria-label='更多']", "aria 更多"),
                     ("[data-e2e*='more']", "data-e2e more"),
                     ("text=更多", "文本 更多")]:
        try:
            page.locator(sel).first.click(timeout=1500)
        except Exception:
            continue
        before = set(short_texts(page))
        got = _is_menu(page, before)
        if got:
            return got, why
    return [], ""


def act_on_menu(page, menu_items):
    """在菜单项里按优先级选一个，点完再处理二次确认"""
    for kw, status, label in PRIORITY:
        hit = next((t for t in menu_items if kw in t), "")
        if not hit:
            continue
        before = set(short_texts(page))
        try:
            page.get_by_text(hit, exact=True).last.click(timeout=3000)
        except Exception:
            try:
                page.get_by_text(hit, exact=False).last.click(timeout=3000)
            except Exception:
                continue
        time.sleep(1.2)
        # 二次确认弹窗：新出现"确定/确认"就点掉
        new = [t for t in short_texts(page) if t not in before]
        conf = next((t for t in new if any(c == t.strip() for c in CONFIRM_HINTS)), "")
        if not conf:
            conf = next((t for t in new if "确定" in t or "确认" in t), "")
        if conf:
            try:
                page.get_by_text(conf, exact=True).last.click(timeout=2500)
                time.sleep(1.0)
            except Exception:
                pass
        return status, label
    return "", ""



def on_target(page, sec_uid):
    """页面此刻是不是还停在目标主页：URL 带 sec_uid 且主页按钮在"""
    try:
        if sec_uid not in page.url:
            return False
        return page.get_by_text("分享主页", exact=True).count() > 0
    except Exception:
        return False


def is_captcha(page):
    try:
        t = page.title() or ""
        return ("验证" in t) or ("安全" in t and "抖音" not in t)
    except Exception:
        return False


def wait_captcha(page, sec_uid, log=print, limit=180):
    """过验证码时页面会跳走；等人手动过完，再回到目标主页"""
    if not is_captcha(page):
        return True
    log("  ⚠ 抖音弹了验证码，请在浏览器里手动过一下，脚本等着（最多 3 分钟）")
    for _ in range(limit // 3):
        time.sleep(3)
        if not is_captcha(page):
            if on_target(page, sec_uid):
                return True
            goto(page, f"https://www.douyin.com/user/{sec_uid}", 5)
            if on_target(page, sec_uid):
                return True
    return False


def ensure_target(page, sec_uid, log=print):
    """确保停在目标主页；跳走了就重新进，进不去返回 False"""
    if on_target(page, sec_uid):
        return True
    if is_captcha(page) and not wait_captcha(page, sec_uid, log):
        return False
    goto(page, f"https://www.douyin.com/user/{sec_uid}", 5)
    return on_target(page, sec_uid)


def process(page, item, debug=False, dry=False):
    """处理一个博主：先主页，主页没入口就进他最新视频页"""
    sec, name = item["sec_uid"], item.get("name") or item["sec_uid"][:10]

    goto(page, f"https://www.douyin.com/user/{sec}", 5)
    close_overlays(page)

    if not ensure_target(page, sec):
        return "", "", "页面没停在这个主页（验证码/跳转），已放弃，未做任何点击"

    menu, how = open_more_menu(page)
    if menu:
        if dry:
            log(f"  [演练] 菜单({how})：{' / '.join(menu)}")
            return "", "", "演练"
        # 点之前最后确认：页面还停在本人主页，否则一律不点
        if not on_target(page, sec):
            return "", "", "点之前发现页面已跳走，已放弃（这就是上次拉错人的原因）"
        status, label = act_on_menu(page, menu)
        if status:
            return status, label, f"主页菜单({how})"

    # 主页没找到 -> 进最新视频页再试
    try:
        links = page.eval_on_selector_all(
            "a[href*='/video/']", "els => [...new Set(els.map(e => e.href))].slice(0,3)")
    except Exception:
        links = []
    for link in links[:2]:
        goto(page, link, 5)
        close_overlays(page)
        menu, how = open_more_menu(page)
        if menu:
            if dry:
                log(f"  [演练] 视频页菜单({how})：{' / '.join(menu)}")
                return "", "", "演练"
            status, label = act_on_menu(page, menu)
            if status:
                return status, label, f"视频页菜单({how})"
        if debug:
            page.screenshot(path=str(SHOT_DIR / f"fail_{name}_{int(time.time())}.png"))

    page.screenshot(path=str(SHOT_DIR / f"fail_{name}_{int(time.time())}.png"))
    return "", "", "找不到菜单入口（截图存在 _web_shots）"


def run(ids=None, limit=0, debug=False, headless=False, dry=False, log=print):
    items = [i for i in load_items() if i.get("status") not in ("muted", "blocked")]
    if ids:
        items = [i for i in items if i.get("sec_uid") in ids]
    if limit:
        items = items[:limit]
    if not items:
        log("没有待处理项")
        return {"ok": 0, "fail": 0}

    from playwright.sync_api import sync_playwright

    ok = fail = 0
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(PROFILE_DIR), channel="msedge", headless=headless,
            viewport={"width": 1440, "height": 900},
            args=["--disable-blink-features=AutomationControlled"],
        )
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        goto(page, "https://www.douyin.com/", 4)
        close_overlays(page)
        if page.locator("text=扫码登录").count() or page.locator("text=验证码登录").count():
            log("⚠ 还没登录：请在弹出的浏览器里扫码登录一次（登录态会记住），然后重新点执行")
            ctx.close()
            return {"ok": 0, "fail": 0}

        for n, it in enumerate(items, 1):
            log(f"[{n}/{len(items)}] {it.get('name') or it['sec_uid'][:10]}")
            try:
                status, label, extra = process(page, it, debug, dry)
            except Exception as e:
                status, label, extra = "", "", f"异常：{str(e)[:80]}"
            if dry:
                continue
            all_items = load_items()
            for src in all_items:
                if src["sec_uid"] == it["sec_uid"]:
                    src["status"] = status or "failed"
                    src["last_result"] = label or extra
                    src["tried_at"] = now_str()
                    src["channel"] = "web"
            from douyin_blocker import save_items
            save_items(all_items)

            if status:
                ok += 1
                append_log(it, status, label, "web")
                log(f"  ✓ {label}（{extra}）")
            else:
                fail += 1
                log(f"  ✗ {extra}")
            time.sleep(1.2)
        ctx.close()
    log(f"完成：成功 {ok}，失败 {fail}")
    return {"ok": ok, "fail": fail}


def unblock_one(page, sec_uid):
    """撤销拉黑：主页菜单 -> 解除拉黑 -> 确认"""
    goto(page, f"https://www.douyin.com/user/{sec_uid}", 5)
    close_overlays(page)
    menu, how = open_more_menu(page)
    if not menu:
        return False, "菜单打不开"
    hit = next((t for t in menu if "解除拉黑" in t or "取消拉黑" in t), "")
    if not hit:
        return False, f"菜单里没有解除拉黑（{' / '.join(menu)}）"
    before = set(short_texts(page))
    try:
        page.get_by_text(hit, exact=True).last.click(timeout=3000)
    except Exception:
        return False, "解除拉黑点不动"
    time.sleep(1.6)
    new = [t for t in short_texts(page) if t not in before]
    conf = next((t for t in new if t.strip() in ("确定", "确认", "解除", "解除拉黑")), "")
    if conf:
        try:
            page.get_by_text(conf, exact=True).last.click(timeout=3000)
            time.sleep(1.6)
        except Exception:
            pass
    # 复核：菜单里应该重新出现"拉黑"
    menu2, _ = open_more_menu(page)
    if any("解除拉黑" in t for t in menu2):
        return False, "点了但仍是拉黑状态"
    return True, "已撤销拉黑"


def run_unblock(key, log=print):
    from playwright.sync_api import sync_playwright
    items = load_items()
    target = next((i for i in items if i.get("sec_uid") == key), None)
    if not target:
        target = next((i for i in items if (i.get("name") or "") == key), None)
    if not target and key.startswith("MS4wLj"):
        target = {"sec_uid": key, "name": "(不在名单里)"}
    if not target:
        log(f"名单里没有：{key}")
        return {"ok": 0, "fail": 1}

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(PROFILE_DIR), channel="msedge", headless=False,
            viewport={"width": 1440, "height": 900},
            args=["--disable-blink-features=AutomationControlled"])
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        goto(page, "https://www.douyin.com/", 3)
        ok, msg = unblock_one(page, target["sec_uid"])
        ctx.close()

    if ok:
        all_items = load_items()
        for src in all_items:
            if src["sec_uid"] == target["sec_uid"]:
                src["status"] = "pending"
                src["last_result"] = "已撤销拉黑"
                src["tried_at"] = now_str()
        from douyin_blocker import save_items
        save_items(all_items)
    log(f"{target.get('name') or target['sec_uid'][:10]}：{msg}")
    return {"ok": int(ok), "fail": int(not ok)}


def check_one(page, sec):
    """看一个人现在到底是不是被你拉黑着：读主页菜单文字，不做任何点击操作"""
    goto(page, f"https://www.douyin.com/user/{sec}", 5)
    close_overlays(page)
    if not ensure_target(page, sec):
        return "未知"
    menu, how = open_more_menu(page)
    try:
        page.keyboard.press("Escape")
    except Exception:
        pass
    if not menu:
        return "未知"
    if any(("解除拉黑" in t) or ("取消拉黑" in t) for t in menu):
        return "已拉黑"
    if any("拉黑" in t for t in menu):
        return "未拉黑"
    return "未知"


def run_check(log=print, limit=0, ids=None):
    from playwright.sync_api import sync_playwright
    from douyin_blocker import save_items
    items = load_items()
    todo = [i for i in items if i.get("sec_uid")]
    if ids:
        todo = [i for i in todo if i["sec_uid"] in ids]
    if limit:
        todo = todo[:limit]
    if not todo:
        log("名单是空的")
        return {"blocked": 0, "pending": 0}
    stat = {"blocked": 0, "pending": 0}
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(PROFILE_DIR), channel="msedge", headless=False,
            viewport={"width": 1440, "height": 900},
            args=["--disable-blink-features=AutomationControlled"])
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        goto(page, "https://www.douyin.com/", 3)
        for n, it in enumerate(todo, 1):
            name = it.get("name") or it["sec_uid"][:10]
            log(f"[{n}/{len(todo)}] {name}")
            st = check_one(page, it["sec_uid"])
            log(f"  → {st}")
            all_items = load_items()
            for src in all_items:
                if src.get("sec_uid") == it["sec_uid"]:
                    src["checked_at"] = now_str()
                    src["real_status"] = st
                    if st == "已拉黑":
                        src["status"] = "blocked"
                        stat["blocked"] += 1
                    elif st == "未拉黑":
                        src["status"] = "pending"
                        stat["pending"] += 1
            save_items(all_items)
            time.sleep(0.8)
        ctx.close()
    log(f"校验完成：已拉黑 {stat['blocked']}，未拉黑 {stat['pending']}")
    return stat


def login_state(ctx):
    try:
        return "sessionid" in {c["name"] for c in ctx.cookies()}
    except Exception:
        return False


def nick_of(page):
    try:
        page.goto("https://www.douyin.com/user/self", wait_until="commit", timeout=20000)
        time.sleep(3.2)
        t = page.title() or ""
        if "的抖音" in t:
            return t.split("的抖音")[0].strip()
    except Exception:
        pass
    return ""


ACCOUNT_FILE = BASE / "account.json"


def _cookie_db():
    for rel in ("Default/Network/Cookies", "Default/Cookies"):
        f = PROFILE_DIR / rel
        if f.exists():
            return f
    return None


def has_session():
    """不启浏览器，直接查 profile 的 cookie 库有没有 sessionid"""
    import shutil
    import sqlite3
    import tempfile
    src = _cookie_db()
    if not src:
        return False
    tmp = Path(tempfile.gettempdir()) / "_dy_ck.db"
    try:
        shutil.copy2(src, tmp)
        con = sqlite3.connect(tmp)
        n = con.execute("select count(*) from cookies where name in ('sessionid','sessionid_ss')").fetchone()[0]
        con.close()
        tmp.unlink(missing_ok=True)
        return n > 0
    except Exception:
        return False


def saved_nick():
    try:
        return json.loads(ACCOUNT_FILE.read_text(encoding="utf-8")).get("name", "")
    except Exception:
        return ""


def save_nick(name):
    if not name:
        return
    try:
        ACCOUNT_FILE.write_text(json.dumps({"name": name, "at": now_str()},
                                           ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def refresh_nick(log=print):
    """开一次窗口把昵称拿下来并存住"""
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(PROFILE_DIR), channel="msedge", headless=False,
            viewport={"width": 1280, "height": 860},
            args=["--disable-blink-features=AutomationControlled"])
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        try:
            page.goto("https://www.douyin.com/", wait_until="commit", timeout=25000)
        except Exception:
            pass
        time.sleep(2.5)
        nm = nick_of(page)
        save_nick(nm)
        ctx.close()
    log("当前账号：" + (nm or "(没取到昵称)"))
    return nm



def do_login(log=print, wait=300):
    """开窗口让你扫码；检测到登录态自动收工。已登录就直接返回"""
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(PROFILE_DIR), channel="msedge", headless=False,
            viewport={"width": 1280, "height": 860},
            args=["--disable-blink-features=AutomationControlled"])
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        goto(page, "https://www.douyin.com/", 3)
        if login_state(ctx):
            nm = nick_of(page)
            save_nick(nm)
            log("已经是登录状态：" + (nm or "(昵称未取到)"))
            ctx.close()
            return True
        log("请在弹出的窗口里扫码登录，成功后窗口会自动关闭（最多等 %d 秒）" % wait)
        for _ in range(wait // 3):
            time.sleep(3)
            if login_state(ctx):
                nm = nick_of(page)
                save_nick(nm)
                log("登录成功：" + (nm or "(昵称未取到)"))
                time.sleep(1.2)
                ctx.close()
                return True
        log("等了 %d 秒没检测到登录，再点一次「登录电脑端」即可" % wait)
        ctx.close()
        return False


def whoami():
    """静默：查 cookie 库 + 缓存昵称"""
    ok = has_session()
    return {"logged": ok, "name": saved_nick() if ok else ""}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--debug", action="store_true")
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--dry", action="store_true", help="只点开菜单看内容，不做任何操作")
    ap.add_argument("--login", action="store_true", help="只打开浏览器让你登录")
    ap.add_argument("--unblock", metavar="昵称或sec_uid", help="撤销某个人的拉黑")
    ap.add_argument("--check", action="store_true", help="逐个核查名单里的人现在是否仍被拉黑")
    ap.add_argument("--only", default="", help="只处理这些 sec_uid（逗号分隔）")
    ap.add_argument("--only-file", default="", help="只处理文件里列的 sec_uid（每行一个）")
    args = ap.parse_args()
    if args.only_file:
        ids = {x.strip() for x in open(args.only_file, encoding="utf-8") if x.strip()}
    else:
        ids = {x.strip() for x in args.only.split(",") if x.strip()}
    ids = ids or None

    if args.check:
        run_check(log, args.limit, ids)
        return 0

    if args.unblock:
        return 0 if run_unblock(args.unblock, log)["ok"] else 1

    if args.login:
        return 0 if do_login(log) else 1

    log("开始执行（电脑端）" + ("，只看不动" if args.dry else "")
        + (f"，只处理指定的 {len(ids)} 个人" if ids else ""))
    res = run(ids=ids, limit=args.limit, debug=args.debug, headless=args.headless,
              dry=args.dry, log=log)
    return 0 if not res.get("fail") else 1


if __name__ == "__main__":
    sys.exit(main())


