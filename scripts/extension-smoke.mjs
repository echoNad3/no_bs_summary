import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const projectDir = process.cwd();
const pwaDir = path.resolve(projectDir, 'dist/pwa');
const extensionDir = path.resolve(projectDir, 'dist/extension');
const resultsDir = path.resolve(projectDir, 'results');
const screenshotDir = process.env.NBS_UI_SCREENSHOT_DIR;
const youtubeUrl = 'https://www.youtube.com/watch?v=EwMSGdE2bOQ';
const secondYoutubeUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const productionApiUrl = 'https://no-bs-summary.echonad3.workers.dev/api/summary-job';
const productionStatusUrl = 'https://no-bs-summary.echonad3.workers.dev/api/status';
const productionMetadataUrl = 'https://no-bs-summary.echonad3.workers.dev/api/video-metadata';
const rawCaptionText = '  Original  captions \n[Music]\n[Music]\nLast line. ';
let baseUrl = '';
let localJobUrl = '';
let localStatusUrl = '';
let extensionRegenerationCalls = 0;
const resumedJobRequests = [];
let resumeResultReady = false;
const summaryFixture = {
  outputVersion: 3,
  verdict: 'SKIM',
  reason:
    'Interesting medical and structural insights, but buried under self-indulgent, rambling personal anecdotes and repetitive sponsorship filler.',
  summary:
    '- **Main claim:** The speaker argues that underdeveloped jaws can restrict breathing during sleep and contribute to fatigue and poor concentration.\n\n- **Options discussed:** He compares surgery with appliances intended to widen the upper jaw, while acknowledging that evidence for changing adult bone without surgery is disputed.\n\n- **Practical takeaway:** Persistent breathing problems need a qualified professional, not one creator’s experience treated as a universal diagnosis.',
  videoId: 'EwMSGdE2bOQ',
  startSeconds: [0, 75, 120],
  language: 'en',
  source: 'CACHED',
  timing: { transcriptMs: 8, summaryMs: 14, totalMs: 22 },
  retries: { transcript: 0, summary: 0 },
};
const regeneratedFixture = {
  ...summaryFixture,
  source: 'LIVE',
  reason:
    'The useful comparison is clearer now, though the medical claims still need professional context.',
  summary:
    '- **Fresh result:** The speaker links restricted nighttime breathing with fatigue and concentration problems, but presents this as his argument rather than settled fact.\n\n- **Treatment tradeoff:** Surgery can physically widen the airway; adult expansion appliances are less invasive but have more disputed evidence.\n\n- **What matters:** Anyone with persistent breathing trouble should get qualified medical assessment instead of copying a creator’s treatment plan.',
};
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nbs-extension-smoke-'));
const server = createStaticServer(pwaDir);
const startedAt = new Date().toISOString();

const report = {
  startedAt,
  extensionDir,
  userDataDir,
  isolatedProfile: true,
  transcriptApiRequests: 0,
  checks: {},
  output: undefined,
  diagnostics: undefined,
  manualChromeCheck:
    'Clicking the toolbar action and seeing a native side-panel surface still requires one manual Chrome check; this harness verifies the configured action behavior and the real side-panel document.',
};

let context;
let failure;

try {
  await fs.access(path.join(extensionDir, 'manifest.json'));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Static test server did not start.');
  baseUrl = `http://127.0.0.1:${address.port}`;
  localJobUrl = `${baseUrl}/api/summary-job`;
  localStatusUrl = `${baseUrl}/api/status`;

  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });

  const consoleErrors = [];
  const pageErrors = [];
  const requestFailures = [];
  const responses = [];
  const requests = [];

  const watchPage = (page) => {
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') {
        consoleErrors.push({ type: message.type(), text: message.text(), url: page.url() });
      }
    });
    page.on('pageerror', (error) => pageErrors.push({ message: error.message, url: page.url() }));
    page.on('request', (request) => requests.push(request.url()));
    page.on('requestfailed', (request) =>
      requestFailures.push({
        url: request.url(),
        errorText: request.failure()?.errorText ?? 'unknown',
      }),
    );
    page.on('response', (response) => {
      if (response.status() >= 400)
        responses.push({ url: response.url(), status: response.status() });
    });
  };

  for (const page of context.pages()) watchPage(page);
  context.on('page', watchPage);
  for (const origin of [baseUrl, new URL(productionApiUrl).origin]) {
    await context.route(`${origin}/api/transcript?*`, (route) =>
      route.fulfill({ json: { text: rawCaptionText, language: 'en' } }),
    );
  }

  await context.route('https://www.youtube.com/**', async (route) => {
    const isSecondVideo = route.request().url().includes('dQw4w9WgXcQ');
    const title = isSecondVideo ? 'Rick Astley Smoke' : 'PyroLIVE Smoke';
    await route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><title>${title} - YouTube</title><h1>${title}</h1>`,
    });
  });

  await context.route('https://i.ytimg.com/**', async (route) => {
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#242933"/></svg>',
    });
  });

  await context.route(
    'https://api.github.com/repos/echoNad3/no_bs_summary/releases/latest',
    async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          tag_name: 'android-v80',
          name: 'Android APK build 80',
          published_at: '2026-08-10T00:00:00.000Z',
        }),
      });
    },
  );

  await context.route(localJobUrl, async (route) => {
    const input = route.request().postDataJSON();
    if (input?.regenerate === true) await new Promise((resolve) => setTimeout(resolve, 150));
    await route.fulfill({
      status: 200,
      json: {
        status: 'done',
        result: input?.regenerate === true ? regeneratedFixture : summaryFixture,
      },
    });
  });
  await context.route(localStatusUrl, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'ok',
        access: route.request().headers()['x-app-password'] === 'wrong' ? 'free' : 'owner',
        captionCredits: { fetchtranscript: 7, supadata: 0 },
        captionCheckedAt: { fetchtranscript: Date.now(), supadata: Date.now() },
        dailyGeneration:
          route.request().headers()['x-app-password'] === 'wrong'
            ? null
            : {
                used: 0,
                limit: 100,
                remaining: 100,
                resetsAt: '2026-08-30T00:00:00.000Z',
              },
        freeGeneration: {
          user: {
            used: 0,
            limit: 5,
            remaining: 5,
            resetsAt: '2026-09-01T00:00:00.000Z',
          },
          shared: {
            used: 0,
            limit: 50,
            remaining: 50,
            resetsAt: '2026-09-01T00:00:00.000Z',
          },
        },
      }),
    });
  });

  let worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 10_000 });
  const extensionId = new URL(worker.url()).host;
  assert.match(extensionId, /^[a-p]{32}$/u);

  const panelBehavior = await worker.evaluate(async () => chrome.sidePanel.getPanelBehavior());
  assert.equal(panelBehavior.openPanelOnActionClick, true);
  report.checks.sidePanelActionConfigured = true;

  const pwaPage = await context.newPage();
  await pwaPage.setViewportSize({ width: 412, height: 915 });
  await pwaPage.goto(`${baseUrl}/`);
  await pwaPage.evaluate(() => navigator.serviceWorker.ready);
  await pwaPage.waitForTimeout(500);
  await pwaPage.goto(`${baseUrl}/`);
  await pwaPage.locator('h1').waitFor({ state: 'visible' });
  assert.equal(await pwaPage.locator('h1').innerText(), 'No BS Summary');
  await pwaPage.locator('#url').fill(youtubeUrl);
  await assertRawTranscriptCopy(pwaPage);
  report.checks.pwaCopiesRawTranscript = true;
  const pwaSettings = pwaPage.locator('#settings-dialog');
  assert.equal(await pwaSettings.isVisible(), false);
  await pwaPage.locator('#settings-button').click();
  assert.equal(await pwaSettings.isVisible(), true);
  await pwaPage.locator('#password').fill('wrong');
  await pwaPage.locator('#test-connection').click();
  await waitForText(
    pwaPage.locator('#connection-status'),
    'Incorrect owner password. Clear it for guest access.',
  );
  assert.equal(await pwaPage.locator('#caption-balances').isHidden(), true);
  await pwaPage.locator('#password').fill('test-password');
  await pwaPage.locator('#text-size').selectOption('large');
  assert.equal(await pwaPage.locator('html').getAttribute('data-text-size'), 'large');
  await pwaPage.locator('#test-connection').click();
  await waitForText(pwaPage.locator('#connection-status'), 'Connected · 100/100 daily remaining');
  assert.equal(await pwaPage.locator('#connection-status').getAttribute('data-state'), 'success');
  await waitForText(pwaPage.locator('#fetchtranscript-left'), 'Low · 7 left');
  await waitForText(pwaPage.locator('#supadata-left'), 'Empty');
  assert.match(await pwaPage.locator('#fetchtranscript-checked').innerText(), /Last checked/);
  report.checks.ownerBalanceWarning = true;
  await waitForText(pwaPage.locator('#free-user-usage'), '5/5 left');
  await waitForText(pwaPage.locator('#free-shared-usage'), '50/50 left');
  assert.equal(
    await pwaPage
      .locator('#settings-dialog a[href*="support.google.com/youtube/answer/15930243"]')
      .isVisible(),
    true,
  );
  assert.equal(
    await pwaPage.locator('#settings-dialog a[href*="github.com/echoNad3"]').isVisible(),
    true,
  );
  await waitForText(pwaPage.locator('#android-update-status'), 'APK available.');
  await assertSettingsPolish(pwaPage, true);
  await pwaPage.locator('#close-settings').click();
  await assertHeaderControlsAligned(pwaPage);
  await assertBrandArtworkCentered(pwaPage);
  await assertNoHorizontalOverflow(pwaPage);
  await pwaPage.locator('#url').fill(youtubeUrl);
  await pwaPage.locator('#video-thumbnail').waitFor({ state: 'visible' });
  await waitForText(pwaPage.locator('#preview-title'), 'PyroLIVE Metadata');
  await installLoadingRecorder(pwaPage);
  const pwaResponsePromise = waitForSummaryResponse(pwaPage);
  await pwaPage.locator('#submit').click();
  const { result: pwaPayload } = await (await pwaResponsePromise).json();
  await pwaPage.locator('#result').waitFor({ state: 'visible', timeout: 20_000 });
  await assertLoadingRecorded(pwaPage);
  assert.equal(await pwaSettings.isHidden(), true);
  const pwaOutput = await readRenderedOutput(pwaPage);
  assertSummaryOutput(pwaOutput);
  await assertPlainSummary(pwaPage);
  await assertResultPolish(pwaPage);
  assert.equal(await pwaPage.locator('#reading-stats').count(), 0);
  assert.equal(await pwaPage.locator('#meta').count(), 0);
  const pwaRegeneration = waitForSummaryResponse(pwaPage);
  await pwaPage.locator('#regenerate').click();
  await waitForText(pwaPage.locator('#status'), 'Regenerating…');
  assert.equal(await pwaPage.locator('#result').isVisible(), true);
  assert.equal((await readRenderedOutput(pwaPage)).summary, pwaOutput.summary);
  const pwaRegenerationResponse = await pwaRegeneration;
  assert.equal(pwaRegenerationResponse.request().postDataJSON().regenerate, true);
  await waitForText(pwaPage.locator('#status'), 'Fresh summary ready.');
  assert.match((await readRenderedOutput(pwaPage)).summary, /Fresh result/iu);
  report.checks.pwaRegeneration = true;
  await pwaPage.reload();
  await pwaPage.locator('#result').waitFor({ state: 'visible' });
  assert.equal(await pwaPage.locator('#url').inputValue(), youtubeUrl);

  const cancelPage = await context.newPage();
  await cancelPage.goto(`${baseUrl}/`);
  let releaseHeldRequest;
  const heldRequest = new Promise((resolve) => {
    releaseHeldRequest = resolve;
  });
  await cancelPage.route(localJobUrl, async (route) => {
    await heldRequest;
    try {
      await route.fulfill({
        status: 200,
        json: { status: 'done', result: pwaPayload },
      });
    } catch {
      // The request is expected to be aborted by the Stop waiting button.
    }
  });
  await cancelPage.locator('#url').fill(youtubeUrl);
  await cancelPage.locator('#submit').click();
  await cancelPage.locator('#cancel-request').waitFor({ state: 'visible' });
  await cancelPage.locator('#cancel-request').click();
  await waitForText(cancelPage.locator('#status'), 'Tap Cut the BS to resume.');
  assert.equal(await cancelPage.locator('#submit').isEnabled(), true);
  assert.equal(await cancelPage.locator('#cancel-request').isHidden(), true);
  releaseHeldRequest();
  await cancelPage.close();
  report.checks.androidViewport = true;
  report.checks.cleanResultLayout = true;
  report.checks.centeredBrandArtwork = true;
  report.checks.instructionsTextSizeAndConnection = true;
  report.checks.thumbnailAndNativeShare = true;
  report.checks.pwaLastResultRestored = true;
  report.checks.cancelRequest = true;
  report.checks.pwaSummarySubmission = true;

  // Keep the extension on its shipped production URL while returning the same
  // already-proven local payload. This avoids both paid calls and release-only
  // localhost permissions.
  await context.route(productionApiUrl, async (route) => {
    const request = route.request();
    const input = request.postDataJSON();
    const id = request.headers()['x-summary-job'];
    if (input?.url === secondYoutubeUrl || (id && resumedJobRequests[0]?.id === id)) {
      resumedJobRequests.push({ id, method: request.method() });
      await route.fulfill({
        status: resumeResultReady ? 200 : 202,
        headers: { 'access-control-allow-origin': '*' },
        json: resumeResultReady
          ? { status: 'done', result: { ...pwaPayload, videoId: 'dQw4w9WgXcQ' } }
          : { status: 'running', stage: 'captions' },
      });
      return;
    }
    if (input?.regenerate === true) {
      extensionRegenerationCalls += 1;
      if (extensionRegenerationCalls === 2) {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          headers: { 'access-control-allow-origin': '*' },
          body: JSON.stringify({
            error: {
              code: 'SUMMARY_FAILED',
              message: 'Could not create a fresh summary. Try again.',
            },
          }),
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      json: {
        status: 'done',
        result: input?.regenerate === true ? regeneratedFixture : pwaPayload,
      },
    });
  });
  await context.route(productionStatusUrl, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({
        status: 'ok',
        access: route.request().headers()['x-app-password'] === 'wrong' ? 'free' : 'owner',
        captionCredits: { fetchtranscript: 7, supadata: 0 },
        captionCheckedAt: { fetchtranscript: Date.now(), supadata: Date.now() },
        dailyGeneration:
          route.request().headers()['x-app-password'] === 'wrong'
            ? null
            : {
                used: 4,
                limit: 100,
                remaining: 96,
                resetsAt: '2026-08-09T00:00:00.000Z',
              },
        freeGeneration: {
          user: {
            used: 1,
            limit: 5,
            remaining: 4,
            resetsAt: '2026-09-01T00:00:00.000Z',
          },
          shared: {
            used: 8,
            limit: 50,
            remaining: 42,
            resetsAt: '2026-09-01T00:00:00.000Z',
          },
        },
      }),
    });
  });
  await context.route(`${productionMetadataUrl}?*`, async (route) => {
    const videoId = new URL(route.request().url()).searchParams.get('id');
    const title = videoId === 'dQw4w9WgXcQ' ? 'Rick Astley Metadata' : 'PyroLIVE Metadata';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ title }),
    });
  });

  const youtubePage = await context.newPage();
  await youtubePage.goto(youtubeUrl);
  assert.equal(await youtubePage.title(), 'PyroLIVE Smoke - YouTube');

  const sidePanelPage = await context.newPage();
  await sidePanelPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await sidePanelPage.locator('h1').waitFor({ state: 'visible' });
  assert.equal(await sidePanelPage.locator('h1').innerText(), 'No BS Summary');
  report.checks.sidePanelDocumentOpened = true;

  await youtubePage.bringToFront();
  const urlInput = sidePanelPage.locator('#url');
  const titleInput = sidePanelPage.locator('#title');
  const detectedTitle = sidePanelPage.locator('#detected-title');
  const settingsDialog = sidePanelPage.locator('#settings-dialog');
  await waitForValue(urlInput, youtubeUrl);
  assert.equal(await titleInput.inputValue(), 'PyroLIVE Smoke');
  assert.equal(await detectedTitle.innerText(), 'PyroLIVE Smoke');
  assert.equal(await settingsDialog.isVisible(), false);
  assert.equal(await urlInput.isHidden(), true);
  await sidePanelPage.locator('#settings-button').click();
  assert.equal(await settingsDialog.isVisible(), true);
  await sidePanelPage.locator('#password').fill('test-password');
  await sidePanelPage.locator('#video-thumbnail').waitFor({ state: 'visible' });
  await sidePanelPage.locator('#text-size').selectOption('extra-large');
  assert.equal(await sidePanelPage.locator('html').getAttribute('data-text-size'), 'extra-large');
  await sidePanelPage.locator('#test-connection').click();
  await waitForText(
    sidePanelPage.locator('#connection-status'),
    'Connected · 96/100 daily remaining',
  );
  assert.equal(
    await sidePanelPage.locator('#connection-status').getAttribute('data-state'),
    'success',
  );
  await waitForText(sidePanelPage.locator('#free-user-usage'), '4/5 left');
  await waitForText(sidePanelPage.locator('#free-shared-usage'), '42/50 left');
  assert.equal(
    await sidePanelPage
      .locator('#settings-dialog a[href*="support.google.com/youtube/answer/15930243"]')
      .isVisible(),
    true,
  );
  assert.equal(
    await sidePanelPage.locator('#settings-dialog a[href*="github.com/echoNad3"]').isVisible(),
    true,
  );
  await sidePanelPage.locator('#close-settings').click();
  await assertHeaderControlsAligned(sidePanelPage);
  await assertBrandArtworkCentered(sidePanelPage);
  report.checks.currentYouTubeUrlDetected = true;
  report.checks.detectedTitleReplacesUrl = true;
  report.checks.alignedHeaderIcons = true;

  report.checks.productionBackendConfigured = true;
  await assertRawTranscriptCopy(sidePanelPage);
  report.checks.extensionCopiesRawTranscript = true;

  const submit = sidePanelPage.locator('#submit');
  const status = sidePanelPage.locator('#status');
  await installLoadingRecorder(sidePanelPage);
  const extensionResponsePromise = waitForSummaryResponse(sidePanelPage, productionApiUrl);
  await submit.click();
  const { result: extensionPayload } = await (await extensionResponsePromise).json();

  const result = sidePanelPage.locator('#result');
  await result.waitFor({ state: 'visible', timeout: 20_000 });
  await assertLoadingRecorded(sidePanelPage);
  const extensionOutput = await readRenderedOutput(sidePanelPage);
  assertSummaryOutput(extensionOutput);
  await assertPlainSummary(sidePanelPage);
  assert.equal(
    await sidePanelPage.locator('#summary .summary-timestamp').nth(1).getAttribute('href'),
    'https://www.youtube.com/watch?v=EwMSGdE2bOQ&t=75s',
  );
  await assertResultPolish(sidePanelPage);
  assert.equal(await submit.isEnabled(), true);
  assert.equal(await status.innerText(), 'Summary ready.');
  assert.equal(await settingsDialog.isHidden(), true);
  assert.equal(await sidePanelPage.locator('header').isVisible(), true);
  const extensionRegeneration = waitForSummaryResponse(sidePanelPage, productionApiUrl);
  await sidePanelPage.locator('#regenerate').click();
  await waitForText(status, 'Regenerating…');
  assert.equal(await result.isVisible(), true);
  assert.equal((await readRenderedOutput(sidePanelPage)).summary, extensionOutput.summary);
  const extensionRegenerationResponse = await extensionRegeneration;
  assert.equal(extensionRegenerationResponse.request().postDataJSON().regenerate, true);
  await waitForText(status, 'Fresh summary ready.');
  const freshExtensionOutput = await readRenderedOutput(sidePanelPage);
  assert.match(freshExtensionOutput.summary, /Fresh result/iu);
  report.checks.extensionRegeneration = true;
  const failedRegeneration = sidePanelPage.waitForResponse(
    (response) => response.url() === productionApiUrl && response.status() === 502,
  );
  await sidePanelPage.locator('#regenerate').click();
  await failedRegeneration;
  await waitForText(status, 'Could not create a fresh summary. Try again.');
  assert.equal((await readRenderedOutput(sidePanelPage)).summary, freshExtensionOutput.summary);
  assert.equal(await result.isVisible(), true);
  const retriedRegeneration = waitForSummaryResponse(sidePanelPage, productionApiUrl);
  await sidePanelPage.locator('#retry-request').click();
  const retriedRegenerationResponse = await retriedRegeneration;
  assert.equal(retriedRegenerationResponse.request().postDataJSON().regenerate, true);
  await waitForText(status, 'Fresh summary ready.');
  report.checks.failedRegenerationPreservesResultAndRetriesFresh = true;
  const [buttonWidth, formWidth] = await Promise.all([
    submit.evaluate((element) => element.getBoundingClientRect().width),
    sidePanelPage
      .locator('#summary-form')
      .evaluate((element) => element.getBoundingClientRect().width),
  ]);
  assert.ok(buttonWidth > formWidth * 0.8);
  await sidePanelPage.setViewportSize({ width: 320, height: 800 });
  await assertNoHorizontalOverflow(sidePanelPage);
  assert.equal(
    await sidePanelPage
      .locator('h1')
      .evaluate((heading) => heading.scrollWidth <= heading.clientWidth),
    true,
  );
  if (screenshotDir) {
    await fs.mkdir(screenshotDir, { recursive: true });
    await sidePanelPage.screenshot({
      path: path.join(screenshotDir, 'extension-summary-320x800.png'),
      fullPage: true,
    });
  }
  await sidePanelPage.locator('#settings-button').click();
  await assertSettingsPolish(sidePanelPage, true);
  await sidePanelPage.locator('#close-settings').click();
  assert.deepEqual(extensionPayload, pwaPayload);
  assert.deepEqual(extensionOutput, pwaOutput);
  report.checks.loadingState = true;
  report.checks.summarySubmission = true;
  report.checks.cachedPyroLiveResult = true;
  report.checks.verdictReasonAndSummary = true;
  report.checks.crossClientSavedResult = true;
  report.checks.stableComposerLayout = true;
  report.checks.narrowSidePanel = true;
  report.checks.extensionInstructionsTextSizeAndConnection = true;
  report.output = { pwa: pwaOutput, extension: extensionOutput };

  await sidePanelPage.reload();
  await result.waitFor({ state: 'visible' });
  assert.equal(await urlInput.inputValue(), youtubeUrl);
  report.checks.extensionLastResultRestored = true;

  const sameVideoUrl = `${youtubeUrl}&t=30`;
  await youtubePage.goto(sameVideoUrl);
  await waitForValue(urlInput, sameVideoUrl);
  assert.equal(await result.isVisible(), true);
  report.checks.sameVideoNavigationKeepsResult = true;

  const secondYoutubePage = await context.newPage();
  await secondYoutubePage.goto(secondYoutubeUrl);
  await secondYoutubePage.bringToFront();
  assert.equal(await secondYoutubePage.title(), 'Rick Astley Smoke - YouTube');
  await waitForValue(urlInput, secondYoutubeUrl);
  await waitForText(detectedTitle, 'Rick Astley Smoke');
  assert.equal(await result.isHidden(), true);
  assert.equal(await settingsDialog.isHidden(), true);
  await youtubePage.bringToFront();
  await waitForValue(urlInput, sameVideoUrl);
  assert.equal(await result.isVisible(), true);
  await secondYoutubePage.close();
  report.checks.activeYouTubeTabRefresh = true;
  report.checks.savedSummaryRestoredOnTabReturn = true;

  const resumePage = await context.newPage();
  await resumePage.goto(secondYoutubeUrl);
  await resumePage.bringToFront();
  await waitForValue(urlInput, secondYoutubeUrl);
  await submit.click();
  await waitForText(status, 'Fetching captions…');
  await youtubePage.bringToFront();
  await waitForValue(urlInput, sameVideoUrl);
  await resumePage.bringToFront();
  await waitForValue(urlInput, secondYoutubeUrl);
  await sidePanelPage.reload();
  resumeResultReady = true;
  await waitForText(status, 'Summary ready.');
  assert.equal(new Set(resumedJobRequests.map(({ id }) => id)).size, 1);
  assert.ok(resumedJobRequests[0].id);
  assert.equal(resumedJobRequests.filter(({ method }) => method === 'POST').length, 1);
  await resumePage.close();
  report.checks.sameExtensionJobSurvivesTabSwitchAndReload = true;

  await youtubePage.goto('https://www.youtube.com/');
  await youtubePage.bringToFront();
  await waitForText(detectedTitle, 'No YouTube video detected');
  await urlInput.waitFor({ state: 'visible' });
  await urlInput.fill(secondYoutubeUrl);
  await waitForValue(titleInput, 'Rick Astley Metadata');
  report.checks.manualLinkTitleLookup = true;
  await urlInput.fill('https://example.com');
  await submit.click();
  await waitForText(status, 'Paste a valid YouTube video link.');
  assert.equal(await sidePanelPage.locator('#error-actions').isVisible(), true);
  await sidePanelPage.evaluate(() => {
    globalThis.__nbsCopiedDiagnostics = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          globalThis.__nbsCopiedDiagnostics = text;
        },
      },
    });
  });
  await sidePanelPage.locator('#copy-diagnostics').click();
  assert.equal(await sidePanelPage.locator('#copy-diagnostics').innerText(), 'Copied diagnostics');
  const copiedDiagnostics = await sidePanelPage.evaluate(
    () => globalThis.__nbsCopiedDiagnostics ?? '',
  );
  assert.match(copiedDiagnostics, /Code: INVALID_VIDEO_URL/u);
  assert.doesNotMatch(copiedDiagnostics, /example\.com/u);
  await sidePanelPage.locator('#retry-request').click();
  assert.equal(await result.isHidden(), true);
  assert.equal(await submit.isEnabled(), true);
  assert.equal(await submit.innerText(), 'Cut the BS');
  report.checks.errorState = true;
  report.checks.safeDiagnostics = true;

  for (const page of [pwaPage, sidePanelPage]) {
    const sample = '0:00\nPrivate caption text for the pasted transcript smoke check.';
    await page.route('**/api/summarize-transcript', async (route) => {
      const body = route.request().postDataJSON();
      assert.equal(body.transcript, sample);
      assert.equal(body.url, youtubeUrl);
      await route.fulfill({
        status: 200,
        json: summaryFixture,
        headers: { 'access-control-allow-origin': '*' },
      });
    });
    await page.locator('#url').fill('');
    await page.locator('#paste-panel summary').click();
    const paste = page.locator('#pasted-captions');
    await paste.evaluate((field) => {
      field.value = 'x'.repeat(300001);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal((await paste.inputValue()).length, 300001);
    assert.equal(await page.locator('#submit').isDisabled(), true);
    assert.match(await page.locator('#paste-count').innerText(), /Nothing was cut/);
    await paste.fill(sample);
    const before = requests.filter((u) => u.includes('/api/transcript?')).length;
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            globalThis.__nbsRawCopy = text;
            await new Promise((resolve) => {
              globalThis.__finishCopy = resolve;
            });
          },
        },
      });
    });
    await page.locator('#copy-transcript').click();
    await page.waitForFunction(() => !!globalThis.__finishCopy);
    assert.equal(await page.locator('#submit').isDisabled(), true);
    await page.evaluate(() => globalThis.__finishCopy());
    await waitForText(page.locator('#transcript-status'), 'Transcript copied.');
    assert.equal(await page.evaluate(() => globalThis.__nbsRawCopy), sample);
    assert.equal(requests.filter((u) => u.includes('/api/transcript?')).length, before);
    await page.locator('#url').fill(youtubeUrl + '&t=60');
    await page.locator('#url').fill(youtubeUrl);
    assert.equal(await paste.inputValue(), sample);
    await assertNoHorizontalOverflow(page);
    await page.locator('#submit').click();
    await waitForText(page.locator('#status'), 'Summary ready.');
    assert.equal(
      await page.evaluate(() => JSON.stringify(localStorage).includes('Private caption text')),
      false,
    );
    await page.locator('#url').fill(secondYoutubeUrl);
    assert.equal(await page.locator('#pasted-captions').inputValue(), '');
    await page.route(
      '**/api/summary-job',
      (route) =>
        route.fulfill({
          status: 503,
          headers: { 'access-control-allow-origin': '*' },
          json: {
            error: {
              code: 'CAPTION_SERVICE_CREDITS_EXHAUSTED',
              message: 'Paste the transcript instead.',
            },
          },
        }),
      { times: 1 },
    );
    await page.locator('#submit').click();
    await waitForText(page.locator('#status'), 'Paste the transcript instead.');
    assert.equal(await page.locator('#retry-request').isHidden(), true);
    assert.equal(await paste.isVisible(), true);
    assert.equal(await page.locator('#submit').innerText(), 'Paste transcript');
    await page.locator('#submit').click();
    assert.equal(await paste.evaluate((field) => document.activeElement === field), true);
    await paste.fill(sample);
    assert.equal(await page.locator('#submit').innerText(), 'Summarize pasted text');
    await paste.fill('');
  }
  report.checks.pastedCaptions = true;
  const sharedPage = await context.newPage();
  await sharedPage.setViewportSize({ width: 412, height: 915 });
  await sharedPage.goto(
    `${baseUrl}/share?title=Shared+video+-+YouTube&text=${encodeURIComponent(youtubeUrl)}`,
  );
  await waitForValue(sharedPage.locator('#url'), youtubeUrl);
  assert.equal(await sharedPage.locator('#title').inputValue(), 'Shared video');
  assert.equal(new URL(sharedPage.url()).search, '');
  await assertNoHorizontalOverflow(sharedPage);
  await sharedPage.goto(
    `${baseUrl}/share?launch=123#title=Native+share&text=${encodeURIComponent('Watch ' + secondYoutubeUrl)}`,
  );
  await waitForValue(sharedPage.locator('#url'), secondYoutubeUrl);
  assert.equal(await sharedPage.locator('#title').inputValue(), 'Native share');
  assert.equal(sharedPage.url(), baseUrl + '/share');
  report.checks.androidShareTarget = true;

  const desktopPage = await context.newPage();
  await desktopPage.setViewportSize({ width: 1440, height: 1000 });
  await desktopPage.goto(`${baseUrl}/`);
  await desktopPage.locator('h1').waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(desktopPage);
  const desktopShellWidth = await desktopPage
    .locator('.app-shell')
    .evaluate((element) => element.getBoundingClientRect().width);
  assert.ok(desktopShellWidth >= 700 && desktopShellWidth <= 740, `${desktopShellWidth}`);
  report.checks.desktopPwaViewport = true;

  await pwaPage.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);
  await pwaPage.waitForFunction(() => !navigator.onLine);
  await waitForText(pwaPage.locator('#status'), 'Offline. Summaries need a connection.');
  assert.equal(await pwaPage.locator('#submit').isDisabled(), true);
  await pwaPage.reload({ waitUntil: 'domcontentloaded' });
  assert.equal(await pwaPage.locator('h1').innerText(), 'No BS Summary');
  assert.equal(await pwaPage.locator('html').getAttribute('data-text-size'), 'large');
  await context.setOffline(false);
  report.checks.firstOfflineLaunch = true;

  const transcriptRequests = requests.filter((url) =>
    /transcriptapi\.com|api\.supadata\.ai|api\.fetchtranscript\.com/iu.test(url),
  );
  report.transcriptApiRequests = transcriptRequests.length;
  assert.deepEqual(transcriptRequests, []);
  assert.deepEqual(pageErrors, []);
  const unexpectedRequestFailures = requestFailures.filter(
    ({ url, errorText }) =>
      !url.startsWith('http://local.adguard.org/') &&
      !((url === localJobUrl || url === productionApiUrl) && errorText === 'net::ERR_ABORTED'),
  );
  assert.deepEqual(unexpectedRequestFailures, []);

  const unexpectedResponses = responses.filter(
    ({ url, status }) =>
      !(url === productionApiUrl && status === 502) &&
      !([productionApiUrl, localJobUrl].includes(url) && status === 503),
  );
  assert.deepEqual(unexpectedResponses, []);
  const unexpectedConsoleErrors = consoleErrors.filter(
    ({ text, url }) =>
      !/Failed to load resource.*400 \(Bad Request\)/iu.test(text) &&
      !/Failed to load resource.*503 \(Service Unavailable\)/iu.test(text) &&
      !/Failed to load resource.*502 \(Bad Gateway\)/iu.test(text) &&
      !(url === `${baseUrl}/` && /ERR_INTERNET_DISCONNECTED/iu.test(text)),
  );
  assert.deepEqual(unexpectedConsoleErrors, []);
  report.checks.consoleAndNetworkErrors = true;
  report.diagnostics = { consoleErrors, pageErrors, requestFailures, httpErrors: responses };
} catch (error) {
  failure = error;
  report.failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  if (context) await context.close();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await fs.rm(userDataDir, { recursive: true, force: true });
  report.profileRemoved = true;
  report.finishedAt = new Date().toISOString();
  await fs.mkdir(resultsDir, { recursive: true });
  const stamp = report.finishedAt.replace(/[:.]/gu, '-');
  const resultFile = path.join(resultsDir, `extension-smoke-${stamp}.json`);
  await fs.writeFile(resultFile, JSON.stringify(report, null, 2), 'utf8');
  console.log(`Extension smoke result: ${resultFile}`);
  console.log(JSON.stringify(report, null, 2));
}

if (failure) throw failure;

function createStaticServer(root) {
  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/video-metadata') {
      const videoId = url.searchParams.get('id');
      const title = videoId === 'dQw4w9WgXcQ' ? 'Rick Astley Metadata' : 'PyroLIVE Metadata';
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ title }));
      return;
    }
    const requested =
      url.pathname === '/' || url.pathname === '/share' ? 'index.html' : url.pathname.slice(1);
    const resolved = path.resolve(root, requested);
    const safeRoot = path.resolve(root) + path.sep;
    if (resolved !== path.resolve(root, 'index.html') && !resolved.startsWith(safeRoot)) {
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

async function waitForValue(locator, expected, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    if ((await locator.inputValue()) === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.equal(await locator.inputValue(), expected);
}

async function waitForText(locator, expected, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    if ((await locator.innerText()) === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.equal(await locator.innerText(), expected);
}

async function assertRawTranscriptCopy(page) {
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          globalThis.__nbsRawCopy = text;
        },
      },
    });
  });
  await page.locator('#copy-transcript').click();
  await waitForText(page.locator('#transcript-status'), 'Transcript copied.');
  assert.equal(await page.evaluate(() => globalThis.__nbsRawCopy), rawCaptionText);
  await page.evaluate(() => {
    if (typeof ClipboardItem !== 'function')
      throw new Error('ClipboardItem is unavailable in the browser smoke.');
    globalThis.__nbsRawCopy = '';
    navigator.clipboard.write = async ([item]) => {
      globalThis.__nbsRawCopy = await (await item.getType('text/plain')).text();
    };
  });
  await page.locator('#copy-transcript').click();
  await waitForText(page.locator('#transcript-status'), 'Transcript copied.');
  assert.equal(await page.evaluate(() => globalThis.__nbsRawCopy), rawCaptionText);
  await page.evaluate(() => {
    navigator.clipboard.write = async () => {
      throw new Error('Clipboard denied');
    };
    navigator.clipboard.writeText = async () => {
      throw new Error('Clipboard denied');
    };
  });
  await page.locator('#copy-transcript').click();
  assert.equal(await page.locator('#transcript-text').inputValue(), rawCaptionText);
  await waitForText(page.locator('#transcript-status'), 'Copy the selected transcript.');
}

async function waitForSummaryResponse(page, apiUrl = localJobUrl) {
  return page.waitForResponse(
    (response) => response.url() === apiUrl && response.status() === 200,
    { timeout: 20_000 },
  );
}

async function installLoadingRecorder(page) {
  await page.evaluate(() => {
    globalThis.__nbsLoadingStates = [];
    const form = document.getElementById('summary-form');
    const submit = document.getElementById('submit');
    const status = document.getElementById('status');
    if (!form || !submit || !status) throw new Error('Loading-state elements are missing.');
    const record = () => {
      globalThis.__nbsLoadingStates.push({
        busy: form.getAttribute('aria-busy'),
        disabled: submit.disabled,
        submitText: submit.textContent,
        statusText: status.textContent,
      });
    };
    new MutationObserver(record).observe(form.parentElement ?? form, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true,
    });
    record();
  });
}

async function assertLoadingRecorded(page) {
  const states = await page.evaluate(() => globalThis.__nbsLoadingStates ?? []);
  assert.ok(
    states.some(
      (state) =>
        state.busy === 'true' &&
        state.disabled === true &&
        state.submitText === 'Working…' &&
        state.statusText === 'Working…',
    ),
    `Loading state was not observed: ${JSON.stringify(states)}`,
  );
}

async function readRenderedOutput(page) {
  return {
    verdict: (await page.locator('#verdict').innerText()).trim(),
    reason: (await page.locator('#reason').innerText()).trim(),
    summary: (await page.locator('#summary').innerText()).trim(),
  };
}

async function assertNoHorizontalOverflow(page) {
  const widths = await page.evaluate(() => {
    const viewport = document.documentElement.clientWidth;
    return {
      viewport,
      content: document.documentElement.scrollWidth,
      overflowers: [...document.querySelectorAll('body *')]
        .map((element) => {
          const box = element.getBoundingClientRect();
          return {
            element: `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${
              element.classList.length ? `.${[...element.classList].join('.')}` : ''
            }`,
            left: Math.round(box.left),
            right: Math.round(box.right),
            width: Math.round(box.width),
          };
        })
        .filter((box) => box.left < 0 || box.right > viewport)
        .slice(0, 10),
    };
  });
  assert.ok(
    widths.content <= widths.viewport,
    `Horizontal overflow: ${JSON.stringify(widths)} at ${page.url()}`,
  );
}

async function assertSettingsPolish(page, expectPhoneWidth = false) {
  const geometry = await page.locator('#settings-dialog').evaluate((dialog) => {
    const box = dialog.getBoundingClientRect();
    const close = dialog.querySelector('#close-settings')?.getBoundingClientRect();
    const resources = dialog.querySelector('.resource-actions');
    const secondLink = dialog.querySelector('.resource-actions .resource-link:nth-child(2)');
    const resourceLinks = [...dialog.querySelectorAll('.resource-actions .resource-link')];
    const connection = dialog.querySelector('.connection-section');
    const connectionTitle = connection?.querySelector('h3');
    const connectionStatus = connection?.querySelector('.settings-status');
    const fieldLabel = dialog.querySelector('label[for="password"]');
    const quotaRow = dialog.querySelector('.quota-row');
    const buildLabel = dialog.querySelector('.build-label');
    const resourceStyle = resources ? getComputedStyle(resources) : undefined;
    const secondStyle = secondLink ? getComputedStyle(secondLink) : undefined;
    const connectionBox = connection?.getBoundingClientRect();
    const connectionTitleBox = connectionTitle?.getBoundingClientRect();
    const connectionStatusBox = connectionStatus?.getBoundingClientRect();
    return {
      viewportWidth: document.documentElement.clientWidth,
      viewportHeight: document.documentElement.clientHeight,
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
      width: box.width,
      closeTop: close?.top,
      closeRight: close?.right,
      resourceGap: resourceStyle?.rowGap,
      resourceBorder: resourceStyle?.borderTopWidth,
      divider: secondStyle?.borderTopWidth,
      connectionHeight: connectionBox?.height,
      connectionCopyGap:
        connectionTitleBox && connectionStatusBox
          ? connectionStatusBox.top - connectionTitleBox.bottom
          : undefined,
      fieldLabelSize: fieldLabel ? getComputedStyle(fieldLabel).fontSize : undefined,
      statusSize: connectionStatus ? getComputedStyle(connectionStatus).fontSize : undefined,
      quotaSize: quotaRow ? getComputedStyle(quotaRow).fontSize : undefined,
      buildSize: buildLabel ? getComputedStyle(buildLabel).fontSize : undefined,
      headingSize: connectionTitle ? getComputedStyle(connectionTitle).fontSize : undefined,
      resourceSize: secondLink ? getComputedStyle(secondLink).fontSize : undefined,
      resourceOrder: resourceLinks.map((link) => link.textContent.trim()),
    };
  });
  assert.ok(
    geometry.left >= 11 && geometry.right <= geometry.viewportWidth - 11,
    JSON.stringify(geometry),
  );
  assert.ok(
    geometry.top >= 11 && geometry.bottom <= geometry.viewportHeight - 11,
    JSON.stringify(geometry),
  );
  assert.ok(geometry.width <= 421, JSON.stringify(geometry));
  if (expectPhoneWidth) {
    assert.ok(
      geometry.width >= Math.min(420, geometry.viewportWidth - 26),
      JSON.stringify(geometry),
    );
  }
  assert.ok(geometry.closeTop >= geometry.top, JSON.stringify(geometry));
  assert.ok(geometry.closeRight <= geometry.right, JSON.stringify(geometry));
  assert.equal(geometry.resourceGap, '0px');
  assert.equal(geometry.resourceBorder, '1px');
  assert.equal(geometry.divider, '1px');
  assert.ok(geometry.connectionHeight <= 112, JSON.stringify(geometry));
  assert.ok(geometry.connectionCopyGap <= 9, JSON.stringify(geometry));
  assert.equal(geometry.fieldLabelSize, geometry.statusSize);
  assert.equal(geometry.statusSize, geometry.quotaSize);
  if (geometry.buildSize !== undefined) assert.equal(geometry.statusSize, geometry.buildSize);
  assert.equal(geometry.headingSize, geometry.resourceSize);
  assert.deepEqual(geometry.resourceOrder, [
    'Chrome extension',
    'GitHub repo',
    'Find a transcript',
  ]);
}

async function assertHeaderControlsAligned(page) {
  const controls = await page.locator('.app-header > .icon-button').evaluateAll((elements) =>
    elements.map((element) => {
      const control = element.getBoundingClientRect();
      const icon = element.querySelector('.control-icon')?.getBoundingClientRect();
      return {
        x: control.x,
        y: control.y,
        width: control.width,
        height: control.height,
        controlCenterX: control.x + control.width / 2,
        controlCenterY: control.y + control.height / 2,
        iconCenterX: icon ? icon.x + icon.width / 2 : null,
        iconCenterY: icon ? icon.y + icon.height / 2 : null,
      };
    }),
  );

  assert.equal(controls.length, 1);
  for (const control of controls) {
    assert.ok(Math.abs(control.width - control.height) < 0.5, JSON.stringify(controls));
    assert.ok(
      control.iconCenterX !== null &&
        control.iconCenterY !== null &&
        Math.abs(control.controlCenterX - control.iconCenterX) < 0.5 &&
        Math.abs(control.controlCenterY - control.iconCenterY) < 0.5,
      `Header icon is not centered: ${JSON.stringify(controls)}`,
    );
  }
}

function assertSummaryOutput({ verdict, reason, summary }) {
  assert.ok(['WATCH', 'SKIM', 'SKIP'].includes(verdict));
  assert.ok(reason.length >= 20);
  const reasonWords = reason.match(/[\p{L}\p{N}'’-]+/gu) ?? [];
  const summaryWords = summary.match(/[\p{L}\p{N}'’-]+/gu) ?? [];
  assert.ok(reasonWords.length <= 20, `Reason has ${reasonWords.length} words.`);
  assert.ok(
    1 + reasonWords.length + summaryWords.length <= 210,
    `Result has ${1 + reasonWords.length + summaryWords.length} words.`,
  );
  assert.match(summary, /speaker argues/iu);
  assert.doesNotMatch(
    reason,
    /^(?:the creator|the host|the speaker|the video)\s+(?:is|offers|provides|presents)\b|cohesive narrative|variety of topics|cultural commentary|varies in quality|offers? a perspective|presents? an exploration|holds? (?:the )?(?:viewer'?s )?attention|is essentially|feels like|scattered (?:collection|series)|loosely connected (?:topics|reactions|stories)/iu,
  );
}

async function assertPlainSummary(page) {
  const summary = page.locator('#summary');
  assert.equal(await summary.locator(':scope > p').count(), 0);
  assert.equal(await summary.locator(':scope > ul.summary-topics').count(), 1);
  assert.equal(await summary.locator(':scope > ul.summary-topics > li').count(), 3);
  assert.equal(await summary.locator(':scope > ul.summary-topics > li > strong').count(), 3);
  const points = await summary.locator(':scope > ul.summary-topics > li').allInnerTexts();
  assert.ok(points.every((point) => point.trim().length > 0));
}

async function assertResultPolish(page) {
  assert.equal(await page.locator('.result-actions').count(), 0);
  const styles = await page.locator('#result').evaluate((element) => {
    const result = getComputedStyle(element);
    const reason = getComputedStyle(element.querySelector('#reason'));
    const summary = getComputedStyle(element.querySelector('#summary'));
    const firstPoint = getComputedStyle(element.querySelector('.summary-topics > li:first-child'));
    const secondPoint = getComputedStyle(
      element.querySelector('.summary-topics > li:nth-child(2)'),
    );
    return {
      resultPadding: Number.parseFloat(result.paddingTop),
      reasonPaddingBottom: Number.parseFloat(reason.paddingBottom),
      reasonDivider: Number.parseFloat(reason.borderBottomWidth),
      summaryLineHeight: Number.parseFloat(summary.lineHeight),
      summaryFontSize: Number.parseFloat(summary.fontSize),
      firstPointPaddingTop: Number.parseFloat(firstPoint.paddingTop),
      secondPointDivider: Number.parseFloat(secondPoint.borderTopWidth),
    };
  });
  assert.ok(styles.resultPadding >= 20, JSON.stringify(styles));
  assert.ok(styles.reasonPaddingBottom >= 20, JSON.stringify(styles));
  assert.ok(styles.reasonDivider >= 1, JSON.stringify(styles));
  assert.ok(styles.summaryLineHeight >= styles.summaryFontSize * 1.6, JSON.stringify(styles));
  assert.ok(styles.firstPointPaddingTop >= 16, JSON.stringify(styles));
  assert.ok(styles.secondPointDivider >= 1, JSON.stringify(styles));
}

async function assertBrandArtworkCentered(page) {
  const centerOffset = await page.locator('.brand-icon').evaluate(async (image) => {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let foregroundPixels = 0;
    let sumX = 0;
    let sumY = 0;
    for (let y = 0; y < canvas.height; y += 1) {
      for (let x = 0; x < canvas.width; x += 1) {
        const offset = (y * canvas.width + x) * 4;
        const red = pixels[offset];
        const green = pixels[offset + 1];
        const blue = pixels[offset + 2];
        const alpha = pixels[offset + 3];
        if (alpha < 128 || (red < 150 && green < 80 && blue < 80)) continue;
        foregroundPixels += 1;
        sumX += x;
        sumY += y;
      }
    }
    return {
      foregroundPixels,
      x: sumX / foregroundPixels - (canvas.width - 1) / 2,
      y: sumY / foregroundPixels - (canvas.height - 1) / 2,
    };
  });
  assert.ok(centerOffset.foregroundPixels > 0, JSON.stringify(centerOffset));
  assert.ok(Math.abs(centerOffset.x) <= 1.5, JSON.stringify(centerOffset));
  assert.ok(Math.abs(centerOffset.y) <= 1.5, JSON.stringify(centerOffset));
}
