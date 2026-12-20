import { bindSettingsUsage } from '../../shared/settings-usage.js';
import { bindFeedback, hideCaptionRetry } from '../../shared/captions.js';
import { ApiClientError, CURRENT_SUMMARY_OUTPUT_VERSION } from '../../shared/api-client.js';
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
const copyButton = requiredElement<HTMLButtonElement>('copy-transcript');
let copying = false;
function onCopying(active: boolean) {
  copying = active;
  setBusy(!!activeRequest, activeRequestKind === 'regenerate');
}
const submitButton = requiredElement<HTMLButtonElement>('submit');
const regenerateButton = requiredElement<HTMLButtonElement>('regenerate');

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
const feedback = bindFeedback(urlInput);
const access = bindSettingsUsage(DEFAULT_BACKEND_URL, passwordInput, settingsDialog);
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
  if (
    lastFailure instanceof ApiClientError &&
    ['INVALID_PASSWORD', 'OWNER_REQUIRED'].includes(lastFailure.code)
  ) {
    lastFailure = undefined;
    errorActions.hidden = true;
    setStatus('');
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
  access.current,
  feedback.invalid,
);
retryButton.addEventListener('click', () => void submitSummary(lastAttemptWasRegeneration));
diagnosticsButton.addEventListener('click', () => void copyDiagnostics());

textSizeInput.addEventListener('change', () => {
  const textSize = parseTextSize(textSizeInput.value);
  applyTextSize(textSize);
  void saveSettings({ password: access.current(), textSize });
});

settingsButton.addEventListener('click', () => openSettings());
closeSettingsButton.addEventListener('click', () => settingsDialog.close());
saveSettingsButton.addEventListener(
  'click',
  () =>
    void access.commit(
      (password) => void saveSettings({ password, textSize: parseTextSize(textSizeInput.value) }),
    ),
);
settingsDialog.addEventListener('close', () => {
  if (passwordInput.type === 'text') togglePasswordVisibility();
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
  access.load(settings.password);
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
  if (changedVideo) showControlsForNewVideo();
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
  if (activeRequest || copying) return;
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
    lastFailure = undefined;
    feedback.invalid();
    return;
  }
  const key = jobKey(expectedVideoId);
  const existing = loadSummaryJob(key);
  const job =
    existing && existing.regenerate === regenerate
      ? existing
      : startSummaryJob(input, regenerate, key);
  await runSummaryJob(job, expectedVideoId);
}

async function runSummaryJob(job: PendingSummaryJob, expectedVideoId: string): Promise<void> {
  if (activeRequest || copying) return;
  const { input, regenerate } = job;
  const key = jobKey(expectedVideoId);
  const password = access.current();
  const controller = new AbortController();
  activeRequest = controller;
  activeRequestKind = regenerate ? 'regenerate' : 'generate';
  lastAttemptWasRegeneration = regenerate;
  lastFailure = undefined;
  errorActions.hidden = true;
  diagnosticsButton.textContent = 'Copy diagnostics';
  resetTranscriptCopy();
  if (!regenerate) clearResult();
  feedback.place(regenerate);
  setBusy(true, regenerate);
  setStatus(regenerate ? 'Regenerating…' : 'Working…');
  feedback.reveal();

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
    feedback.place();
    renderResult(response, { ...input, title: resolvedTitle || input.title });
    if (renderedSummary) {
      savedSummary = { ...renderedSummary, savedAt: new Date().toISOString() };
      void saveLastSummary(savedSummary);
    }
    setStatus(regenerate ? 'Fresh summary ready.' : 'Summary ready.', 'success');
    if (settingsDialog.open) settingsDialog.close();
  } catch (error) {
    if (activeRequest !== controller) return;
    if (error instanceof ApiClientError && error.code === 'REQUEST_CANCELLED') return;
    if (!canResumeSummaryJob(error)) forgetSummaryJob(job.id, key);
    const code = error instanceof ApiClientError ? error.code : '';
    retryButton.hidden = hideCaptionRetry(code);
    lastFailure = error instanceof Error ? error : new Error('Unknown client error');
    setStatus(
      regenerate && renderedSummary && code === 'SUMMARY_FAILED'
        ? 'Couldn’t regenerate. Kept your previous summary.'
        : error instanceof ApiClientError
          ? error.message
          : 'Something went wrong. Try again.',
      'error',
    );
    errorActions.hidden = false;
    feedback.reveal();
    if (code.startsWith('FREE_') || code === 'INVALID_PASSWORD' || code === 'OWNER_REQUIRED') {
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
    response.readingText ?? response.summary,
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
  copyButton.disabled = busy || copying;
  retryButton.disabled = copying;
  submitButton.disabled = busy || copying;
  submitButton.textContent = busy && !regenerating ? 'Working…' : 'Cut the BS';
  regenerateButton.disabled = busy || copying;
  regenerateButton.hidden = busy && regenerating;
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

function showControlsForNewVideo(): void {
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
  setStatus('Stopped waiting. Select the summary action to resume.');
}

function clearResult(): void {
  feedback.place();
  renderedSummary = undefined;
  result.hidden = true;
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
  void access.refresh();
}
