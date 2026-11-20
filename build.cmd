@echo off
rem Builds dist\KaraFunOSC.exe from app.js + ui.html as a Node single executable.
rem Needs Node.js 22+ and internet access the first time (npx fetches postject).
setlocal
cd /d "%~dp0"
if not exist dist mkdir dist

node --experimental-sea-config sea-config.json || exit /b 1
for /f "delims=" %%n in ('node -p "process.execPath"') do copy /y "%%n" dist\KaraFunOSC.exe >nul || exit /b 1
call npx --yes postject@1.0.0-alpha.6 dist\KaraFunOSC.exe NODE_SEA_BLOB dist\sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 || exit /b 1
del dist\sea-prep.blob

echo.
echo Built dist\KaraFunOSC.exe
