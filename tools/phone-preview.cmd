@echo off
rem Double-click this to run AccoFinder and get a web address to open on a phone.
rem It starts the account service and the web site, prints the address, and stops both
rem again when you close this window or press Ctrl+C.
title AccoFinder - phone preview
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0phone-preview.ps1"
echo.
pause
