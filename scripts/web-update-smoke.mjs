import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const projectDir = process.cwd();
const pwaDir = path.resolve(projectDir, 'dist/pwa');
const resultsDir = path.resolve(projectDir, 'results');
const firstUrl = 'https://www.youtube.com/watch?v=lz6FLIgzFps';
const secondUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const fixture = {
  outputVersion: 3,
  verdict: 'SKIM',
  reason:
    'Interesting medical claims, but the speaker repeats himself and drags the useful comparison out.',
  summary:
    '- **Main claim:** The speaker argues that underdeveloped jaws can restrict breathing during sleep and contribute to fatigue and concentration problems.\n\n- **Options discussed:** He compares surgery with appliances intended to widen the upper jaw, while acknowledging that evidence for changing adult bone without surgery is disputed.\n\n- **Practical takeaway:** Persistent breathing problems need a qualified professional, not one creator’s experience treated as a universal diagnosis.',
  videoId: 'lz6FLIgzFps',
  language: 'en',
  source: 'LIVE',
  timing: { transcriptMs: 10, summaryMs: 20, totalMs: 30 },
  retries: { transcript: 0, summary: 0 },
};

let serviceWorkerVersion = 1;
let shellUnavailable = false;
let failedShellRequests = 0;
let holdSummary = false;
let releaseHeldSummary;
let summaryRequests = 0;
let reconnectJobId;
let reconnectMode = false;
let reopenedForReconnect = false;
let canFinishReconnectJob = false;
let reconnectSubmissions = 0;
let reconnectPolls = 0;
const reconnectJobIds = new Set();
let releaseReconnectResponses;
const lostAcknowledgment = new Promise((resolve) => {
  releaseReconnectResponses = resolve;
});
const server = createStaticServer();
let browser;
let context;
let failure;
const report = {
  startedAt: new Date().toISOString(),
  checks: {},
};

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Static test server did not start.');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const page = await context.newPage();
  await page.goto(baseUrl);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForTimeout(500);
  await page.goto(baseUrl);
  await page.locator('h1').waitFor({ state: 'visible' });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  await page.locator('#url').fill(firstUrl);
  holdSummary = true;
  await page.locator('#submit').click();
  await page.locator('#cancel-request').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#status')?.textContent === 'Working…');
  await installUpdateRecorder(page, 'active-request');

  serviceWorkerVersion = 2;
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    await registration?.update();
  });
  await page.waitForFunction(() => globalThis.__nbsControllerChanges >= 1);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => globalThis.__nbsReloadMarker), 'active-request');
  assert.equal(await page.locator('#status').innerText(), 'Working…');
  assert.equal(await page.locator('#url').inputValue(), firstUrl);
  report.checks.noReloadDuringActiveRequest = true;

  const activeNavigation = page.waitForNavigation({ waitUntil: 'domcontentloaded' });
  holdSummary = false;
  assert.equal(typeof releaseHeldSummary, 'function');
  releaseHeldSummary();
  await activeNavigation;
  await page.locator('#result').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#url').inputValue(), firstUrl);
  assert.equal(await page.locator('#verdict').innerText(), 'SKIM');
  assert.match(await page.locator('#summary').innerText(), /qualified professional/iu);
  assert.equal(summaryRequests, 1);
  report.checks.resultAndInputRestoredAfterActiveUpdate = true;
  report.checks.noUnexpectedPaidRequest = true;

  await page.locator('#url').fill(secondUrl);
  assert.equal(await page.locator('#result').isHidden(), true);
  await installUpdateRecorder(page, 'idle-update');
  serviceWorkerVersion = 3;
  const idleNavigation = page.waitForNavigation({ waitUntil: 'domcontentloaded' });
  await page
    .evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration?.update();
    })
    .catch(() => undefined);
  await idleNavigation;
  await page.locator('h1').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#url').inputValue(), secondUrl);
  assert.equal(await page.locator('#result').isHidden(), true);
  assert.equal(summaryRequests, 1);
  report.checks.idleUpdatePreservesDraftWithoutRegeneration = true;
  const draft = 'Private draft for the current video. Keep the text in memory.';
  await page.locator('#paste-panel summary').click();
  await page.locator('#pasted-captions').fill(draft);
  await installUpdateRecorder(page, 'caption-draft');
  serviceWorkerVersion = 4;
  await page.evaluate(async () => {
    await (await navigator.serviceWorker.ready).update();
  });
  await page.waitForFunction(() => globalThis.__nbsControllerChanges >= 1);
  assert.equal(await page.locator('#pasted-captions').inputValue(), draft);
  assert.equal(
    await page.evaluate(() =>
      JSON.stringify([localStorage, sessionStorage]).includes('Private draft'),
    ),
    false,
  );
  assert.equal(summaryRequests, 1);
  report.checks.draftSurvivesUpdateWithoutStorage = true;

  await context.close();
  context = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const interrupted = await context.newPage();
  await interrupted.goto(baseUrl);
  await interrupted.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await interrupted.waitForFunction(() => navigator.serviceWorker.controller !== null);

  reconnectMode = true;
  await interrupted.locator('#url').fill(firstUrl);
  await interrupted.locator('#submit').click();
  await interrupted.waitForFunction(() => localStorage.getItem('nbs-pending-summary-job') !== null);
  await waitFor(() => reconnectSubmissions >= 1);
  await context.setOffline(true);
  await interrupted.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('Offline.'),
  );
  await interrupted.close();
  const submissionsBeforeReopen = reconnectSubmissions;
  reopenedForReconnect = true;
  releaseReconnectResponses();
  await context.setOffline(false);
  const reopened = await context.newPage();
  await reopened.goto(baseUrl);
  await waitFor(() => reconnectPolls >= 1);
  assert.equal(await reopened.locator('#url').inputValue(), firstUrl);
  assert.ok(reconnectSubmissions > submissionsBeforeReopen);
  canFinishReconnectJob = true;
  await reopened.locator('#result').waitFor({ state: 'visible' });
  assert.equal(await reopened.locator('#verdict').innerText(), 'SKIM');
  assert.ok(reconnectPolls >= 2);
  assert.deepEqual([...reconnectJobIds], [reconnectJobId]);
  assert.equal(
    await reopened.evaluate(() => localStorage.getItem('nbs-pending-summary-job')),
    null,
  );
  report.checks.resumedSameJobAfterLostAcknowledgmentOfflineAndReopen = true;

  shellUnavailable = true;
  const share = (url) => `${baseUrl}/share?launch=123#text=${encodeURIComponent(url)}&title=Saved`;
  await reopened.goto(share(secondUrl));
  await reopened.locator('#url').waitFor();
  assert.equal(await reopened.locator('#url').inputValue(), secondUrl);
  assert.equal(await reopened.locator('#title').inputValue(), 'Saved');
  assert.equal(reopened.url(), `${baseUrl}/share`);
  assert.ok(failedShellRequests > 0);
  report.checks.cachedShareSurvivesServerOutage = true;
  shellUnavailable = false;
  await context.setOffline(true);
  await reopened.goto(share(firstUrl));
  await reopened.locator('#url').waitFor();
  assert.equal(await reopened.locator('#url').inputValue(), firstUrl);
  assert.equal(await reopened.locator('#title').inputValue(), 'Saved');
  assert.equal(summaryRequests, 1);
  report.checks.cachedShareOpensOffline = true;

  await context.close();
  context = await browser.newContext({ serviceWorkers: 'block' });
  await checkAndroidUpdater(await context.newPage(), baseUrl);
  report.checks.androidUpdaterPollsOnlyDuringDownloads = true;
  report.checks.androidUpdaterResumesAfterInstaller = true;
} catch (error) {
  failure = error;
  report.failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  releaseReconnectResponses();
  await context?.close();
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  report.summaryRequests = summaryRequests;
  report.finishedAt = new Date().toISOString();
  await fs.mkdir(resultsDir, { recursive: true });
  const stamp = report.finishedAt.replace(/[:.]/gu, '-');
  const resultPath = path.join(resultsDir, `web-update-smoke-${stamp}.json`);
  await fs.writeFile(resultPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`Web update smoke result: ${resultPath}`);
  console.log(JSON.stringify(report, null, 2));
}

if (failure) throw failure;

async function checkAndroidUpdater(page, baseUrl) {
  await page.route('https://api.github.com/**', (route) =>
    route.fulfill({ json: { tag_name: 'android-v24' } }),
  );
  await page.addInitScript(() => {
    window.androidBridge = {};
    window.checks = 0;
    window.Capacitor = {
      PluginHeaders: [
        { name: 'App', methods: [{ name: 'getInfo', rtype: 'promise' }] },
        {
          name: 'AppUpdater',
          methods: ['getStatus', 'download', 'install'].map((name) => ({ name, rtype: 'promise' })),
        },
      ],
      async nativePromise(plugin, method) {
        if (plugin === 'App') return { build: '23' };
        if (method === 'download') return { status: 'downloading', progress: 20 };
        if (method === 'install') return { status: 'installing', progress: 100, build: 24 };
        window.checks++;
        if (window.checks === 1) return { status: 'idle', progress: 0 };
        if (window.checks === 2) {
          return new Promise((resolve) => {
            window.finishDownload = () => resolve({ status: 'ready', progress: 100, build: 24 });
          });
        }
        if (window.checks === 4)
          return new Promise((resolve) => {
            window.resolveStale = () => resolve({ status: 'failed', progress: 0 });
          });
        return { status: 'ready', progress: 100, build: 24 };
      },
    };
  });
  await page.goto(baseUrl);
  const settings = page.locator('#settings-button');
  const action = page.locator('#app-update-action');
  await settings.click();
  await page.waitForFunction(() => window.checks === 1);
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => window.checks), 1);
  await action.click();
  await page.waitForFunction(() => window.finishDownload !== undefined);
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => window.checks), 2);
  await page.evaluate(() => window.finishDownload());
  await page.getByText('Install build 24', { exact: true }).waitFor();
  await action.click();
  await page.getByText('Installer opened', { exact: true }).waitFor();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByText('Install build 24', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.checks), 3);

  await page.locator('#close-settings').click();
  await settings.click();
  await page.waitForFunction(() => window.resolveStale !== undefined);
  await page.locator('#close-settings').click();
  await settings.click();
  await page.waitForFunction(() => window.checks === 5);
  await page.evaluate(() => window.resolveStale());
  assert.equal(await action.innerText(), 'Install build 24');
}

async function installUpdateRecorder(page, marker) {
  await page.evaluate((value) => {
    globalThis.__nbsControllerChanges = 0;
    globalThis.__nbsReloadMarker = value;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      globalThis.__nbsControllerChanges += 1;
    });
  }, marker);
}

async function waitFor(condition) {
  for (let step = 0; step < 100; step += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for the summary job request.');
}

function createStaticServer() {
  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (shellUnavailable && (url.pathname === '/' || url.pathname === '/share')) {
      failedShellRequests++;
      response.writeHead(503).end('Test outage');
      return;
    }
    if (url.pathname === '/sw.js') {
      const worker = await fs.readFile(path.join(pwaDir, 'sw.js'), 'utf8');
      response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      response.setHeader('Cache-Control', 'no-store');
      response.end(`${worker}\n// smoke-version-${serviceWorkerVersion}\n`);
      return;
    }
    if (url.pathname === '/api/video-metadata') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ title: 'Update smoke video' }));
      return;
    }
    if (url.pathname === '/api/summary-job') {
      if (reconnectMode) {
        const id = request.headers['x-summary-job'];
        reconnectJobIds.add(id);
        if (request.method === 'POST') {
          reconnectSubmissions += 1;
          reconnectJobId ??= id;
          if (!reopenedForReconnect) {
            await lostAcknowledgment;
            response.destroy();
            return;
          }
        } else {
          reconnectPolls += 1;
        }
        if (!id || id !== reconnectJobId) {
          response.writeHead(409).end();
          return;
        }
        if (request.method === 'GET' && reconnectPolls === 1) {
          response.writeHead(502, { 'Content-Type': 'text/html' }).end('<h1>Bad gateway</h1>');
          return;
        }
        response.setHeader('Content-Type', 'application/json');
        if (canFinishReconnectJob)
          response.end(JSON.stringify({ status: 'done', result: fixture }));
        else response.writeHead(202).end(JSON.stringify({ status: 'running' }));
        return;
      }
      summaryRequests += 1;
      if (holdSummary) {
        await new Promise((resolve) => {
          releaseHeldSummary = () => {
            resolve();
          };
        });
      }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ status: 'done', result: fixture }));
      return;
    }

    const requested =
      url.pathname === '/' || url.pathname === '/share' ? 'index.html' : url.pathname.slice(1);
    const resolved = path.resolve(pwaDir, requested);
    const safeRoot = path.resolve(pwaDir) + path.sep;
    if (resolved !== path.resolve(pwaDir, 'index.html') && !resolved.startsWith(safeRoot)) {
      response.writeHead(400).end();
      return;
    }
    try {
      const body = await fs.readFile(resolved);
      response.setHeader('Content-Type', contentType(resolved));
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
}

function contentType(file) {
  switch (path.extname(file)) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
    case '.webmanifest':
      return 'application/json';
    case '.png':
      return 'image/png';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}
