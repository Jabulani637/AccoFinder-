@echo off
rem Double-click this to start the AccoFinder mobile app on this PC and get a web
rem address to open on a phone with the free Expo Go app. It checks the backend
rem services, this PC's network address and the firewall port, then starts the
rem dev server. Close this window or press Ctrl+C to stop it.
title AccoFinder - mobile app preview
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0app-preview.ps1"
echo.
pause
