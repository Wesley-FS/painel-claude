@echo off
set "ALVO=%~dp0iniciar.cmd"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup')+'\Painel Claude.lnk');$s.TargetPath=$env:ALVO;$s.Arguments='--sem-abrir';$s.WindowStyle=7;$s.Save()" && echo Pronto: o painel vai iniciar junto com o Windows.
pause
