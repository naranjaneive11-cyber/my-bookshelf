@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ==========================================
echo   Notion Book Reading List Sync
echo ==========================================
echo.
node sync_notion.mjs
echo.
pause
