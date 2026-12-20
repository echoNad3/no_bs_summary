import { z } from 'zod';
import { fetchWithOneRetry } from '../http.js';
import { withinDeadline, type RequestContext } from '../request-context.js';
import { normalizeSegments } from './normalize.js';
import {
  languageSchema,
  sameLanguageFamily,
  TranscriptError,
  videoIdSchema,
  type TranscriptProvider,
  type TranscriptResult,
} from './provider.js';

const cue = z.object({ text: z.string(), duration: z.number().nonnegative() });
const fetchSchema = z.object({
  video_id: videoIdSchema,
  language: languageSchema,
  segments: z.array(cue.extend({ start: z.number().nonnegative() })),
});
const supaSchema = z.object({
  lang: languageSchema,
  content: z.array(cue.extend({ offset: z.number().nonnegative() })),
});

type Source = 'supadata' | 'fetchtranscript';
export type CaptionProvider = TranscriptProvider & {
  fetchRawTranscript(id: string, context: RequestContext): Promise<TranscriptResult>;
};

export class HostedCaptions implements CaptionProvider {
  constructor(
    readonly name: Source,
    private readonly key: string,
    private readonly reportBalance?: (remaining: number) => void,
    private readonly backup?: CaptionProvider,
    private readonly depleted?: (ctx: RequestContext) => Promise<boolean>,
    private readonly unconfirmed?: () => void,
  ) {}

  fetchTranscript(id: string, ctx: RequestContext, language?: string) {
    return this.track(id, ctx, language);
  }

  fetchRawTranscript(id: string, ctx: RequestContext) {
    return this.track(id, ctx);
  }

  private async track(
    id: string,
    ctx: RequestContext,
    language?: string,
  ): Promise<TranscriptResult> {
    videoIdSchema.parse(id);
    const backup = this.backup;
    const skip = await this.depleted?.(ctx);
    if (ctx.signal.aborted) throw new DOMException('Request cancelled', 'AbortError');
    if (!backup) {
      if (skip) throw new TranscriptError('Caption credits exhausted.', 402);
      return this.request(id, ctx, language);
    }
    // A timeout may still spend a credit. Only switch on an explicit rejection.
    if (!skip) {
      const timeout = Math.max(1, Math.min(18000, ctx.deadlineAt - Date.now()));
      const controller = new AbortController();
      const cancel = () => controller.abort();
      ctx.signal.addEventListener('abort', cancel, { once: true });
      const primary = { ...ctx, signal: controller.signal, deadlineAt: Date.now() + timeout };
      try {
        return await withinDeadline(this.request(id, primary, language), primary);
      } catch (error) {
        if (!(error instanceof TranscriptError)) {
          this.unconfirmed?.();
          console.warn(
            JSON.stringify({
              event: 'caption_outcome_unknown',
              source: this.name,
              backupStarted: false,
            }),
          );
          throw error;
        }
        const status = error.status ?? 0;
        if (
          ctx.signal.aborted ||
          Date.now() >= ctx.deadlineAt ||
          (![401, 402, 403, 408, 429].includes(status) && status < 500)
        )
          throw error;
        console.info(
          JSON.stringify({ event: 'caption_fallback', source: this.name, status, overlap: false }),
        );
        ctx.transcriptRetries++;
      } finally {
        cancel();
        ctx.signal.removeEventListener('abort', cancel);
      }
    }
    const result = language
      ? await backup.fetchTranscript(id, ctx, language)
      : await backup.fetchRawTranscript(id, ctx);
    return { ...result, provider: this.name, metadata: { source: backup.name } };
  }

  private async request(
    id: string,
    ctx: RequestContext,
    language?: string,
  ): Promise<TranscriptResult> {
    const supa = this.name === 'supadata';
    const endpoint = supa
      ? new URL('https://api.supadata.ai/v1/transcript')
      : new URL('https://api.fetchtranscript.com/v1/transcripts/' + id);
    if (supa) {
      endpoint.searchParams.set('url', 'https://youtu.be/' + id);
      endpoint.searchParams.set('mode', 'native');
    } else endpoint.searchParams.set('format', 'json');
    if (language) endpoint.searchParams.set('lang', language);
    const headers: Record<string, string> = supa
      ? { 'x-api-key': this.key }
      : { Authorization: 'Bearer ' + this.key };
    // The pinned Worker runtime rejects redirect: 'error'. Never forward API
    // credentials to redirect targets. Only accept the original endpoint's 200.
    const init: RequestInit = { headers, redirect: 'manual', signal: ctx.signal };
    const response = this.backup
      ? await fetch(endpoint.href, init)
      : (
          await fetchWithOneRetry(endpoint.href, init, ctx, {
            defaultDelayMs: 1000,
            retryNetwork: false,
            isRetryableStatus: (s) => s === 408 || s >= 500,
          })
        ).response;
    if (response.status >= 300 && response.status < 400)
      throw new TranscriptError('Unexpected caption redirect.', 502);
    if (!supa) {
      const balance = response.headers.get('x-credits-remaining');
      if (response.status === 402) this.reportBalance?.(0);
      else if (balance && /^\d+$/.test(balance)) this.reportBalance?.(Number(balance));
    }
    if (response.status !== 200) {
      const status = response.status;
      const error = await response
        .json<{ error?: string; details?: string; upgradeUrl?: string }>()
        .catch(() => null);
      if (status === 404 || error?.error === 'transcript-unavailable')
        throw new TranscriptError('No captions available.', 404);
      if (
        status === 402 ||
        (error?.error === 'limit-exceeded' &&
          (error.upgradeUrl || error.details === 'Plan usage limit was exceeded.'))
      ) {
        if (supa) this.reportBalance?.(0);
        throw new TranscriptError('Caption credits exhausted.', 402);
      }
      throw new TranscriptError('Caption request failed.', status);
    }
    const body: unknown = await response.json();
    const data = supa ? fromSupadata(body) : fromFetchTranscript(body, id);
    if (language && !sameLanguageFamily(data.language, language))
      throw new TranscriptError('No captions in the requested language.', 404);
    const normalized = normalizeSegments(data.segments);
    if (!normalized.text) throw new TranscriptError('No captions available.', 404);
    return {
      provider: this.name,
      videoId: id,
      language: data.language,
      ...normalized,
      rawText: data.segments.map((s) => s.text).join('\n'),
    };
  }
}
function fromSupadata(body: unknown) {
  const data = supaSchema.parse(body);
  return {
    language: data.lang,
    segments: data.content.map((s) => ({
      text: s.text,
      startMs: Math.round(s.offset),
      durationMs: Math.round(s.duration),
    })),
  };
}
function fromFetchTranscript(body: unknown, id: string) {
  const data = fetchSchema.parse(body);
  if (data.video_id !== id) throw new TranscriptError('Wrong video returned.');
  return {
    language: data.language,
    segments: data.segments.map((s) => ({
      text: s.text,
      startMs: Math.round(s.start * 1000),
      durationMs: Math.round(s.duration * 1000),
    })),
  };
}

export async function supadataBalance(key: string) {
  const response = await fetch('https://api.supadata.ai/v1/me', {
    headers: { 'x-api-key': key },
    redirect: 'manual',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) return;
  const { maxCredits, usedCredits } = z
    .object({
      maxCredits: z.number().int().nonnegative(),
      usedCredits: z.number().int().nonnegative(),
    })
    .parse(await response.json());
  return { limit: maxCredits, remaining: Math.max(0, maxCredits - usedCredits) };
}
