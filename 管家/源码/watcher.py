# -*- coding: utf-8 -*-
"""
本地跳过守护：电脑连着手机时，实时盯抖音推荐流，
一发现名单里的博主就把这条视频划走（不打扰你拉黑流程）。

用法：
    python watcher.py                # 开始盯
    python watcher.py --dry-run      # 只识别不划走（先验证能不能认出来）
"""
import argparse
import json
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BASE = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
if getattr(sys, "frozen", False) and (BASE.parent / "blacklist.json").exists():  # onedir 布局：程序在 runtime 下，数据仍在工程根
    BASE = BASE.parent
sys.path.insert(0, str(BASE))

from douyin_blocker import DouyinADB, load_items, PKG  # noqa: E402

LOG_PATH = BASE / "skip_log.txt"
# 这些字出现在界面上，说明人在刷视频首页（避免在评论页/主页乱划）
FEED_HINTS = ["推荐", "关注", "朋友"]


def log(msg):
    line = f"[{datetime.now():%H:%M:%S}] {msg}"
    print(line, flush=True)
    try:
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def current_focus(eng):
    out, _ = eng.run("shell", "dumpsys", "window")
    m = re.search(r"mCurrentFocus=.*?([\w.]+/[\w.$]+)", out)
    return m.group(1) if m else ""


def load_names():
    names = []
    for it in load_items():
        if it.get("status") in ("muted", "blocked"):
            continue
        n = (it.get("name") or "").strip()
        if n:
            names.append(n)
    return names


def texts_of(xml):
    try:
        root = ET.fromstring(xml)
    except Exception:
        return []
    out = []
    for node in root.iter("node"):
        t = (node.get("text") or "").strip()
        d = (node.get("content-desc") or "").strip()
        if t:
            out.append(t)
        if d:
            out.append(d)
    return out


def matched_name(texts, names):
    for raw in texts:
        t = raw.lstrip("@").strip()
        for n in names:
            if t == n:
                return n
            if len(n) >= 3 and (n in t or t in n) and len(t) <= len(n) + 8:
                return n
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--interval", type=float, default=1.0, help="轮询间隔秒")
    ap.add_argument("--cooldown", type=float, default=1.6, help="划走后等多久再检测")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    eng = DouyinADB()
    ready, info = eng.device_ready()
    if not ready:
        log("✗ " + info)
        return 1
    eng.screen_size()
    log(f"守护启动｜设备 {info}｜间隔 {args.interval}s｜{'演练模式' if args.dry_run else '自动划走'}")

    names = load_names()
    log(f"名单 {len(names)} 人：{'、'.join(names[:8])}{'…' if len(names) > 8 else ''}" if names else "名单还没有昵称，先去入口添加")
    last_reload = time.time()
    last_hit = ""

    while True:
        try:
            if time.time() - last_reload > 15:
                names = load_names()
                last_reload = time.time()

            if not current_focus(eng).startswith(PKG):
                time.sleep(args.interval * 2)
                last_hit = ""
                continue

            xml = eng.dump()
            if not xml:
                time.sleep(args.interval)
                continue
            texts = texts_of(xml)
            if not any(h in t for h in FEED_HINTS for t in texts):
                time.sleep(args.interval)
                continue

            hit = matched_name(texts, names)
            if hit:
                if hit == last_hit:
                    time.sleep(args.cooldown)
                    continue
                log(f"命中「{hit}」→ {'(演练) 本该划走' if args.dry_run else '划走'}")
                if not args.dry_run:
                    w, h = eng.screen_size()
                    eng.run("shell", "input", "swipe",
                            str(w // 2), str(int(h * 0.78)),
                            str(w // 2), str(int(h * 0.18)), "260")
                last_hit = hit
                time.sleep(args.cooldown)
                continue
            last_hit = ""
            time.sleep(args.interval)
        except KeyboardInterrupt:
            log("已停止")
            return 0
        except subprocess.TimeoutExpired:
            time.sleep(1.5)
        except Exception as e:
            log(f"异常：{e}")
            time.sleep(2)


if __name__ == "__main__":
    sys.exit(main())