@echo off
setlocal
cd /d "%~dp0.."
if not exist "wrangler.jsonc" goto failed
if not exist "node_modules\wrangler\bin\wrangler.js" goto failed
if not exist ".wrangler" mkdir ".wrangler"
set "WRANGLER_LOG_PATH=%CD%\.wrangler\finish-no-bs-summary.log"
set "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false"
if not defined PLAYWRIGHT_BROWSERS_PATH if exist ".cache\playwright" set "PLAYWRIGHT_BROWSERS_PATH=%CD%\.cache\playwright"
node.exe "node_modules\wrangler\bin\wrangler.js" --version || goto failed
if /i "%~1"=="--check" exit /b 0

echo Running release checks before publishing to Cloudflare.
call npm.cmd run format:check || goto failed
call npm.cmd run typecheck || goto failed
call npm.cmd run types:check || goto failed
call npm.cmd test || goto failed
call npm.cmd run build || goto failed
call npm.cmd run check:bundles || goto failed
node.exe "node_modules\playwright\cli.js" install chromium || goto failed
call npm.cmd run smoke:a11y || goto failed
call npm.cmd run smoke:update || goto failed
call npm.cmd run smoke:extension || goto failed
call npm.cmd run smoke:extension-storage || goto failed
call npm.cmd run smoke:worker || goto failed
node.exe "node_modules\wrangler\bin\wrangler.js" deploy --dry-run || goto failed
if /i "%~1"=="--dry-run" exit /b 0

node.exe scripts/check-live-reconnect.mjs --preflight || goto failed
echo Publishing the verified Worker and web app to Cloudflare with your existing Wrangler login.
node.exe "node_modules\wrangler\bin\wrangler.js" deploy || goto deploy_failed
node.exe scripts/check-live-reconnect.mjs || goto live_failed

echo.
echo Release is live and passed the real-video test.
pause
exit /b 0

:failed
echo.
echo The checks stopped before production deployment. Leave this window open for the error.
pause
exit /b 1

:deploy_failed
echo.
echo Cloudflare did not confirm the deployment. Leave this window open for the error.
pause
exit /b 1

:live_failed
echo.
echo Cloudflare deployed, but the live test did not pass. Leave this window open for the error.
pause
exit /b 1
