import { ApiClientError, requestSummaryJob } from './api-client.js';
import type { SummarizeInput, SummaryProgress, SummaryResult } from './api-client.js';
import { videoIdFrom } from './youtube-input.js';

const STORAGE_KEY = 'nbs-pending-summary-job';
const MAX_RESUME_AGE_MS = 23 * 60 * 60 * 1000;
const WAIT_LIMIT_MS = 135_000;
const FIRST_CHECK_MS = 450;
const ACTIVE_POLL_MS = 1_250;
const MAX_BACKOFF_MS = 8_000;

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
}

export function loadSummaryJob(key = STORAGE_KEY): PendingSummaryJob | undefined {
  try {
    const job = JSON.parse(localStorage.getItem(key) ?? 'null') as PendingSummaryJob | null;
    if (
      job &&
      !('pasted' in job) &&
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
): PendingSummaryJob {
  const job = {
    id: crypto.randomUUID(),
    input,
    regenerate,
    createdAt: Date.now(),
    accepted: false,
  };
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
  let lastStage: SummaryProgress | undefined;
  let after: SummaryProgress | undefined;
  const report = (stage: SummaryProgress, waitForChange = false) => {
    after = waitForChange ? stage : undefined;
    if (lastStage === stage) return;
    lastStage = stage;
    onProgress?.(stage);
  };
  const deadline = Date.now() + WAIT_LIMIT_MS;
  let backoff = 0;
  let first = true;
  while (!signal.aborted && Date.now() < deadline) {
    if (!canPoll()) {
      await pause(signal, deadline - Date.now());
      continue;
    }
    let interval: number;
    try {
      const previous = after;
      const started = Date.now();
      const result = await requestSummaryJob(job.id, job.accepted ? undefined : job.input, {
        signal,
        password: job.accepted ? undefined : password,
        regenerate: job.regenerate,
        timeoutMs: Math.min(7_000, Math.max(1, deadline - started)),
        after,
        apiBase,
        onProgress: report,
      });
      if (result) return result;
      // A new server holds the next read until progress changes. Keep
      // timed polling for older servers and unexpected immediate replies.
      interval =
        after && (previous !== after || Date.now() - started >= ACTIVE_POLL_MS)
          ? 0
          : first
            ? FIRST_CHECK_MS
            : ACTIVE_POLL_MS;
      backoff = 0;
      if (!job.accepted) {
        job.accepted = true;
        if (loadSummaryJob(key)?.id === job.id) rememberSummaryJob(job, key);
      }
    } catch (error) {
      if (!canResumeSummaryJob(error)) throw error;
      report('reconnecting');
      backoff = backoff ? Math.min(backoff * 2, MAX_BACKOFF_MS) : 1500;
      interval = backoff;
    }
    first = false;
    if (interval > 0) await pause(signal, Math.min(interval, deadline - Date.now()));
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
