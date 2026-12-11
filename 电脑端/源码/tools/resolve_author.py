#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把抖音视频分享链接解析成作者主页（sec_uid）。

用法:
    python resolve_author.py "<分享链接或整段分享口令>" [--json]

输出（stdout 最后一行 JSON）:
    {"ok": true, "videoId": "...", "secUid": "MS4w...", "nickname": "...", "profileUrl": "https://www.douyin.com/user/MS4w..."}
    {"ok": false, "error": "...", "videoId": "..."}

原理:
    1) 跟随短链 302 拿到视频 id（纯 HTTP，不执行 JS，最稳）
    2) 用真实 Edge（Playwright，持久化配置）+ 页面 DOM 里的作者区块取 sec_uid
       抖音接口需要 a_bogus 签名，纯 HTTP 拿不到作者，只能靠浏览器现场渲染
"""
import json
import os
import re
import sys
import urllib.request

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

HERE = os.path.dirname(os.path.abspath(__file__))
PROFILE = os.path.join(HERE, "_resolve_profile")


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False))


def pick_url(text):
    m = re.search(r"https?://[^\s，。、；）)】\"'<>]+", text or "")
    return m.group(0) if m else ""


def video_id_from(text):
    for pat in (r"/video/(\d{6,})", r"/note/(\d{6,})", r"modal_id=(\d{6,})", r"item_ids=(\d{6,})"):
        m = re.search(pat, text or "")
        if m:
            return m.group(1)
    return ""


def final_url(url, timeout=15):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.geturl()
    except Exception:
        return ""


def find_video_id(raw):
    vid = video_id_from(raw)
    if vid:
        return vid
    url = pick_url(raw)
    if not url:
        return ""
    landed = final_url(url)
    vid = video_id_from(landed)
    if vid:
        return vid
    # v.douyin.com 短链有时 302 到 iesdouyin 的 /share/video/<id>
    m = re.search(r"/share/video/(\d{6,})", landed or "")
    return m.group(1) if m else ""


EXTRACT_JS = """() => {
  const secFrom = (el) => {
    if (!el) return '';
    for (const a of el.querySelectorAll('a')) {
      const h = a.getAttribute('href') || '';
      const m = h.match(/\\/user\\/(MS4w[^?&#/]+)/);
      if (m) return m[1];
    }
    return '';
  };
  const box = document.querySelector('[data-e2e="user-info"]');
  let sec = secFrom(box);
  let nick = '';
  if (box) {
    // 昵称：作者区里指向 /user/MS4w 的链接内第一个 span 的文字（实测最稳）
    const nameEl = box.querySelector('a[href*="/user/MS4w"] span');
    if (nameEl) {
      // 只取纯文本节点，避开 span 里内嵌的「认证徽章」等标签
      const own = [...nameEl.childNodes]
        .filter(n => n.nodeType === 3)
        .map(n => (n.textContent || '').trim())
        .filter(Boolean).join('');
      nick = own || (nameEl.textContent || '').trim();
    }
    if (!nick) {
      // 兜底：第一个不是徽章/粉丝/获赞/关注/纯数字的叶子节点
      const bad = /^(认证徽章|粉丝|获赞|关注)$/;
      for (const e of box.querySelectorAll('*')) {
        const t = (e.textContent || '').trim();
        if (e.children.length === 0 && t && !bad.test(t) && !/^[\\d.万亿+]+$/.test(t) && t.length <= 30) {
          nick = t;
          break;
        }
      }
    }
  }
  if (!sec) {
    // 兜底：全页找唯一一个 MS4w 开头的 user 链接（排除 self）
    const set = new Set();
    for (const a of document.querySelectorAll('a[href*="/user/MS4w"]')) {
      const m = (a.getAttribute('href') || '').match(/\\/user\\/(MS4w[^?&#/]+)/);
      if (m) set.add(m[1]);
    }
    if (set.size === 1) sec = [...set][0];
  }
  return { secUid: sec, nickname: nick, hasBox: !!box, title: document.title || '' };
}"""


def resolve(vid):
    from playwright.sync_api import sync_playwright

    os.makedirs(PROFILE, exist_ok=True)
    attempts = 2
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            PROFILE, channel="msedge", headless=True, locale="zh-CN",
            user_agent=UA, viewport={"width": 1366, "height": 900},
        )
        try:
            pg = ctx.pages[0] if ctx.pages else ctx.new_page()
            last = {}
            for i in range(attempts):
                try:
                    pg.goto("https://www.douyin.com/video/%s" % vid,
                            wait_until="domcontentloaded", timeout=45000)
                    try:
                        pg.wait_for_selector('[data-e2e="user-info"]', state="attached", timeout=20000)
                    except Exception:
                        pass
                    info = pg.evaluate(EXTRACT_JS)
                    last = info
                    if info.get("secUid"):
                        return info
                    pg.wait_for_timeout(2500)
                except Exception as e:
                    last = {"error": str(e)[:200]}
            return last or {}
        finally:
            ctx.close()


def find_sec_uid(raw):
    """主页链接或裸 sec_uid 都能识别"""
    m = re.search(r"/user/(MS4w[A-Za-z0-9_\-]+)", raw or "")
    if m:
        return m.group(1)
    m = re.search(r"(MS4w[A-Za-z0-9_\-]{20,})", raw or "")
    return m.group(1) if m else ""


PROFILE_JS = """() => {
  const box = document.querySelector('[data-e2e="user-detail"]') || document.querySelector('[data-e2e="user-info"]');
  if (!box) return {nickname: '', hasBox: false, title: document.title || ''};
  const labels = /^(直播中|认证徽章|关注|粉丝|获赞|作品|喜欢|私信|已关注|举报)$/;
  const stop = /^(认证徽章|关注|粉丝|获赞)$/;
  let nick = '';
  for (const e of box.querySelectorAll('*')) {
    if (e.children.length) continue;
    const t = (e.textContent || '').trim();
    if (!t) continue;
    if (stop.test(t)) { if (nick) break; else continue; }
    if (labels.test(t)) continue;
    if (/^[\\d.万亿+]+$/.test(t)) continue;
    if (t.length < 2 || t.length > 30) continue;
    if (t.length > nick.length) nick = t;
  }
  return {nickname: nick, hasBox: true, title: document.title || ''};
}"""


def resolve_profile(sec):
    from playwright.sync_api import sync_playwright

    os.makedirs(PROFILE, exist_ok=True)
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            PROFILE, channel="msedge", headless=True, locale="zh-CN",
            user_agent=UA, viewport={"width": 1366, "height": 900},
        )
        try:
            pg = ctx.pages[0] if ctx.pages else ctx.new_page()
            last = {}
            for _ in range(2):
                try:
                    pg.goto("https://www.douyin.com/user/%s" % sec,
                            wait_until="domcontentloaded", timeout=45000)
                    try:
                        pg.wait_for_selector('[data-e2e="user-detail"]', state="attached", timeout=20000)
                    except Exception:
                        pass
                    info = pg.evaluate(PROFILE_JS)
                    last = info
                    if info.get("nickname"):
                        return info
                    pg.wait_for_timeout(2500)
                except Exception as e:
                    last = {"error": str(e)[:200]}
            return last or {}
        finally:
            ctx.close()


def main():
    raw = " ".join(sys.argv[1:]).replace("--json", "").strip()
    if not raw:
        emit({"ok": False, "error": "没有输入链接"})
        return

    # 主页链接 / 裸 sec_uid：直接取昵称
    sec = find_sec_uid(raw)
    if sec:
        try:
            info = resolve_profile(sec)
        except Exception as e:
            emit({"ok": False, "error": "浏览器解析失败: %s" % str(e)[:200]})
            return
        nick = (info.get("nickname") or "").strip()
        nick = re.sub(r"(授权|企业认证|官方账号|认证徽章)+$", "", nick).strip()
        if not nick:
            emit({"ok": False, "error": info.get("error") or "主页没返回昵称（可能被风控拦了，稍后重试）"})
            return
        emit({"ok": True, "secUid": sec, "nickname": nick,
              "profileUrl": "https://www.douyin.com/user/" + sec})
        return

    vid = find_video_id(raw)
    if not vid:
        emit({"ok": False, "error": "这条链接里没找到视频 ID（可能不是视频分享链接）"})
        return
    try:
        info = resolve(vid)
    except Exception as e:
        emit({"ok": False, "videoId": vid, "error": "浏览器解析失败: %s" % str(e)[:200]})
        return
    sec = info.get("secUid") or ""
    if not sec:
        emit({"ok": False, "videoId": vid,
              "error": info.get("error") or "页面没返回作者信息（可能被抖音风控拦了，稍后重试）"})
        return
    nick = (info.get("nickname") or "").strip()
    if not nick and info.get("title"):
        nick = info["title"].split(" - 抖音")[0].strip()
    # 去掉昵称尾部粘连的认证标签
    nick = re.sub(r"(授权|企业认证|官方账号|认证徽章)+$", "", nick).strip()
    emit({"ok": True, "videoId": vid, "secUid": sec, "nickname": nick,
          "profileUrl": "https://www.douyin.com/user/" + sec})


if __name__ == "__main__":
    main()