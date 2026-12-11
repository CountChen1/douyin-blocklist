# -*- coding: utf-8 -*-
"""
抖音博主批量拉黑核心引擎（ADB 驱动）
- 解析抖音分享链接 / 主页链接 -> 拿到 sec_uid
- 通过 deep link 打开发布者主页，按界面文字定位"更多 -> 拉黑 -> 确认"
- 名单持久化在 blacklist.json，未处理的会一直排队
"""
import argparse
import json
import os
import random
import re
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BASE = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
if getattr(sys, "frozen", False) and (BASE.parent / "blacklist.json").exists():  # onedir 布局：程序在 runtime 下，数据仍在工程根
    BASE = BASE.parent
DATA_PATH = BASE / "blacklist.json"
DUMP_DIR = BASE / "_dump"
DEEP_LINK = "snssdk1128://user/profile/{sec_uid}"
PKG = "com.ss.android.ugc.aweme"

UA_MOBILE = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
             "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")

ADB_CANDIDATES = [
    r"D:\刷机工具\ADB-fastboot命令工具包（ROOT）\adb.exe",
    r"D:\Mindows工具箱V8\bin\tool\Windows\adb.exe",
    r"D:\刷机工具\DSPlayBox0730\TOOL\bin\adb.exe",
    r"D:\刷机工具\小米手机助手（用卡刷包）\MiPhoneAssistant\adb.exe",
    r"C:\platform-tools\adb.exe",
]

# 界面文案别名，抖音改版时可以只改这里
SEL = {
    "profile_anchor": ["作品", "橱窗", "喜欢"],
    "more_btn": ["更多", "更多操作", "菜单", "…"],
    "mute_item": ["屏蔽该用户", "屏蔽此人", "屏蔽他的作品"],
    "block_item": ["拉黑", "加入黑名单"],
    "confirm": ["确认拉黑", "确定", "确认", "完成"],
    "blocked_flag": ["解除拉黑", "已拉黑"],
}


# ----------------------------------------------------------------------------- 名单存储
def load_items():
    if not DATA_PATH.exists():
        return []
    try:
        raw = json.loads(DATA_PATH.read_text(encoding="utf-8"))
        return raw.get("items", [])
    except Exception:
        return []


def save_items(items):
    DATA_PATH.write_text(
        json.dumps({"updated": now_str(), "items": items}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def append_log(item, status, msg, channel):
    """每次真实执行都留一条痕迹，方便事后核对/撤销"""
    path = BASE / "executed_log.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    except Exception:
        data = []
    data.append({"time": now_str(), "name": item.get("name", ""),
                 "sec_uid": item["sec_uid"], "status": status,
                 "result": msg, "channel": channel})
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def now_str():
    return datetime.now().strftime("%Y-%m-%d %H:%M")


def upsert(item):
    items = load_items()
    for old in items:
        if old.get("sec_uid") == item["sec_uid"]:
            old.update({k: v for k, v in item.items() if v not in (None, "")})
            save_items(items)
            return old, False
    items.append(item)
    save_items(items)
    return item, True


# ----------------------------------------------------------------------------- 链接解析
def _get(url, timeout=15, retries=2):
    last = None
    for _ in range(retries):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA_MOBILE,
                "Accept": "text/html,application/xhtml+xml,*/*",
                "Accept-Language": "zh-CN,zh;q=0.9",
            })
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.geturl(), r.read().decode("utf-8", "replace")
        except Exception as e:
            last = e
            time.sleep(1.0)
    raise last


def _pick(html, *patterns):
    for p in patterns:
        m = re.search(p, html)
        if m:
            return m.group(1)
    return ""


def _browser_author(aweme_id):
    """分享页已不带作者信息，只能用浏览器渲染视频页再读 DOM。
    作者区块里有「关注」按钮，沿父级上溯找到作者链接。"""
    try:
        from playwright.sync_api import sync_playwright
    except Exception:
        return None

    js = r"""() => {
      // 从视频信息区往上爬，找到第一个含作者链接的容器；容器内第一个用户链接就是作者
      const box = document.querySelector('[data-e2e="detail-video-info"]');
      if (!box) return null;
      let p = box;
      for (let i = 0; i < 5 && p; i++) {
        p = p.parentElement;
        if (!p) break;
        const links = [...p.querySelectorAll("a[href*='/user/MS4wLj']")];
        if (!links.length) continue;
        const author = links[0].getAttribute('href');
        const named = links.find(a => a.getAttribute('href') === author && (a.innerText || '').trim());
        const name = named ? named.innerText.trim().replace(/关注|已关注/g, '').trim() : '';
        return {href: author, name: name.slice(0, 24)};
      }
      return null;
    }"""

    # 独立 profile 目录：避免和"电脑端执行"抢同一个浏览器实例
    prof = BASE / "_web_profile_resolve"
    info = None
    try:
        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                str(prof), channel="msedge", headless=True,
                viewport={"width": 1440, "height": 900},
                args=["--disable-blink-features=AutomationControlled"],
            )
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                for attempt in range(3):
                    try:
                        # commit 不等 domcontentloaded，抖音会偶发一直不触发
                        page.goto(f"https://www.douyin.com/video/{aweme_id}",
                                  wait_until="commit", timeout=30000)
                        page.wait_for_selector('[data-e2e="detail-video-info"]', timeout=15000)
                        for _ in range(8):
                            info = page.evaluate(js)
                            if info and info.get("href"):
                                break
                            time.sleep(0.5)
                        if info and info.get("href"):
                            break
                    except Exception:
                        pass
                    time.sleep(1.5)
            finally:
                ctx.close()
    except Exception:
        return None

    if not info or not info.get("href"):
        return None
    m = re.search(r"/user/(MS4wLj[\w\-]+)", info["href"])
    if not m:
        return None
    return {"sec_uid": m.group(1), "name": info.get("name", "")}


def resolve(text):
    """分享文案/链接 -> {sec_uid, name}，失败抛 ValueError"""
    text = (text or "").strip()
    if not text:
        raise ValueError("内容为空")

    # 直接给 sec_uid
    m = re.fullmatch(r"(MS4wLj[\w\-]+)", text)
    if m:
        return {"sec_uid": m.group(1), "name": ""}

    url = ""
    for cand in re.findall(r"https?://[^\s，,、）)】]+", text):
        if "douyin.com" in cand or "iesdouyin.com" in cand:
            url = cand
            break
    if not url:
        raise ValueError("没找到抖音链接，请复制完整的分享文案")

    final, html = _get(url)
    name = _pick(html, r'"nickname"\s*:\s*"([^"]+)"')

    m = re.search(r"/user/([\w\-]+)", final)
    if m:
        return {"sec_uid": m.group(1), "name": name}

    m = re.search(r"/(?:share/)?video/(\d+)", final) or re.search(r"modal_id=(\d+)", final)
    if m:
        aweme_id = m.group(1)
        # 先试轻量抓取（部分页面还带 SSR 作者信息）
        for u in (f"https://www.iesdouyin.com/share/video/{aweme_id}/",
                  f"https://www.douyin.com/video/{aweme_id}"):
            try:
                _, page = _get(u)
            except Exception:
                continue
            sec = _pick(page, r'"sec_uid"\s*:\s*"(MS4wLj[\w\-]+)"',
                        r'sec_uid=(MS4wLj[\w\-]+)')
            nick = _pick(page, r'"nickname"\s*:\s*"([^"]+)"')
            if sec:
                return {"sec_uid": sec, "name": nick or name}

        # 渲染兜底：开无头浏览器读 DOM
        info = _browser_author(aweme_id)
        if info:
            return info
        raise ValueError("这条视频抓不到作者（重试几次仍失败），请改用博主主页链接")

    sec = _pick(html, r'"sec_uid"\s*:\s*"(MS4wLj[\w\-]+)"')
    if sec:
        return {"sec_uid": sec, "name": name}
    raise ValueError(f"链接里没有识别到作者：{final[:80]}")


# ----------------------------------------------------------------------------- ADB
def find_adb():
    env = os.environ.get("DOUYIN_ADB")
    if env and Path(env).exists():
        return env
    w = shutil.which("adb")
    if w:
        return w
    for c in ADB_CANDIDATES:
        if Path(c).exists():
            return c
    return ""


class DouyinADB:
    def __init__(self, serial=None, log=print, debug=False):
        self.adb = find_adb()
        if not self.adb:
            raise RuntimeError("没找到 adb.exe，请把 adb 加到 PATH 或设置环境变量 DOUYIN_ADB")
        self.serial = serial
        self.log = log
        self.debug = debug
        self._w = 1080
        self._h = 2400

    # --- 基础
    def run(self, *args, timeout=30):
        cmd = [self.adb] + (["-s", self.serial] if self.serial else []) + list(args)
        p = subprocess.run(cmd, capture_output=True, timeout=timeout,
                           creationflags=0x08000000 if os.name == "nt" else 0)
        return p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")

    def device_ready(self):
        out, _ = self.run("devices")
        lines = [l for l in out.splitlines()[1:] if l.strip()]
        if not lines:
            return False, "没有检测到设备：请插数据线、开 USB 调试，手机上点“允许”"
        if any("unauthorized" in l for l in lines):
            return False, "设备未授权：请在手机弹窗点“允许 USB 调试”"
        return True, lines[0].strip()

    def screen_size(self):
        out, _ = self.run("shell", "wm", "size")
        m = re.search(r"(\d+)x(\d+)", out)
        if m:
            self._w, self._h = int(m.group(1)), int(m.group(2))
        return self._w, self._h

    def wake(self):
        self.run("shell", "input", "keyevent", "KEYCODE_WAKEUP")
        self.run("shell", "wm", "dismiss-keyguard")

    def dump(self):
        DUMP_DIR.mkdir(exist_ok=True)
        self.run("shell", "uiautomator", "dump", "/sdcard/_dbg.xml")
        local = DUMP_DIR / "window.xml"
        self.run("pull", "/sdcard/_dbg.xml", str(local))
        try:
            return local.read_text(encoding="utf-8", errors="replace")
        except Exception:
            return ""

    def snapshot(self, tag):
        if not self.debug:
            return
        ts = time.strftime("%H%M%S")
        self.run("shell", "screencap", "-p", "/sdcard/_dbg.png")
        self.run("pull", "/sdcard/_dbg.png", str(DUMP_DIR / f"{tag}_{ts}.png"))
        (DUMP_DIR / f"{tag}_{ts}.xml").write_text(self.dump(), encoding="utf-8")

    # --- 元素
    @staticmethod
    def _bounds(node):
        b = node.get("bounds", "")
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", b)
        if not m:
            return None
        x1, y1, x2, y2 = map(int, m.groups())
        return (x1 + x2) // 2, (y1 + y2) // 2, y2

    def find(self, xml, words):
        """按 text / content-desc 找节点，返回 [(x,y,text)]，按界面从上到下"""
        try:
            root = ET.fromstring(xml)
        except Exception:
            return []
        hits = []
        for node in root.iter("node"):
            label = (node.get("text") or "").strip()
            desc = (node.get("content-desc") or "").strip()
            for w in words:
                if label == w or desc == w:
                    pos = self._bounds(node)
                    if pos:
                        hits.append((pos[0], pos[1], label or desc, pos[2]))
                    break
        hits.sort(key=lambda t: t[1])
        return hits

    def tap(self, x, y, why=""):
        if why:
            self.log(f"    点击 {why} ({x},{y})")
        self.run("shell", "input", "tap", str(x), str(y))

    def tap_word(self, xml, words, why=""):
        hits = self.find(xml, words)
        if not hits:
            return False
        x, y, label, _ = hits[-1] if why.startswith("确认") else hits[0]
        self.tap(x, y, why or label)
        return True

    # --- 单个处理：优先屏蔽，屏蔽不了再拉黑
    def _confirm(self, xml):
        hits = self.find(xml, SEL["confirm"])
        if hits:
            x, y, _, _ = hits[-1]
            self.tap(x, y, "确认")
            time.sleep(random.uniform(1.0, 1.6))

    def block(self, sec_uid, name=""):
        """返回 (status, msg)，status 为 muted / blocked / 空"""
        self.wake()
        self.run("shell", "am", "start", "-a", "android.intent.action.VIEW",
                 "-d", DEEP_LINK.format(sec_uid=sec_uid))
        time.sleep(random.uniform(3.5, 5.0))

        xml = self.dump()
        self.snapshot("01_profile")
        if not xml or not any(w in xml for w in SEL["profile_anchor"]):
            return "", "主页没打开（可能被限流页/网络卡住）"

        if not self.tap_word(xml, SEL["more_btn"], "更多按钮"):
            self.log("    没找到“更多”，用右上角坐标兜底")
            self.tap(int(self._w - 0.06 * self._w), int(0.075 * self._h), "右上角")
        time.sleep(random.uniform(1.0, 1.6))

        xml = self.dump()
        self.snapshot("02_sheet")

        # 1) 屏蔽该用户：最贴近"不想刷到"，副作用最小
        if self.tap_word(xml, SEL["mute_item"], "屏蔽"):
            time.sleep(random.uniform(1.2, 1.8))
            self._confirm(self.dump())
            self.snapshot("03_mute")
            after = self.dump()
            if not self.find(after, SEL["mute_item"]):
                return "muted", "已屏蔽"

        # 2) 退到拉黑
        xml = self.dump()
        if not self.tap_word(xml, SEL["block_item"], "拉黑"):
            return "", "菜单里既没有屏蔽也没有拉黑（跑一次 --debug 看截图）"
        time.sleep(random.uniform(1.2, 1.8))
        self._confirm(self.dump())
        self.snapshot("04_done")

        xml = self.dump()
        if any(w in xml for w in SEL["blocked_flag"]):
            return "blocked", "已拉黑"
        if not self.find(xml, SEL["block_item"]):
            return "blocked", "已拉黑(未强校验)"
        return "", "点了确认但界面没变化，可能被风控拦了"


# ----------------------------------------------------------------------------- 批量
def block_items(ids=None, limit=0, log=print, debug=False, stop_on_fail=3):
    items = load_items()
    todo = [i for i in items if i.get("status") not in ("muted", "blocked")]
    if ids:
        todo = [i for i in todo if i.get("sec_uid") in ids]
    if limit:
        todo = todo[:limit]
    if not todo:
        log("没有待处理项")
        return {"ok": 0, "fail": 0}

    eng = DouyinADB(log=log, debug=debug)
    ready, info = eng.device_ready()
    if not ready:
        log("✗ " + info)
        raise RuntimeError(info)

    log(f"设备：{info}｜待处理 {len(todo)} 个")
    ok = fail = 0
    streak = 0
    for n, it in enumerate(todo, 1):
        log(f"[{n}/{len(todo)}] {it.get('name') or it['sec_uid']}")
        try:
            status, msg = eng.block(it["sec_uid"], it.get("name", ""))
        except subprocess.TimeoutExpired:
            status, msg = "", "adb 超时"
        except Exception as e:
            status, msg = "", f"异常：{e}"
        good = bool(status)

        all_items = load_items()
        for src in all_items:
            if src.get("sec_uid") == it["sec_uid"]:
                src["status"] = status or "failed"
                src["last_result"] = msg
                src["tried_at"] = now_str()
                src["channel"] = "phone"
        save_items(all_items)
        log(("  ✓ " if good else "  ✗ ") + msg)
        if good:
            append_log(it, status, msg, "phone")

        if good:
            ok += 1
            streak = 0
        else:
            fail += 1
            streak += 1
            if streak >= stop_on_fail:
                log(f"连续失败 {streak} 次，先停下，避免触发风控")
                break
        time.sleep(random.uniform(2.5, 5.0))

    log(f"完成：成功 {ok}，失败 {fail}")
    return {"ok": ok, "fail": fail}


# ----------------------------------------------------------------------------- CLI
def cmd_add(text):
    try:
        info = resolve(text)
    except Exception as e:
        print(f"✗ 解析失败：{e}")
        return 1
    item = {
        "sec_uid": info["sec_uid"],
        "name": info.get("name", ""),
        "status": "pending",
        "added_at": now_str(),
        "source": text[:200],
    }
    saved, is_new = upsert(item)
    print(("✓ 已加入" if is_new else "• 已在名单里") +
          f"：{saved.get('name') or saved['sec_uid']}")
    return 0


def cmd_list():
    items = load_items()
    if not items:
        print("名单是空的")
        return 0
    mark = {"pending": "待处理", "muted": "已屏蔽", "blocked": "已拉黑", "failed": "失败"}
    for i, it in enumerate(items, 1):
        print(f"{i:>2}. [{mark.get(it.get('status'), it.get('status'))}] "
              f"{it.get('name') or '(无名)'} {it['sec_uid']}")
    return 0


def cmd_doctor():
    print("adb:", find_adb() or "未找到")
    if not find_adb():
        return 1
    eng = DouyinADB()
    ok, info = eng.device_ready()
    print("设备:", info)
    if not ok:
        return 1
    eng.wake()
    print("分辨率:", eng.screen_size())
    print("抖音已安装:", PKG in eng.run("shell", "pm", "list", "packages", PKG)[0])
    print("当前界面节点数:", eng.dump().count("<node"))
    return 0


def main():
    ap = argparse.ArgumentParser(description="抖音博主批量拉黑")
    sub = ap.add_subparsers(dest="cmd")

    a = sub.add_parser("add", help="添加一个博主（分享文案或主页链接）")
    a.add_argument("text", nargs="+")

    sub.add_parser("list", help="看名单")

    b = sub.add_parser("block", help="批量拉黑待处理")
    b.add_argument("--limit", type=int, default=0)
    b.add_argument("--debug", action="store_true")
    b.add_argument("--only", default="", help="只处理这些 sec_uid（逗号分隔）")
    b.add_argument("--only-file", default="", help="只处理文件里列的 sec_uid（每行一个）")

    sub.add_parser("doctor", help="自检设备")

    args = ap.parse_args()
    if args.cmd == "add":
        return cmd_add(" ".join(args.text))
    if args.cmd == "list":
        return cmd_list()
    if args.cmd == "block":
        if args.only_file:
            ids = {x.strip() for x in open(args.only_file, encoding="utf-8") if x.strip()} or None
        else:
            ids = {x.strip() for x in args.only.split(",") if x.strip()} or None
        block_items(ids=ids, limit=args.limit, debug=args.debug)
        return 0
    if args.cmd == "doctor":
        return cmd_doctor()
    ap.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())