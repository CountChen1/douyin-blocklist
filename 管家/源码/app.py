# -*- coding: utf-8 -*-
"""
抖音拉黑管家 —— 单窗口启动器
双击 exe：起本地服务 + 开一个无地址栏的应用窗口。
参数 --run <脚本> 用于内部子进程复用（打包后无法直接调 python）。
"""
import importlib
import os
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path

PORT = 8765

# 打包成无控制台 exe 时 stdout 是 None，print 会炸
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w", encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

FROZEN = bool(getattr(sys, "frozen", False))
BASE = Path(sys.executable).resolve().parent if FROZEN else Path(__file__).resolve().parent
if FROZEN and (BASE.parent / "blacklist.json").exists():   # onedir 布局：程序在 runtime 下，数据仍在工程根
    BASE = BASE.parent
sys.path.insert(0, str(BASE))


def port_open(port=PORT, host="127.0.0.1"):
    s = socket.socket()
    s.settimeout(0.35)
    try:
        s.connect((host, port))
        return True
    except Exception:
        return False
    finally:
        s.close()


def find_edge():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"):
        if os.path.exists(p):
            return p
    return None


def open_window(url):
    """用 Edge 的 app 模式开一个没有地址栏、没有标签页的窗口"""
    edge = find_edge()
    prof = BASE / "_app_profile"
    if edge:
        try:
            subprocess.Popen([edge, f"--app={url}", f"--user-data-dir={prof}",
                              "--window-size=1000,900", "--no-first-run",
                              "--no-default-browser-check"],
                             creationflags=0x08000000 if os.name == "nt" else 0)
            return
        except Exception:
            pass
    webbrowser.open(url)


def run_script(name, args):
    """子进程入口：app.exe --run web_blocker.py --debug"""
    mod = name[:-3] if name.endswith(".py") else name
    sys.argv = [name] + list(args)
    importlib.import_module(mod).main()


def main():
    argv = sys.argv[1:]
    if argv and argv[0] == "--run" and len(argv) >= 2:
        return run_script(argv[1], argv[2:])

    url = f"http://127.0.0.1:{PORT}/"
    if port_open():
        open_window(url)          # 已经跑着，只把窗口叫出来
        return

    import panel
    from http.server import ThreadingHTTPServer

    panel.PORT_NOW = PORT
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), panel.Handler)   # 同时接受本机和局域网（手机）访问
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    time.sleep(0.6)
    open_window(url)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()