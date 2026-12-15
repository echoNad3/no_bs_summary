import { ApiClientError, requestSummaryJob, summarizeVideo } from './api-client.js';
import type { SummarizeInput, SummaryProgress, SummaryResult } from './api-client.js';
import { videoIdFrom } from './youtube-input.js';

const STORAGE_KEY = 'nbs-pending-summary-job';
const MAX_RESUME_AGE_MS = 23 * 60 * 60 * 1000;
const WAIT_LIMIT_MS = 135_000;
const INITIAL_POLL_MS = 1_500;
const MAX_POLL_MS = 8_000;

export const progressText: Record<SummaryProgress, string> = {
  queued: 'Waiting to start…',
  captions: 'Fetching captions…',
  writing: 'Writing summary…',
  running: 'Working on your summary…',
  reconnecting: 'Reconnecting to your summary…',
};

export interface PendingSummaryJob {
  id: string;
  input: SummarizeInput;
  regenerate: boolean;
  createdAt: number;
  accepted: boolean;
  pasted?: string;
}

export function loadSummaryJob(key = STORAGE_KEY): PendingSummaryJob | undefined {
  try {
    const job = JSON.parse(localStorage.getItem(key) ?? 'null') as PendingSummaryJob | null;
    if (
      job &&
      job.pasted === undefined &&
      typeof job.id === 'string' &&
      typeof job.regenerate === 'boolean' &&
      typeof job.accepted === 'boolean' &&
      typeof job.createdAt === 'number' &&
      Date.now() - job.createdAt < MAX_RESUME_AGE_MS &&
      typeof job.input?.url === 'string' &&
      videoIdFrom(job.input.url) &&
      job.input.language === 'en' &&
      (job.input.title === undefined || typeof job.input.title === 'string')
    )
      return job;
    if (job) localStorage.removeItem(key);
  } catch {
    // A damaged entry or blocked local storage does not prevent a new request.
  }
  return undefined;
}

export function forgetSummaryJob(id: string, key = STORAGE_KEY): void {
  try {
    if (loadSummaryJob(key)?.id === id) localStorage.removeItem(key);
  } catch {
    // Storage can be blocked; the visible session can still finish.
  }
}

function rememberSummaryJob(job: PendingSummaryJob, key: string): void {
  try {
    localStorage.setItem(key, JSON.stringify(job));
  } catch {
    // The current session can still poll using its in-memory job ID.
  }
}

export function startSummaryJob(
  input: SummarizeInput,
  regenerate: boolean,
  key = STORAGE_KEY,
  pasted?: string,
): PendingSummaryJob {
  const job = {
    id: crypto.randomUUID(),
    input,
    regenerate,
    createdAt: Date.now(),
    accepted: false,
  };
  // User-supplied captions never enter local storage or a durable job.
  if (pasted) return { ...job, pasted };
  rememberSummaryJob(job, key);
  return job;
}

export function canResumeSummaryJob(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (['REQUEST_TIMEOUT', 'BACKEND_UNREACHABLE', 'JOB_WAIT_TIMEOUT'].includes(error.code) ||
      ((error.status ?? 0) >= 500 && ['INVALID_RESPONSE', 'REQUEST_FAILED'].includes(error.code)))
  );
}

export async function waitForSummaryJob(
  job: PendingSummaryJob,
  password: string,
  signal: AbortSignal,
  options: { apiBase?: string; key?: string; onProgress?: (stage: SummaryProgress) => void } = {},
): Promise<SummaryResult> {
  const { apiBase, key = STORAGE_KEY, onProgress } = options;
  if (job.pasted) {
    onProgress?.('writing');
    return summarizeVideo(apiBase ?? '', job.input, { signal, password, transcript: job.pasted });
  }
  let lastStage: SummaryProgress | undefined;
  const report = (stage: SummaryProgress) => {
    if (lastStage === stage) return;
    lastStage = stage;
    onProgress?.(stage);
  };
  const deadline = Date.now() + WAIT_LIMIT_MS;
  let interval = INITIAL_POLL_MS;
  while (!signal.aborted && Date.now() < deadline) {
    if (!canPoll()) {
      await pause(signal, deadline - Date.now());
      continue;
    }
    try {
      const result = await requestSummaryJob(job.id, job.accepted ? undefined : job.input, {
        signal,
        password: job.accepted ? undefined : password,
        regenerate: job.regenerate,
        timeoutMs: 7_000,
        apiBase,
        onProgress: report,
      });
      if (result) return result;
      if (!job.accepted) {
        job.accepted = true;
        if (loadSummaryJob(key)?.id === job.id) rememberSummaryJob(job, key);
      }
    } catch (error) {
      if (!canResumeSummaryJob(error)) throw error;
      report('reconnecting');
    }
    await pause(signal, Math.min(interval, deadline - Date.now()));
    interval = Math.min(interval * 2, MAX_POLL_MS);
  }
  if (signal.aborted) throw new ApiClientError('Request cancelled.', 'REQUEST_CANCELLED');
  throw new ApiClientError(
    'Could not get the result yet. Retry to check the same job.',
    'JOB_WAIT_TIMEOUT',
  );
}

function canPoll(): boolean {
  return globalThis.navigator?.onLine !== false && !globalThis.document?.hidden;
}

function pause(signal: AbortSignal, delay: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      globalThis.removeEventListener?.('online', wake);
      globalThis.document?.removeEventListener('visibilitychange', wake);
      resolve();
    };
    const wake = () => {
      if (canPoll()) finish();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
    globalThis.addEventListener?.('online', wake);
    globalThis.document?.addEventListener('visibilitychange', wake);
  });
}
