@echo off
where node >nul 2>nul || (echo Instale o Node.js em https://nodejs.org e abra de novo. & pause & exit /b 1)
start "Painel Claude" /min node "%~dp0server.js" %*
