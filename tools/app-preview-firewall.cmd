@echo off
rem Double-click this ONLY if app-preview says port 8081 is closed and the phone
rem cannot load the app. It asks Windows once for permission, then lets devices on
rem this wifi reach port 8081. Nothing is exposed to the internet. Undo with:
rem     powershell -ExecutionPolicy Bypass -File "%~dp0app-preview.ps1" -CloseFirewall
title AccoFinder - let the phone reach the app
echo.
echo  A blue "User Account Control" box should appear. Press Yes.
echo  If nothing appears, or you press No, port 8081 stays closed.
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0app-preview.ps1" -OpenFirewall
echo.
pause
