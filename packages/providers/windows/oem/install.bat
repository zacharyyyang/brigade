@echo off
rem dockur/windows runs this once, as the last step of the unattended install (C:\OEM is this folder).
powershell -NoProfile -ExecutionPolicy Bypass -File C:\OEM\setup.ps1 > C:\OEM\setup.out 2>&1
