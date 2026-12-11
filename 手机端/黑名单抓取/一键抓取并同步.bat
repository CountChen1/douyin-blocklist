@echo off
chcp 65001 >nul
title 抖音黑名单同步
cd /d "%~dp0"
set PYTHONIOENCODING=utf-8
set PY=C:\Users\Z\AppData\Local\Programs\Python\Python312\python.exe
if not exist "%PY%" set PY=python
"%PY%" phone_scan.py --push
echo.
echo 完成。名单已同步到电脑端面板（抖音拉黑管家 -> 手机同步来的黑名单）。
pause