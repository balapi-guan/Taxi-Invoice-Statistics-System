@echo off
chcp 65001 >nul
title 打车行程总结
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js，请先安装 Node.js 后重试。
  pause
  exit /b 1
)
node server.mjs
if errorlevel 1 pause
