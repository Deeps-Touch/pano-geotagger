@echo off
chcp 65001 >nul
title GeoTag Studio
cd /d "%~dp0"

rem 1) bundled runtime inside this folder (Python + Pillow + piexif)
set "PY="
if exist ".venv\Scripts\python.exe" set "PY=.venv\Scripts\python.exe"

rem 2) fallback: find a system Python that can import Pillow
if not defined PY call :probe python
if not defined PY call :probe py

if not defined PY (
  echo.
  echo [ERROR] No Python runtime with Pillow was found.
  echo Keep the .venv folder next to start.bat, or run: pip install pillow piexif
  echo.
  pause
  exit /b 1
)

echo Runtime: %PY%
"%PY%" server.py %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo Server exited with code %RC%. Press any key to close.
  pause >nul
)
exit /b %RC%

:probe
"%~1" -c "import PIL" >nul 2>nul
if not errorlevel 1 set "PY=%~1"
exit /b 0
