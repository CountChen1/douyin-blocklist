# -*- coding: utf-8 -*-
"""
抖音黑名单扫描器 v3 · 手机端（ADB 驱动，手机上什么都不用装）

为什么不用 uiautomator dump：
  真机（红米 K50U / MIUI）实测，`uiautomator dump` 在这台机器上只能成功一两次，
  之后会永久报 `could not get idle state`，连桌面都抓不到，必须重启手机才恢复。
  所以改成「截图 + Windows 自带 OCR」：稳定、离线、不依赖系统无障碍服务。

流程：
  1. 解锁（无密码锁时用 wm dismiss-keyguard 直接解除）
  2. 启动抖音 → 我 → ≡ → 设置 → 隐私设置 → 黑名单
  3. 截图，以右侧「解除拉黑」按钮为锚点定位每一行，再裁出昵称那一行放大识别
  4. 滚动到「暂时没有更多了」为止
  5. 导出 txt/json，可选推送到电脑端面板

用法：
  python phone_scan.py                 抓取并导出
  python phone_scan.py --push           抓完同步到电脑端面板
  python phone_scan.py --no-nav         已停在黑名单页，只抓
  python phone_scan.py --unblock 昵称    解除某人的拉黑
"""
import argparse
import asyncio
import colorsys
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from PIL import Image
from winsdk.windows.globalization import Language
from winsdk.windows.graphics.imaging import BitmapDecoder
from winsdk.windows.media.ocr import OcrEngine
from winsdk.windows.storage.streams import DataWriter, InMemoryRandomAccessStream

# ---------------- 配置 ----------------
ADB = os.environ.get("ADB", r"D:\刷机工具\ADB-fastboot命令工具包（ROOT）\adb.exe")
SERIAL = os.environ.get("ADB_SERIAL", "")
PKG = os.environ.get("DOUYIN_PKG", "com.ss.android.ugc.aweme")   # 手机里若有两个抖音，用登录了账号的这个
ACT = ".splash.SplashActivity"
PANEL = os.environ.get("PANEL", "http://127.0.0.1:8765")

BASE = Path(sys.executable).parent if getattr(sys, "frozen", False) else Path(__file__).parent
SHOT = str(BASE / "_screen.png")
TMP = str(BASE / "_row.png")

# 真机实测坐标（1220x2712, density 480）
P_ME = (1096, 2615)      # 底部「我」
P_MENU = (1124, 166)     # 我的页右上 ≡（实测中心）
P_SETTING = (754, 122)   # 侧栏「设置」
P_PRIVACY = (512, 569)   # 设置页「隐私设置」
P_BLACK = (203, 1116)    # 隐私设置页「黑名单」

SCALE = 3
X0, X1 = 0.22, 0.78      # 昵称所在的横向区间（避开左侧头像、右侧按钮）


# ---------------- adb ----------------
def _pick_serial():
    """没指定序列号时，自动挑一台真机（跳过模拟器）"""
    global SERIAL
    if SERIAL:
        return SERIAL
    out = subprocess.run([ADB, "devices"], capture_output=True, timeout=60) \
        .stdout.decode("utf-8", "ignore")
    devs = [l.split("\t")[0] for l in out.splitlines()
            if "\tdevice" in l and not l.startswith("List")]
    real = [d for d in devs if not d.startswith("emulator-")]
    SERIAL = (real or devs or [""])[0]
    if SERIAL:
        print(f"[*] 使用设备 {SERIAL}")
    return SERIAL


def adb(*args, timeout=120):
    _pick_serial()
    cmd = [ADB] + (["-s", SERIAL] if SERIAL else []) + list(args)
    return subprocess.run(cmd, capture_output=True, timeout=timeout)


def sh(cmd, timeout=120):
    r = adb("shell", cmd, timeout=timeout)
    return r.stdout.decode("utf-8", "ignore")


def tap(x, y, wait=1.5):
    sh(f"input tap {int(x)} {int(y)}")
    time.sleep(wait)


def swipe_up(wait=1.8):
    sh("input swipe 610 2100 610 700 400")
    time.sleep(wait)


def screencap(path=SHOT):
    _pick_serial()
    with open(path, "wb") as f:
        r = subprocess.run([ADB] + (["-s", SERIAL] if SERIAL else [])
                           + ["exec-out", "screencap", "-p"], stdout=f, timeout=120)
    if not os.path.exists(path) or os.path.getsize(path) < 2000:
        raise RuntimeError(f"截图失败，检查 adb 连接：{r.stderr.decode('utf-8', 'ignore')[:200]}")
    return path


# ---------------- OCR ----------------
async def _ocr_bytes(data, lang="zh-Hans"):
    stream = InMemoryRandomAccessStream()
    writer = DataWriter(stream.get_output_stream_at(0))
    writer.write_bytes(data)
    await writer.store_async()
    await writer.flush_async()
    stream.seek(0)
    dec = await BitmapDecoder.create_async(stream)
    bmp = await dec.get_software_bitmap_async()
    eng = OcrEngine.try_create_from_language(Language(lang)) \
        or OcrEngine.try_create_from_user_profile_languages()
    res = await eng.recognize_async(bmp)
    out = []
    for ln in res.lines:
        ws = [(w.text, w.bounding_rect) for w in ln.words]
        if not ws:
            continue
        x1 = min(r.x for _, r in ws)
        y1 = min(r.y for _, r in ws)
        x2 = max(r.x + r.width for _, r in ws)
        y2 = max(r.y + r.height for _, r in ws)
        out.append({"text": ln.text, "x": x1, "y": y1, "w": x2 - x1, "h": y2 - y1})
    return out


def ocr(path, img_bytes=None):
    data = img_bytes if img_bytes is not None else open(path, "rb").read()
    return asyncio.run(_ocr_bytes(data))


# ---------------- 解析一屏 ----------------
def _tidy(name):
    name = name.replace(" ", "").strip()
    # OCR 常把 emoji 读成一个多余字母（bear📷 -> bearr），末尾重复字母去掉
    if len(name) >= 4 and re.fullmatch(r"[A-Za-z0-9_]+", name) and name[-1] == name[-2]:
        name = name[:-1]
    return name


def _colorful_col(img, x_from, x_to):
    px = img.load()
    for x in range(max(0, int(x_from)), min(img.width, int(x_to))):
        hits = 0
        for y in range(0, img.height, 2):
            r, g, b = px[x, y]
            _, s, v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
            if s > 0.45 and v > 0.25:
                hits += 1
        if hits >= 2:
            return x
    return None


def read_rows(png=SHOT):
    """返回 [(昵称, 解除按钮中心 (x,y), 按钮宽度)]"""
    img = Image.open(png).convert("RGB")
    lines = ocr(png)
    btns = [l for l in lines if "解除拉黑" in l["text"].replace(" ", "")]
    rows = []
    left, right = int(img.width * X0), int(img.width * X1)
    for b in btns:
        cy = b["y"] + b["h"] / 2
        band = img.crop((left, max(0, int(cy - 150)), right, min(img.height, int(cy + 150))))
        band = band.resize((band.width * SCALE, band.height * SCALE), Image.LANCZOS)
        band.save(TMP)
        got = [l for l in sorted(ocr(TMP), key=lambda l: l["y"]) if "解除" not in l["text"]]
        if not got:
            rows.append(("", (b["x"] + b["w"] / 2, cy), b["w"]))
            continue
        top = got[0]
        name = _tidy(top["text"])
        # 昵称尾部若是彩色 emoji，切掉再识一次（黑白 emoji 靠 _tidy 兜底）
        cut = _colorful_col(band, top["x"] + top["w"] * 0.75, top["x"] + top["w"] + 40)
        if cut:
            band.crop((0, 0, max(10, cut - 4), band.height)).save(TMP)
            again = sorted(ocr(TMP), key=lambda l: l["y"])
            if again and _tidy(again[0]["text"]):
                name = _tidy(again[0]["text"])
        rows.append((name, (b["x"] + b["w"] / 2, cy), b["w"]))
    return rows, lines


# ---------------- 导航 ----------------
def is_locked():
    return "deviceLocked=1" in sh("dumpsys trust | grep -o deviceLocked=[01]")


def wait_unlock(limit=300):
    if not is_locked():
        return True
    sh("input keyevent KEYCODE_WAKEUP")
    time.sleep(1)
    sh("wm dismiss-keyguard")
    time.sleep(2)
    if not is_locked():
        print("[+] 已解除锁屏")
        return True
    print(f"[!] 手机设了密码锁，请在手机上解锁，我在等…（最多 {limit} 秒）")
    t0 = time.time()
    while time.time() - t0 < limit:
        time.sleep(3)
        if not is_locked():
            print("[+] 已解锁")
            time.sleep(1.5)
            return True
    return False


def open_blacklist():
    if not wait_unlock():
        return False
    for attempt in (1, 2):
        print(f"[*] 启动抖音…（第 {attempt} 次）")
        sh(f"am force-stop {PKG}")
        time.sleep(1)
        sh(f"am start -n {PKG}/{ACT}")
        time.sleep(9)
        print("[*] 我 -> ≡ -> 设置 -> 隐私设置 -> 黑名单")
        tap(*P_ME, wait=2.5)
        tap(*P_MENU, wait=1.8)
        tap(*P_SETTING, wait=2.0)
        tap(*P_PRIVACY, wait=2.2)
        tap(*P_BLACK, wait=2.5)
        screencap()
        lines = ocr(SHOT)
        if any("黑名单管理" in l["text"].replace(" ", "") for l in lines):
            return True
        print("[!] 没到黑名单页，退回重试")
        for _ in range(4):
            sh("input keyevent KEYCODE_BACK")
            time.sleep(0.7)
    return False


# ---------------- 扫描 ----------------
def scan_all(max_scroll=40):
    seen, order = {}, []
    for s in range(max_scroll):
        screencap()
        rows, lines = read_rows()
        new = 0
        for name, box, w in rows:
            if name and name not in seen:
                seen[name] = {"nick": name, "box": box}
                order.append(name)
                new += 1
        print(f"  [{s+1}] 本屏 {len(rows)} 条 / 新增 {new} / 累计 {len(seen)}")
        if any("暂时没有更多" in l["text"].replace(" ", "") for l in lines):
            print("  [=] 已到底")
            break
        if new == 0 and s > 0:
            print("  [=] 没有新增，结束")
            break
        swipe_up()
    return [seen[k] for k in order]


def export(rows):
    names = [r["nick"] for r in rows]
    jp, tp = BASE / "黑名单.json", BASE / "黑名单.txt"
    jp.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    tp.write_text("\n".join(names), encoding="utf-8")
    print(f"[+] 已保存 {jp}")
    return names


def push_panel(names):
    body = json.dumps({"names": names}, ensure_ascii=False).encode()
    req = urllib.request.Request(PANEL + "/api/import", data=body,
                                headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            print("[+] 已同步到电脑端面板:", r.read().decode("utf-8", "ignore")[:200])
    except Exception as e:
        print(f"[!] 同步失败（电脑端面板没开？）: {e}")


def unblock(nick):
    for s in range(30):
        screencap()
        rows, lines = read_rows()
        for name, box, w in rows:
            if name == nick or (name and nick in name):
                print(f"[*] 找到「{name}」，点解除拉黑")
                tap(*box, wait=2.0)
                # 弹窗确认
                screencap()
                for l in ocr(SHOT):
                    if l["text"].replace(" ", "") in ("确定", "确认", "解除"):
                        tap(l["x"] + l["w"] / 2, l["y"] + l["h"] / 2, wait=1.5)
                        break
                print(f"[+] 已解除: {name}")
                return True
        swipe_up()
    print(f"[!] 黑名单里没找到: {nick}")
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--push", action="store_true")
    ap.add_argument("--no-nav", action="store_true")
    ap.add_argument("--unblock", default="")
    a = ap.parse_args()

    if a.unblock:
        return 0 if unblock(a.unblock) else 1

    if not a.no_nav:
        if not open_blacklist():
            print("[!] 没进到黑名单页：检查手机是否解锁、抖音是否登录")
            return 1

    print("[*] 开始逐屏抓取（截图 + OCR）…")
    rows = scan_all()
    print(f"\n[=] 共 {len(rows)} 人:")
    for i, r in enumerate(rows, 1):
        print(f"  {i:2}. {r['nick'] or '（未识别）'}")
    names = export(rows)
    if a.push:
        push_panel(names)
    return 0


if __name__ == "__main__":
    sys.exit(main())