import { captionDraft, showBalances, MAX_PASTE, offerPaste } from '../../shared/captions.js';
import {
  ApiClientError,
  CURRENT_SUMMARY_OUTPUT_VERSION,
  checkBackend,
  connectionLabel,
} from '../../shared/api-client.js';
import type { StoredSummaryResult, SummarizeInput } from '../../shared/api-client.js';
import {
  isLegacySavedSummary,
  parseTextSize,
  safeDiagnosticsText,
  type SavedSummary,
} from '../../shared/client-state.js';
import { renderDetailedSummary } from '../../shared/render-summary.js';
import {
  canResumeSummaryJob,
  forgetSummaryJob,
  loadSummaryJob,
  progressText,
  startSummaryJob,
  waitForSummaryJob,
  type PendingSummaryJob,
} from '../../shared/summary-job.js';
import { bindCopyTranscript } from '../../shared/copy-transcript.js';
import { firstYouTubeUrl, videoIdFrom, youtubeThumbnailUrl } from '../../shared/youtube-input.js';
import { LatestVideoTitleLookup } from '../../shared/video-title.js';
import { getYouTubeTabContext } from './tab-context.js';
import {
  DEFAULT_BACKEND_URL,
  loadLastSummary,
  loadSettings,
  saveLastSummary,
  saveSettings,
} from './settings.js';
import './styles.css';

interface RenderedSummary {
  response: StoredSummaryResult;
  title?: string;
  url: string;
}

const form = requiredElement<HTMLFormElement>('summary-form');
const urlInput = requiredElement<HTMLInputElement>('url');
const titleInput = requiredElement<HTMLInputElement>('title');
const passwordInput = requiredElement<HTMLInputElement>('password');
const togglePasswordButton = requiredElement<HTMLButtonElement>('toggle-password');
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
const videoContext = requiredElement<HTMLElement>('video-context');
const contextLabel = requiredElement<HTMLSpanElement>('context-label');
const detectedTitle = requiredElement<HTMLElement>('detected-title');
const settingsDialog = requiredElement<HTMLDialogElement>('settings-dialog');
const settingsButton = requiredElement<HTMLButtonElement>('settings-button');
const closeSettingsButton = requiredElement<HTMLButtonElement>('close-settings');
const saveSettingsButton = requiredElement<HTMLButtonElement>('save-settings');
const cancelButton = requiredElement<HTMLButtonElement>('cancel-request');
const retryButton = requiredElement<HTMLButtonElement>('retry-request');
const diagnosticsButton = requiredElement<HTMLButtonElement>('copy-diagnostics');
const errorActions = requiredElement<HTMLElement>('error-actions');
const testConnectionButton = requiredElement<HTMLButtonElement>('test-connection');
const connectionStatus = requiredElement<HTMLParagraphElement>('connection-status');
const freeUserUsage = requiredElement<HTMLElement>('free-user-usage');
const freeSharedUsage = requiredElement<HTMLElement>('free-shared-usage');
const textSizeInput = requiredElement<HTMLSelectElement>('text-size');
const videoThumbnail = requiredElement<HTMLImageElement>('video-thumbnail');

let detectedUrl: string | undefined;
let detectedVideoId: string | undefined;
let activeTabId: number | undefined;
let activeRequest: AbortController | undefined;
let activeRequestKind: 'generate' | 'regenerate' | undefined;
let renderedSummary: RenderedSummary | undefined;
let refreshVersion = 0;
let manualOverride = false;
let lastFailure: Error | undefined;
let lastAttemptWasRegeneration = false;
let savedSummary: SavedSummary | undefined;
const jobKey = (videoId: string): string => `nbs-extension-job:${videoId}`;
const videoTitleLookup = new LatestVideoTitleLookup(DEFAULT_BACKEND_URL);

pasted.addEventListener('input', () => {
  clearResult();
  errorActions.hidden = true;
  lastFailure = undefined;
  setStatus('');
  setBusy(false);
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void submitSummary();
});

urlInput.addEventListener('input', () => {
  manualOverride = true;
  detectedUrl = undefined;
  detectedVideoId = undefined;
  titleInput.value = '';
  contextLabel.textContent = 'Manual link';
  detectedTitle.textContent = urlInput.value.trim()
    ? 'Using pasted YouTube link'
    : 'Paste a link below';
  videoContext.dataset.detected = 'false';
  updateThumbnail(urlInput.value);
  requestVideoTitle(urlInput.value);
  showControlsForNewVideo();
});

urlInput.addEventListener('paste', (event) => {
  useYouTubeUrlFromPaste(event, urlInput);
});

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
const resetTranscriptCopy = bindCopyTranscript(
  DEFAULT_BACKEND_URL,
  urlInput,
  passwordInput,
  onCopying,
  openSettings,
);
retryButton.addEventListener('click', () => void submitSummary(lastAttemptWasRegeneration));
diagnosticsButton.addEventListener('click', () => void copyDiagnostics());
testConnectionButton.addEventListener('click', () => void testConnection());

textSizeInput.addEventListener('change', () => {
  const textSize = parseTextSize(textSizeInput.value);
  applyTextSize(textSize);
  void saveSettings({ password: passwordInput.value.trim(), textSize });
});

settingsButton.addEventListener('click', () => openSettings());
closeSettingsButton.addEventListener('click', () => settingsDialog.close());
saveSettingsButton.addEventListener('click', () => settingsDialog.close());
settingsDialog.addEventListener('close', () => {
  void saveSettings({
    password: passwordInput.value.trim(),
    textSize: parseTextSize(textSizeInput.value),
  });
});
videoThumbnail.addEventListener('error', () => {
  videoThumbnail.hidden = true;
});

chrome.tabs.onActivated.addListener(() => {
  manualOverride = false;
  void fillFromActiveTab();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId !== activeTabId || (!changeInfo.url && !changeInfo.title)) return;
  if (changeInfo.url) manualOverride = false;
  if (!manualOverride) void fillFromActiveTab();
});

void initialize();

async function initialize(): Promise<void> {
  const [settings, storedSummary] = await Promise.all([loadSettings(), loadLastSummary()]);
  savedSummary = storedSummary;
  passwordInput.value = settings.password;
  textSizeInput.value = settings.textSize;
  applyTextSize(settings.textSize);
  await fillFromActiveTab();
}

async function fillFromActiveTab(): Promise<void> {
  const version = ++refreshVersion;
  let tab: chrome.tabs.Tab | undefined;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    return;
  }
  if (version !== refreshVersion) return;
  activeTabId = tab?.id;

  const context = getYouTubeTabContext(tab);
  if (!context) {
    videoTitleLookup.cancel();
    clearDetectedVideo();
    return;
  }

  const changedVideo = detectedVideoId !== context.videoId;
  if (changedVideo) showControlsForNewVideo(context.url);
  detectedUrl = context.url;
  detectedVideoId = context.videoId;
  urlInput.value = context.url;
  titleInput.value = context.title ?? '';
  contextLabel.textContent = 'Current video';
  detectedTitle.textContent = context.title ?? 'YouTube video';
  videoContext.dataset.detected = 'true';
  updateThumbnail(context.url);
  if (context.title) videoTitleLookup.cancel();
  else requestVideoTitle(context.url);
  if (changedVideo && savedSummary?.response.videoId === context.videoId) {
    restoreSummary(savedSummary);
  } else if (!changedVideo && renderedSummary) {
    renderedSummary.url = context.url;
    renderedSummary.title = context.title;
  }
  if (changedVideo) {
    const job = loadSummaryJob(jobKey(context.videoId));
    if (job) void runSummaryJob(job, context.videoId);
  }
}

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

  const input: SummarizeInput = {
    url: previous?.url ?? urlInput.value.trim(),
    title: previous?.title ?? (titleInput.value.trim() || undefined),
    language: 'en',
  };
  const expectedVideoId = videoIdFrom(input.url);
  if (!expectedVideoId) {
    lastAttemptWasRegeneration = false;
    retryButton.hidden = false;
    lastFailure = new ApiClientError('Paste a valid YouTube video link.', 'INVALID_VIDEO_URL');
    setStatus(lastFailure.message, 'error');
    errorActions.hidden = false;
    return;
  }
  const key = jobKey(expectedVideoId);
  const job =
    (pasted.value.trim() ? undefined : loadSummaryJob(key)) ??
    startSummaryJob(input, regenerate, key, pasted.value.trim());
  await runSummaryJob(job, expectedVideoId);
}

async function runSummaryJob(job: PendingSummaryJob, expectedVideoId: string): Promise<void> {
  if (activeRequest || copying) return;
  const { input, regenerate } = job;
  const key = jobKey(expectedVideoId);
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
  void saveSettings({ password, textSize: parseTextSize(textSizeInput.value) });

  try {
    const response = await waitForSummaryJob(job, password, controller.signal, {
      apiBase: DEFAULT_BACKEND_URL,
      key,
      onProgress: (stage) => {
        if (activeRequest === controller) setStatus(progressText[stage]);
      },
    });
    if (activeRequest !== controller) return;
    forgetSummaryJob(job.id, key);
    if (expectedVideoId && response.videoId !== expectedVideoId) {
      throw new ApiClientError('The returned summary was for a different video. Try again.');
    }
    const resolvedTitle = videoIdFrom(input.url) === response.videoId ? input.title?.trim() : '';
    renderResult(response, { ...input, title: resolvedTitle || input.title });
    if (renderedSummary && !job.pasted) {
      savedSummary = { ...renderedSummary, savedAt: new Date().toISOString() };
      void saveLastSummary(savedSummary);
    }
    setStatus(regenerate ? 'Fresh summary ready.' : 'Summary ready.', 'success');
    void refreshBackendStatus();
    if (settingsDialog.open) settingsDialog.close();
  } catch (error) {
    if (activeRequest !== controller) return;
    if (error instanceof ApiClientError && error.code === 'REQUEST_CANCELLED') return;
    if (!canResumeSummaryJob(error)) forgetSummaryJob(job.id, key);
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
    }
  }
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
    result.scrollIntoView({ block: 'nearest' });
  }
}

function setBusy(busy: boolean, regenerating = false): void {
  copyButton.disabled = busy || copying || needsPaste();
  copyButton.textContent = pasted.value.trim() ? 'Copy pasted text' : 'Copy transcript';
  retryButton.disabled = copying;
  submitButton.disabled = busy || copying || pasted.value.length > MAX_PASTE;
  pasted.disabled = busy;
  submitButton.textContent =
    busy && !regenerating
      ? 'Working…'
      : needsPaste()
        ? 'Paste transcript'
        : pasted.value.trim()
          ? 'Summarize pasted text'
          : 'Cut the BS';
  regenerateButton.disabled = busy || copying || needsPaste();
  regenerateLabel.textContent = busy && regenerating ? 'Regenerating…' : 'Regenerate';
  cancelButton.hidden = !busy;
  form.setAttribute('aria-busy', String(busy));
}

function clearDetectedVideo(): void {
  const previousDetectedUrl = detectedUrl;
  detectedUrl = undefined;
  detectedVideoId = undefined;
  titleInput.value = '';
  videoThumbnail.hidden = true;
  videoThumbnail.removeAttribute('src');

  if (manualOverride && urlInput.value.trim()) {
    contextLabel.textContent = 'Manual link';
    detectedTitle.textContent = 'Using pasted YouTube link';
  } else {
    if (previousDetectedUrl && urlInput.value === previousDetectedUrl) urlInput.value = '';
    contextLabel.textContent = 'Current video';
    detectedTitle.textContent = 'No YouTube video detected';
  }

  videoContext.dataset.detected = 'false';
  showControlsForNewVideo();
}

function showControlsForNewVideo(next = urlInput.value): void {
  if (syncDraft(next)) pastePanel.open = false;
  lastFailure = undefined;
  setBusy(false);
  resetTranscriptCopy();
  cancelActiveRequest();
  clearResult();
  errorActions.hidden = true;
  setStatus('');
}

function cancelActiveRequest(): void {
  if (!activeRequest) return;
  activeRequest.abort();
  activeRequest = undefined;
  const wasRegenerating = activeRequestKind === 'regenerate';
  activeRequestKind = undefined;
  setBusy(false, wasRegenerating);
}

function cancelFromButton(): void {
  if (!activeRequest) return;
  cancelActiveRequest();
  setStatus(
    pasted.value.trim()
      ? 'Stopped waiting. Submit again to retry.'
      : 'Stopped waiting. Select the summary action to resume.',
  );
}

function clearResult(): void {
  renderedSummary = undefined;
  result.hidden = true;
}

async function testConnection(): Promise<void> {
  const password = passwordInput.value.trim();
  void saveSettings({ password, textSize: parseTextSize(textSizeInput.value) });
  await refreshBackendStatus();
}

async function refreshBackendStatus(): Promise<void> {
  const password = passwordInput.value.trim();
  testConnectionButton.disabled = true;
  connectionStatus.dataset.state = '';
  showBalances();
  connectionStatus.textContent = 'Checking…';
  try {
    const backend = await checkBackend(DEFAULT_BACKEND_URL, { password, timeoutMs: 8_000 });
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
      error instanceof ApiClientError ? error.message : 'Connection test failed.';
    connectionStatus.dataset.state = 'error';
  } finally {
    testConnectionButton.disabled = false;
  }
}

async function copyDiagnostics(): Promise<void> {
  if (!lastFailure) return;
  try {
    await navigator.clipboard.writeText(
      safeDiagnosticsText('Chrome extension', lastFailure, navigator.onLine, navigator.userAgent),
    );
    diagnosticsButton.textContent = 'Copied diagnostics';
  } catch {
    setStatus('Diagnostics copy failed.', 'error');
  }
}

function restoreSummary(saved: SavedSummary): void {
  const url = detectedUrl ?? saved.url;
  const title = titleInput.value.trim() || saved.title;
  renderResult(saved.response, { url, title, language: saved.response.language }, { focus: false });
  if (isLegacySavedSummary(saved)) {
    setStatus('Saved summary from an older version. Use Regenerate to replace it.');
  }
  if (settingsDialog.open) settingsDialog.close();
}

function updateThumbnail(url: string): void {
  const thumbnail = youtubeThumbnailUrl(url);
  if (!thumbnail) {
    videoThumbnail.hidden = true;
    videoThumbnail.removeAttribute('src');
    return;
  }
  videoThumbnail.src = thumbnail;
  videoThumbnail.hidden = false;
}

function requestVideoTitle(url: string): void {
  videoTitleLookup.request(url, (title, videoId) => {
    if (videoIdFrom(urlInput.value) !== videoId) return;
    titleInput.value = title;
    detectedTitle.textContent = title;
    if (renderedSummary?.response.videoId === videoId) {
      renderedSummary.title = title;
      savedSummary = { ...renderedSummary, savedAt: new Date().toISOString() };
      void saveLastSummary(savedSummary);
    }
  });
}

function applyTextSize(size: ReturnType<typeof parseTextSize>): void {
  document.documentElement.dataset.textSize = size;
}

function setStatus(message: string, state: 'info' | 'success' | 'error' = 'info'): void {
  status.textContent = message;
  status.dataset.state = message ? state : '';
}

function togglePasswordVisibility(): void {
  const visible = passwordInput.type === 'text';
  passwordInput.type = visible ? 'password' : 'text';
  togglePasswordButton.setAttribute('aria-pressed', String(!visible));
  togglePasswordButton.setAttribute('aria-label', visible ? 'Show password' : 'Hide password');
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

function openSettings(): void {
  if (!settingsDialog.open) settingsDialog.showModal();
  void refreshBackendStatus();
}
