import { ApiClientError, requestSummaryJob } from '../../shared/api-client.js';
import type { SummarizeInput, SummaryResult } from '../../shared/api-client.js';
import { videoIdFrom } from '../../shared/youtube-input.js';

const STORAGE_KEY = 'nbs-pending-summary-job';
const MAX_RESUME_AGE_MS = 23 * 60 * 60 * 1000;
const WAIT_LIMIT_MS = 135_000;
const POLL_INTERVAL_MS = 1_500;

export interface PendingSummaryJob {
  id: string;
  input: SummarizeInput;
  regenerate: boolean;
  createdAt: number;
  accepted: boolean;
}

export function loadSummaryJob(): PendingSummaryJob | undefined {
  try {
    const job = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as PendingSummaryJob | null;
    if (
      job &&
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
  } catch {
    // A damaged entry or blocked local storage does not prevent a new request.
  }
  return undefined;
}

export function forgetSummaryJob(id: string): void {
  try {
    if (loadSummaryJob()?.id === id) localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be blocked; the visible session can still finish.
  }
}

function rememberSummaryJob(job: PendingSummaryJob): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(job));
  } catch {
    // The current session can still poll using its in-memory job ID.
  }
}

export function startSummaryJob(input: SummarizeInput, regenerate: boolean): PendingSummaryJob {
  const job = {
    id: crypto.randomUUID(),
    input,
    regenerate,
    createdAt: Date.now(),
    accepted: false,
  };
  rememberSummaryJob(job);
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
): Promise<SummaryResult> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const result = await requestSummaryJob(job.id, job.accepted ? undefined : job.input, {
        signal,
        password: job.accepted ? undefined : password,
        regenerate: job.regenerate,
        timeoutMs: 7_000,
      });
      if (result) return result;
      if (!job.accepted) {
        job.accepted = true;
        if (loadSummaryJob()?.id === job.id) rememberSummaryJob(job);
      }
    } catch (error) {
      if (!canResumeSummaryJob(error)) throw error;
    }
    await pause(signal);
  }
  if (signal.aborted) throw new ApiClientError('Request cancelled.', 'REQUEST_CANCELLED');
  throw new ApiClientError(
    'Could not get the result yet. Retry to check the same job.',
    'JOB_WAIT_TIMEOUT',
  );
}

function pause(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, POLL_INTERVAL_MS);
    signal.addEventListener('abort', finish, { once: true });
  });
}
