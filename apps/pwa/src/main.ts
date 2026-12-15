import { captionDraft, showBalances, MAX_PASTE, offerPaste } from '../../shared/captions.js';
import type { AppPlugin } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  ApiClientError,
  CURRENT_SUMMARY_OUTPUT_VERSION,
  checkBackend,
  connectionLabel,
} from '../../shared/api-client.js';
import type { StoredSummaryResult, SummarizeInput } from '../../shared/api-client.js';
import {
  isLegacySavedSummary,
  parseSavedSummary,
  parseTextSize,
  safeDiagnosticsText,
  type SavedSummary,
  type TextSize,
} from '../../shared/client-state.js';
import { renderDetailedSummary } from '../../shared/render-summary.js';
import { bindCopyTranscript } from '../../shared/copy-transcript.js';
import { firstYouTubeUrl, videoIdFrom, youtubeThumbnailUrl } from '../../shared/youtube-input.js';
import { LatestVideoTitleLookup } from '../../shared/video-title.js';
import { isDownloadedBuildInstallable, nextDisplayedDownloadProgress } from './app-update-logic.js';
import { AppUpdater, type AppUpdateState } from './app-updater.js';
import { fetchLatestApk, readCachedLatestApk, type LatestApk } from './apk-version.js';
import { hideLaunchScreen } from './launch-screen.js';
import { readSharedValues } from './share.js';
import {
  canResumeSummaryJob,
  forgetSummaryJob,
  loadSummaryJob,
  startSummaryJob,
  waitForSummaryJob,
  type PendingSummaryJob,
  progressText,
} from '../../shared/summary-job.js';
import './styles.css';

// The browser never calls the native plugin. Leave its web shim out of the offline bundle.
const CapacitorApp = registerPlugin<AppPlugin>('App');
const PASSWORD_STORAGE_KEY = 'nbs-app-password';
const LAST_SUMMARY_STORAGE_KEY = 'nbs-last-summary';
const TEXT_SIZE_STORAGE_KEY = 'nbs-text-size';
const RELOAD_DRAFT_STORAGE_KEY = 'nbs-reload-draft';
const APK_DOWNLOAD_URL =
  'https://github.com/echoNad3/no_bs_summary/releases/latest/download/app-debug.apk';
const UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1_000;
const MIN_UPDATE_CHECK_GAP_MS = 30 * 1_000;

interface RenderedSummary {
  response: StoredSummaryResult;
  title?: string;
  url: string;
}

type AppUpdateUiState =
  | AppUpdateState
  | { status: 'checking' | 'unsupported'; progress: number; detail?: string; build?: number };

const form = requiredElement<HTMLFormElement>('summary-form');
const urlInput = requiredElement<HTMLInputElement>('url');
const titleInput = requiredElement<HTMLInputElement>('title');
const passwordInput = requiredElement<HTMLInputElement>('password');
const togglePasswordButton = requiredElement<HTMLButtonElement>('toggle-password');
const settingsDialog = requiredElement<HTMLDialogElement>('settings-dialog');
const settingsButton = requiredElement<HTMLButtonElement>('settings-button');
const closeSettingsButton = requiredElement<HTMLButtonElement>('close-settings');
const saveSettingsButton = requiredElement<HTMLButtonElement>('save-settings');
const pastePanel = requiredElement<HTMLDetailsElement>('paste-panel');
const pasted = requiredElement<HTMLTextAreaElement>('pasted-captions');
const syncDraft = captionDraft(pasted, urlInput);
const copyButton = requiredElement<HTMLButtonElement>('copy-transcript');
let copying = false;
function needsPaste() {
  return (
    lastFailure instanceof ApiClientError &&
    ['CAPTION_SERVICE_CREDITS_EXHAUSTED', 'PASTE_REQUIRED'].includes(lastFailure.code) &&
    !pasted.value.trim()
  );
}
function onCopying(active: boolean) {
  copying = active;
  setBusy(!!activeRequest, activeRequestKind === 'regenerate');
}
const submitButton = requiredElement<HTMLButtonElement>('submit');
const regenerateButton = requiredElement<HTMLButtonElement>('regenerate');
const regenerateLabel = requiredElement<HTMLSpanElement>('regenerate-label');
const summaryVersionNote = requiredElement<HTMLParagraphElement>('summary-version-note');
const status = requiredElement<HTMLParagraphElement>('status');
const result = requiredElement<HTMLElement>('result');
const cancelButton = requiredElement<HTMLButtonElement>('cancel-request');
const retryButton = requiredElement<HTMLButtonElement>('retry-request');
const diagnosticsButton = requiredElement<HTMLButtonElement>('copy-diagnostics');
const errorActions = requiredElement<HTMLElement>('error-actions');
const testConnectionButton = requiredElement<HTMLButtonElement>('test-connection');
const connectionStatus = requiredElement<HTMLParagraphElement>('connection-status');
const freeUserUsage = requiredElement<HTMLElement>('free-user-usage');
const freeSharedUsage = requiredElement<HTMLElement>('free-shared-usage');
const textSizeInput = requiredElement<HTMLSelectElement>('text-size');
const videoPreview = requiredElement<HTMLElement>('video-preview');
const videoThumbnail = requiredElement<HTMLImageElement>('video-thumbnail');
const previewTitle = requiredElement<HTMLElement>('preview-title');
const androidBuilds = requiredElement<HTMLElement>('android-builds');
const androidUpdateStatus = requiredElement<HTMLParagraphElement>('android-update-status');
const appUpdateAction = requiredElement<HTMLButtonElement>('app-update-action');
const appUpdateDetail = requiredElement<HTMLParagraphElement>('app-update-detail');
const appUpdateProgress = requiredElement<HTMLElement>('app-update-progress');
const appUpdateProgressTrack = appUpdateProgress.querySelector<HTMLElement>('[role="progressbar"]');
const appUpdateProgressFill = requiredElement<HTMLElement>('app-update-progress-fill');
const appUpdateProgressValue = requiredElement<HTMLElement>('app-update-progress-value');

let activeRequest: AbortController | undefined;
let pendingSummaryJob: PendingSummaryJob | undefined;
let activeRequestKind: 'generate' | 'regenerate' | undefined;
let renderedSummary: RenderedSummary | undefined;
let lastFailure: Error | undefined;
let lastAttemptWasRegeneration = false;
let latestApk: LatestApk | null = readCachedLatestApk();
let installedBuild: number | null = null;
let appUpdateState: AppUpdateUiState = { status: 'checking', progress: 0 };
let displayedDownloadProgress = 0;
let updaterPollTimer: number | undefined;
let progressAnimationTimer: number | undefined;
let downloadReadyTimer: number | undefined;
let downloadStarted = false;
let updaterSession = 0;
let lastVersionCheckAt = 0;
let serviceWorkerRegistration: ServiceWorkerRegistration | undefined;
let lastServiceWorkerCheckAt = 0;
let pendingWebReload = false;
let titleVideoId: string | undefined;
const videoTitleLookup = new LatestVideoTitleLookup('');

const savedPassword = loadSavedPassword();
passwordInput.value = savedPassword;
const savedTextSize = loadTextSize();
textSizeInput.value = savedTextSize;
applyTextSize(savedTextSize);

const shared = readSharedValues(
  location.pathname === '/share' && location.hash ? location.hash.slice(1) : location.search,
);
if (shared.url) urlInput.value = shared.url;
if (shared.title) titleInput.value = cleanSharedTitle(shared.title);
if (shared.wasShared) {
  window.history.replaceState(null, '', window.location.pathname);
}
if (!shared.wasShared) restoreLastSummary();
restoreReloadDraft();
const savedJob = loadSummaryJob();
if (
  savedJob &&
  (!shared.wasShared || videoIdFrom(shared.url ?? '') === videoIdFrom(savedJob.input.url))
) {
  urlInput.value = shared.url || savedJob.input.url;
  titleInput.value = (shared.wasShared && titleInput.value) || savedJob.input.title || '';
  pendingSummaryJob = {
    ...savedJob,
    input: { ...savedJob.input, url: urlInput.value, title: titleInput.value || undefined },
  };
}
if (titleInput.value.trim()) titleVideoId = videoIdFrom(urlInput.value);
updateVideoPreview();
updateAndroidUpdateUi();
void hideLaunchScreen();

pasted.addEventListener('input', () => {
  handleSummaryInputChanged();
  setBusy(false);
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void submitSummary();
});

urlInput.addEventListener('input', () => {
  if (syncDraft(urlInput.value)) pastePanel.open = false;
  handleSummaryInputChanged();
  setBusy(false);
  const videoId = videoIdFrom(urlInput.value);
  if (videoId !== titleVideoId) {
    titleInput.value = '';
    titleVideoId = undefined;
  }
  updateVideoPreview();
});
titleInput.addEventListener('input', () => {
  handleSummaryInputChanged();
  titleVideoId = titleInput.value.trim() ? videoIdFrom(urlInput.value) : undefined;
  updateVideoPreview();
});

urlInput.addEventListener('paste', (event) => useYouTubeUrlFromPaste(event, urlInput));
passwordInput.addEventListener('input', () => {
  showBalances();
  connectionStatus.textContent = '';
  if (needsPaste()) {
    lastFailure = undefined;
    errorActions.hidden = true;
    setStatus('');
    setBusy(false);
  }
});
togglePasswordButton.addEventListener('click', togglePasswordVisibility);
cancelButton.addEventListener('click', cancelFromButton);
regenerateButton.addEventListener('click', () => void submitSummary(true));
bindCopyTranscript('', urlInput, passwordInput, onCopying, openSettings);
retryButton.addEventListener('click', () => {
  if (pendingSummaryJob) void runPendingSummary(pendingSummaryJob);
  else void submitSummary(lastAttemptWasRegeneration);
});
diagnosticsButton.addEventListener('click', () => void copyDiagnostics());
testConnectionButton.addEventListener('click', () => void testConnection());
appUpdateAction.addEventListener('click', () => void handleAppUpdateAction());

textSizeInput.addEventListener('change', () => {
  const size = parseTextSize(textSizeInput.value);
  applyTextSize(size);
  saveTextSize(size);
});

settingsButton.addEventListener('click', () => openSettings());
closeSettingsButton.addEventListener('click', () => settingsDialog.close());
saveSettingsButton.addEventListener('click', () => settingsDialog.close());
settingsDialog.addEventListener('close', () => {
  savePassword(passwordInput.value.trim());
  saveTextSize(parseTextSize(textSizeInput.value));
  stopUpdaterPolling();
});
videoThumbnail.addEventListener('error', () => {
  videoPreview.hidden = true;
});

window.addEventListener('online', () => {
  updateConnectivity();
  if (pendingSummaryJob) void runPendingSummary(pendingSummaryJob);
});
window.addEventListener('offline', updateConnectivity);
window.addEventListener('focus', () => {
  if (settingsDialog.open) void refreshAndroidUpdateInfo();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && settingsDialog.open) {
    if (appUpdateState.status === 'installing') startUpdaterPolling();
    void refreshAndroidUpdateInfo();
  }
});
updateConnectivity();
if (pendingSummaryJob) void runPendingSummary(pendingSummaryJob);

async function submitSummary(regenerate = false): Promise<void> {
  if (
    activeRequest ||
    copying ||
    pasted.value.length > MAX_PASTE ||
    (!regenerate && !form.reportValidity())
  )
    return;
  if (needsPaste()) {
    pastePanel.open = true;
    pasted.focus();
    return;
  }
  if (pasted.value.trim() && pasted.value.trim().length < 30) {
    pastePanel.open = true;
    pasted.focus();
    setStatus('Paste at least 30 characters of captions.', 'error');
    return;
  }
  const previous = regenerate ? renderedSummary : undefined;
  if (regenerate && !previous) return;
  if (!navigator.onLine) {
    setStatus('Offline. Reconnect and retry.', 'error', 'offline');
    return;
  }

  const input: SummarizeInput = {
    url: previous?.url ?? urlInput.value.trim(),
    title: previous?.title ?? (titleInput.value.trim() || undefined),
    language: 'en',
  };
  const existing = pendingSummaryJob;
  const job =
    existing &&
    existing.regenerate === regenerate &&
    videoIdFrom(existing.input.url) === videoIdFrom(input.url)
      ? existing
      : startSummaryJob(input, regenerate, undefined, pasted.value.trim());
  await runPendingSummary(job);
}

async function runPendingSummary(job: PendingSummaryJob): Promise<void> {
  if (activeRequest || copying || !navigator.onLine) return;
  const { input, regenerate } = job;
  pendingSummaryJob = job.pasted ? undefined : job;
  if (regenerate && videoIdFrom(renderedSummary?.url ?? '') !== videoIdFrom(input.url))
    clearResult();
  const expectedVideoId = videoIdFrom(input.url);
  const password = passwordInput.value.trim();
  const controller = new AbortController();
  activeRequest = controller;
  activeRequestKind = regenerate ? 'regenerate' : 'generate';
  lastAttemptWasRegeneration = regenerate;
  lastFailure = undefined;
  errorActions.hidden = true;
  diagnosticsButton.textContent = 'Copy diagnostics';
  if (!regenerate) clearResult();
  setBusy(true, regenerate);
  setStatus(regenerate ? 'Regenerating…' : 'Working…');
  savePassword(password);

  try {
    const response = await waitForSummaryJob(job, password, controller.signal, {
      onProgress: (stage) => {
        if (activeRequest === controller && navigator.onLine) setStatus(progressText[stage]);
      },
    });
    if (activeRequest !== controller) return;
    if (expectedVideoId && response.videoId !== expectedVideoId) {
      throw new ApiClientError('The returned summary was for a different video. Try again.');
    }
    if (settingsDialog.open) settingsDialog.close();
    const resolvedTitle = videoIdFrom(input.url) === response.videoId ? input.title?.trim() : '';
    renderResult(response, { ...input, title: resolvedTitle || input.title });
    if (!pasted.value.trim()) saveLastSummary(renderedSummary);
    clearPendingSummary();
    setStatus(regenerate ? 'Fresh summary ready.' : 'Summary ready.', 'success');
    void refreshBackendStatus();
  } catch (error) {
    if (activeRequest !== controller) return;
    if (error instanceof ApiClientError && error.code === 'REQUEST_CANCELLED') return;
    if (!canResumeSummaryJob(error)) clearPendingSummary();
    const code = error instanceof ApiClientError ? error.code : '';
    retryButton.hidden = offerPaste(code);
    lastFailure = error instanceof Error ? error : new Error('Unknown client error');
    setStatus(
      error instanceof ApiClientError ? error.message : 'Something went wrong. Try again.',
      'error',
    );
    errorActions.hidden = false;
    if (code.startsWith('FREE_') || code === 'INVALID_PASSWORD') {
      openSettings();
      passwordInput.focus();
    }
  } finally {
    if (activeRequest === controller) {
      activeRequest = undefined;
      activeRequestKind = undefined;
      setBusy(false, regenerate);
      reloadWebAppWhenSafe();
    }
  }
}

function handleSummaryInputChanged(): void {
  cancelActiveRequest();
  clearResult();
  errorActions.hidden = true;
  lastFailure = undefined;
  if (status.dataset.code !== 'offline') setStatus('');
}

function clearPendingSummary(): void {
  if (pendingSummaryJob) forgetSummaryJob(pendingSummaryJob.id);
  pendingSummaryJob = undefined;
}

function cancelActiveRequest(keepJob = false): void {
  if (!keepJob) clearPendingSummary();
  if (!activeRequest) return;
  activeRequest.abort();
  activeRequest = undefined;
  const wasRegenerating = activeRequestKind === 'regenerate';
  activeRequestKind = undefined;
  setBusy(false, wasRegenerating);
  reloadWebAppWhenSafe();
}

function cancelFromButton(): void {
  if (!activeRequest) return;
  const wasRegenerating = activeRequestKind === 'regenerate';
  cancelActiveRequest(true);
  if (pasted.value.trim()) {
    setStatus('Stopped waiting. Submit again to retry.');
    return;
  }
  setStatus(wasRegenerating ? 'Tap Regenerate to resume.' : 'Tap Cut the BS to resume.');
}

function loadSavedPassword(): string {
  try {
    return localStorage.getItem(PASSWORD_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function savePassword(password: string): void {
  try {
    if (password) localStorage.setItem(PASSWORD_STORAGE_KEY, password);
    else localStorage.removeItem(PASSWORD_STORAGE_KEY);
  } catch {
    // The password remains active for this session when storage is unavailable.
  }
}

function togglePasswordVisibility(): void {
  const visible = passwordInput.type === 'text';
  passwordInput.type = visible ? 'password' : 'text';
  togglePasswordButton.setAttribute('aria-pressed', String(!visible));
  togglePasswordButton.setAttribute('aria-label', visible ? 'Show password' : 'Hide password');
}

function renderResult(
  response: StoredSummaryResult,
  input: SummarizeInput,
  behavior: { focus?: boolean } = { focus: true },
): void {
  renderedSummary = { response, title: input.title, url: input.url };
  const verdict = requiredElement<HTMLSpanElement>('verdict');
  verdict.textContent = response.verdict;
  verdict.dataset.verdict = response.verdict;
  requiredElement<HTMLParagraphElement>('reason').textContent = response.reason;
  renderDetailedSummary(
    requiredElement<HTMLElement>('summary'),
    response.summary,
    response.videoId,
    response.startSeconds,
  );
  const legacy = response.outputVersion !== CURRENT_SUMMARY_OUTPUT_VERSION;
  summaryVersionNote.hidden = !legacy;
  summaryVersionNote.textContent = legacy
    ? 'Saved summary from an older version. Regenerate it for the new format.'
    : '';
  result.hidden = false;
  if (behavior.focus !== false) {
    result.focus({ preventScroll: true });
    result.scrollIntoView({
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'nearest',
    });
  }
}

function clearResult(): void {
  renderedSummary = undefined;
  result.hidden = true;
}

async function testConnection(): Promise<void> {
  const password = passwordInput.value.trim();
  savePassword(password);
  await refreshBackendStatus();
}

async function refreshBackendStatus(): Promise<void> {
  const password = passwordInput.value.trim();
  testConnectionButton.disabled = true;
  connectionStatus.dataset.state = '';
  showBalances();
  connectionStatus.textContent = 'Checking…';
  try {
    const backend = await checkBackend('', { password, timeoutMs: 8_000 });
    if (password !== passwordInput.value.trim()) return;
    showBalances(backend);
    const free = backend.freeGeneration;
    freeUserUsage.textContent = `${free.user.remaining}/${free.user.limit} left`;
    freeSharedUsage.textContent = `${free.shared.remaining}/${free.shared.limit} left`;
    const wrong = password && backend.access === 'free';
    connectionStatus.textContent = wrong
      ? 'Incorrect owner password. Clear it for guest access.'
      : connectionLabel(backend);
    connectionStatus.dataset.state = wrong ? 'error' : 'success';
  } catch (error) {
    if (password !== passwordInput.value.trim()) return;
    freeUserUsage.textContent = freeSharedUsage.textContent = 'Unavailable';
    connectionStatus.textContent =
      error instanceof ApiClientError ? error.message : 'Connection failed.';
    connectionStatus.dataset.state = 'error';
  } finally {
    testConnectionButton.disabled = false;
  }
}

async function copyDiagnostics(): Promise<void> {
  if (!lastFailure) return;
  try {
    await navigator.clipboard.writeText(
      safeDiagnosticsText('PWA', lastFailure, navigator.onLine, navigator.userAgent),
    );
    diagnosticsButton.textContent = 'Copied diagnostics';
  } catch {
    setStatus('Diagnostics copy failed.', 'error');
  }
}

function saveLastSummary(summary: RenderedSummary | undefined): void {
  if (!summary) return;
  const saved: SavedSummary = { ...summary, savedAt: new Date().toISOString() };
  try {
    localStorage.setItem(LAST_SUMMARY_STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // Restoring the last result is optional.
  }
}

function restoreLastSummary(): void {
  try {
    const raw = localStorage.getItem(LAST_SUMMARY_STORAGE_KEY);
    const saved = raw ? parseSavedSummary(JSON.parse(raw) as unknown) : undefined;
    if (!saved) return;
    urlInput.value = saved.url;
    titleInput.value = saved.title ?? '';
    if (settingsDialog.open) settingsDialog.close();
    renderResult(
      saved.response,
      { url: saved.url, title: saved.title, language: saved.response.language },
      { focus: false },
    );
    if (isLegacySavedSummary(saved)) {
      setStatus('Saved summary from an older version. Use Regenerate to replace it.');
    }
  } catch {
    // Ignore corrupt or unavailable saved state.
  }
}

function loadTextSize(): TextSize {
  try {
    return parseTextSize(localStorage.getItem(TEXT_SIZE_STORAGE_KEY));
  } catch {
    return 'normal';
  }
}

function saveTextSize(size: TextSize): void {
  try {
    localStorage.setItem(TEXT_SIZE_STORAGE_KEY, size);
  } catch {
    // Preference remains active for this session.
  }
}

function applyTextSize(size: TextSize): void {
  document.documentElement.dataset.textSize = size;
}

function updateVideoPreview(): void {
  const videoId = videoIdFrom(urlInput.value);
  const thumbnail = youtubeThumbnailUrl(urlInput.value);
  if (!videoId || !thumbnail) {
    videoTitleLookup.cancel();
    videoPreview.hidden = true;
    videoThumbnail.removeAttribute('src');
    return;
  }
  videoThumbnail.src = thumbnail;
  const currentTitle = titleVideoId === videoId ? titleInput.value.trim() : '';
  previewTitle.textContent = currentTitle || 'YouTube video';
  videoPreview.hidden = false;
  if (currentTitle) {
    videoTitleLookup.cancel();
    return;
  }
  videoTitleLookup.request(urlInput.value, applyResolvedVideoTitle);
}

function applyResolvedVideoTitle(title: string, videoId: string): void {
  if (videoIdFrom(urlInput.value) !== videoId) return;
  titleInput.value = title;
  titleVideoId = videoId;
  previewTitle.textContent = title;
  if (renderedSummary?.response.videoId === videoId) {
    renderedSummary.title = title;
    if (!pasted.value.trim()) saveLastSummary(renderedSummary);
  }
}

async function refreshAndroidUpdateInfo(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastVersionCheckAt < 30_000) return;
  lastVersionCheckAt = now;

  const tasks: Promise<void>[] = [
    fetchLatestApk()
      .then((latest) => {
        if (latest) latestApk = latest;
      })
      .catch(() => undefined),
  ];
  if (Capacitor.isNativePlatform()) {
    tasks.push(
      CapacitorApp.getInfo()
        .then((info) => {
          const build = Number(info.build);
          if (Number.isInteger(build) && build > 0) installedBuild = build;
        })
        .catch(() => undefined),
    );
  }
  await Promise.all(tasks);
  updateAndroidUpdateUi();
}

async function pollNativeUpdater(session: number, download = false): Promise<void> {
  if (session !== updaterSession || !settingsDialog.open) return;
  let state: AppUpdateUiState;
  try {
    state = await (download
      ? AppUpdater.download({ url: APK_DOWNLOAD_URL })
      : AppUpdater.getStatus());
  } catch {
    state = download
      ? { status: 'failed', progress: 0, detail: 'Could not start the download.' }
      : { status: 'unsupported', progress: 0 };
  }
  if (session !== updaterSession || !settingsDialog.open) return;
  applyAppUpdateState(state);
  updateAndroidUpdateUi();
  if (state.status === 'downloading') {
    updaterPollTimer = window.setTimeout(() => void pollNativeUpdater(session), 350);
  }
}

function startUpdaterPolling(): void {
  stopUpdaterPolling();
  if (Capacitor.isNativePlatform()) void pollNativeUpdater(updaterSession);
}

function stopUpdaterPolling(): void {
  updaterSession++;
  window.clearTimeout(updaterPollTimer);
  window.clearTimeout(downloadReadyTimer);
  window.clearInterval(progressAnimationTimer);
  downloadReadyTimer = undefined;
  downloadStarted = false;
}

function applyAppUpdateState(state: AppUpdateUiState): void {
  if (state.status !== 'ready' || !downloadStarted) {
    appUpdateState = state;
    animateDownloadProgress(state);
    return;
  }

  if (downloadReadyTimer !== undefined) return;
  appUpdateState = { status: 'downloading', progress: 100, build: state.build };
  animateDownloadProgress(appUpdateState);
  downloadReadyTimer = window.setTimeout(() => {
    downloadReadyTimer = undefined;
    downloadStarted = false;
    appUpdateState = state;
    displayedDownloadProgress = 100;
    updateAndroidUpdateUi();
  }, 1_200);
}

function animateDownloadProgress(state: AppUpdateUiState): void {
  if (progressAnimationTimer !== undefined) window.clearInterval(progressAnimationTimer);
  progressAnimationTimer = undefined;
  if (state.status === 'ready') {
    displayedDownloadProgress = 100;
    return;
  }
  if (state.status !== 'downloading') return;

  const target = Math.min(100, Math.max(0, state.progress));
  progressAnimationTimer = window.setInterval(() => {
    if (displayedDownloadProgress >= target) {
      if (progressAnimationTimer !== undefined) window.clearInterval(progressAnimationTimer);
      progressAnimationTimer = undefined;
      return;
    }
    displayedDownloadProgress = nextDisplayedDownloadProgress(displayedDownloadProgress, target);
    updateAndroidUpdateUi();
  }, 40);
}

async function handleAppUpdateAction(): Promise<void> {
  const nativeUpdater = Capacitor.isNativePlatform() && appUpdateState.status !== 'unsupported';
  if (!nativeUpdater) {
    window.open(APK_DOWNLOAD_URL, '_blank', 'noopener,noreferrer');
    return;
  }

  stopUpdaterPolling();
  appUpdateAction.disabled = true;
  const installable = isDownloadedBuildInstallable(
    appUpdateState,
    latestApk?.build ?? null,
    installedBuild,
  );
  if (installable) {
    await installAppUpdate(updaterSession);
    return;
  }
  downloadStarted = true;
  displayedDownloadProgress = 0;
  appUpdateState = { status: 'downloading', progress: 0 };
  updateAndroidUpdateUi();
  await pollNativeUpdater(updaterSession, true);
}

async function installAppUpdate(session: number): Promise<void> {
  let state: AppUpdateUiState;
  try {
    state = await AppUpdater.install();
  } catch {
    state = {
      status: 'failed',
      progress: 100,
      detail: 'Could not open the installer.',
    };
  }
  if (session !== updaterSession) return;
  appUpdateState = state;
  updateAndroidUpdateUi();
}

function updateAndroidUpdateUi(): void {
  const native = Capacitor.isNativePlatform();
  const nativeUpdater = native && appUpdateState.status !== 'unsupported';
  const latestBuild = latestApk?.build ?? null;
  const updateAvailable =
    native && latestBuild !== null && installedBuild !== null && latestBuild > installedBuild;
  const upToDate =
    native && latestBuild !== null && installedBuild !== null && latestBuild <= installedBuild;
  const installable = isDownloadedBuildInstallable(appUpdateState, latestBuild, installedBuild);
  const downloadedBuild = appUpdateState.build ?? null;
  const reinstallReady =
    installable &&
    downloadedBuild !== null &&
    installedBuild !== null &&
    downloadedBuild === installedBuild;

  androidBuilds.textContent = native
    ? [installedBuild && `Installed ${installedBuild}`, latestBuild && `Latest ${latestBuild}`]
        .filter(Boolean)
        .join(' · ')
    : latestBuild
      ? `Build ${latestBuild}`
      : '';

  appUpdateProgress.hidden = !nativeUpdater || appUpdateState.status !== 'downloading';
  const progress = Math.min(100, Math.max(0, Math.round(displayedDownloadProgress)));
  appUpdateProgressFill.style.width = `${progress}%`;
  appUpdateProgressValue.textContent = `${progress}%`;
  appUpdateProgressTrack?.setAttribute('aria-valuenow', String(progress));

  if (appUpdateState.detail) {
    appUpdateDetail.textContent = appUpdateState.detail;
    appUpdateDetail.dataset.state = appUpdateState.status === 'failed' ? 'error' : '';
  } else if (appUpdateState.status === 'ready' && installable) {
    appUpdateDetail.textContent = reinstallReady
      ? `Build ${downloadedBuild} is already installed.`
      : `Build ${downloadedBuild} is ready to install.`;
    appUpdateDetail.dataset.state = '';
  } else if (appUpdateState.status === 'ready') {
    appUpdateDetail.textContent = 'The saved download is outdated.';
    appUpdateDetail.dataset.state = '';
  } else {
    appUpdateDetail.textContent = '';
    appUpdateDetail.dataset.state = '';
  }

  if (appUpdateState.status === 'downloading') {
    androidUpdateStatus.textContent = 'Downloading…';
    appUpdateAction.textContent = 'Downloading…';
    appUpdateAction.disabled = true;
  } else if (appUpdateState.status === 'installing') {
    androidUpdateStatus.textContent = 'Installer opened.';
    appUpdateAction.textContent = 'Installer opened';
    appUpdateAction.disabled = true;
  } else if (installable) {
    androidUpdateStatus.textContent = updateAvailable ? 'Update ready.' : 'Ready to install.';
    appUpdateAction.textContent = reinstallReady
      ? `Reinstall build ${downloadedBuild}`
      : `Install build ${downloadedBuild}`;
    appUpdateAction.disabled = false;
  } else if (!nativeUpdater) {
    androidUpdateStatus.textContent = latestBuild ? 'APK available.' : 'No APK published yet.';
    appUpdateAction.textContent = native ? 'Download in browser' : 'Download Android app';
    appUpdateAction.disabled = false;
  } else if (updateAvailable) {
    androidUpdateStatus.textContent = 'Update available.';
    appUpdateAction.textContent = `Download build ${latestBuild}`;
    appUpdateAction.disabled = false;
  } else if (upToDate) {
    androidUpdateStatus.textContent = 'Up to date.';
    appUpdateAction.textContent = `Download build ${latestBuild} again`;
    appUpdateAction.disabled = false;
  } else {
    androidUpdateStatus.textContent = 'Installed.';
    appUpdateAction.textContent = 'Download latest build';
    appUpdateAction.disabled = false;
  }
}

function updateConnectivity(): void {
  const online = navigator.onLine;
  setBusy(!!activeRequest, activeRequestKind === 'regenerate');
  if (!online) {
    cancelActiveRequest(true);
    setStatus(
      pendingSummaryJob
        ? 'Offline. Your summary will resume when you reconnect.'
        : 'Offline. Summaries need a connection.',
      'error',
      'offline',
    );
  } else if (status.dataset.code === 'offline') {
    setStatus('Back online.');
  }
}

function setBusy(busy: boolean, regenerating = false): void {
  copyButton.disabled = busy || copying || needsPaste();
  copyButton.textContent = pasted.value.trim() ? 'Copy pasted text' : 'Copy transcript';
  retryButton.disabled = copying;
  submitButton.disabled = busy || copying || pasted.value.length > MAX_PASTE || !navigator.onLine;
  pasted.disabled = busy;
  submitButton.textContent =
    busy && !regenerating
      ? 'Working…'
      : needsPaste()
        ? 'Paste transcript'
        : pasted.value.trim()
          ? 'Summarize pasted text'
          : 'Cut the BS';
  regenerateButton.disabled = busy || copying || needsPaste() || !navigator.onLine;
  regenerateLabel.textContent = busy && regenerating ? 'Regenerating…' : 'Regenerate';
  cancelButton.hidden = !busy;
  form.setAttribute('aria-busy', String(busy));
}

function setStatus(message: string, state: 'info' | 'success' | 'error' = 'info', code = ''): void {
  status.textContent = message;
  status.dataset.state = message ? state : '';
  status.dataset.code = code;
}

function cleanSharedTitle(title: string): string {
  return title.replace(/\s+-\s+YouTube$/iu, '').trim();
}

function useYouTubeUrlFromPaste(event: ClipboardEvent, input: HTMLInputElement): void {
  const pasted = event.clipboardData?.getData('text') ?? '';
  const url = firstYouTubeUrl(pasted);
  if (!url || url === pasted.trim()) return;
  event.preventDefault();
  input.value = url;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function requiredElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as T;
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => void registerServiceWorker());
}

async function registerServiceWorker(): Promise<void> {
  try {
    const registration = await navigator.serviceWorker.register('/sw.js');
    serviceWorkerRegistration = registration;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      pendingWebReload = true;
      reloadWebAppWhenSafe();
    });
    registration.waiting?.postMessage({ type: 'SKIP_WAITING' });
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      installing?.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          installing.postMessage({ type: 'SKIP_WAITING' });
        }
      });
    });
    checkForWebUpdate(true);

    const checkWhenVisible = () => {
      if (document.visibilityState === 'visible') checkForWebUpdate();
    };
    window.addEventListener('focus', checkWhenVisible);
    window.addEventListener('online', () => checkForWebUpdate(true));
    document.addEventListener('visibilitychange', checkWhenVisible);
    window.setInterval(checkWhenVisible, UPDATE_CHECK_INTERVAL_MS);
  } catch {
    // The online app still works when service worker registration is blocked.
  }
}

function reloadWebAppWhenSafe(): void {
  if (!pendingWebReload || activeRequest || copying || pasted.value.trim()) return;
  pendingWebReload = false;
  try {
    sessionStorage.setItem(
      RELOAD_DRAFT_STORAGE_KEY,
      JSON.stringify({ url: urlInput.value, title: titleInput.value }),
    );
  } catch {
    // Reloading is still safe; saved summaries live in local storage.
  }
  window.location.reload();
}

function restoreReloadDraft(): void {
  try {
    const raw = sessionStorage.getItem(RELOAD_DRAFT_STORAGE_KEY);
    sessionStorage.removeItem(RELOAD_DRAFT_STORAGE_KEY);
    if (!raw || shared.wasShared) return;
    const draft = JSON.parse(raw) as { url?: unknown; title?: unknown };
    if (typeof draft.url !== 'string' || typeof draft.title !== 'string') return;
    urlInput.value = draft.url;
    titleInput.value = draft.title;
    if (renderedSummary && videoIdFrom(draft.url) !== renderedSummary.response.videoId) {
      clearResult();
    }
  } catch {
    // Draft restoration is optional.
  }
}

function checkForWebUpdate(force = false): void {
  if (!serviceWorkerRegistration || !navigator.onLine) return;
  const now = Date.now();
  if (!force && now - lastServiceWorkerCheckAt < MIN_UPDATE_CHECK_GAP_MS) return;
  lastServiceWorkerCheckAt = now;
  void serviceWorkerRegistration.update().catch(() => undefined);
}

function openSettings(): void {
  if (!settingsDialog.open) settingsDialog.showModal();
  void refreshBackendStatus();
  void refreshAndroidUpdateInfo();
  startUpdaterPolling();
}
