@echo off
rem Double-click this ONLY if the phone says it cannot reach the address that
rem phone-preview.cmd printed. It asks Windows once for permission, then lets devices on
rem this wifi reach the two preview ports, and starts the preview in this window.
rem Scope: those two ports, LocalSubnet only (not the internet). Undo with:
rem     powershell -ExecutionPolicy Bypass -File "%~dp0phone-preview.ps1" -CloseFirewall
title AccoFinder - allow the phone through Windows
echo.
echo  A blue "User Account Control" box should appear. Press Yes.
echo  If nothing appears, or you press No, the port stays closed and the phone
echo  will keep failing - the preview itself still works on this PC.
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0phone-preview.ps1" -OpenFirewall
echo.
pause
