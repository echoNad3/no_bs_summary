import { normalizeSegments } from './normalize.js';
import type { TranscriptProvider, TranscriptSegment } from './provider.js';

// YouTube's "Show transcript" can put each timestamp on a line of its own.
export function pastedCaptions(value: unknown): TranscriptProvider | undefined {
  if (typeof value !== 'string' || value.length > 300000) return;
  const cues: TranscriptSegment[] = [];
  let start: number | undefined;
  const words: string[] = [];
  for (const raw of value.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    const time = /^(?:(\d{1,3}):)?(\d{1,2}):([0-5]\d)(?:\s+|$)/u.exec(line);
    if (time) start = (Number(time[1] ?? 0) * 3600 + Number(time[2]) * 60 + Number(time[3])) * 1000;
    const text = line.slice(time?.[0].length ?? 0).trim();
    if (!text) continue;
    words.push(text);
    if (start !== undefined) cues.push({ text, startMs: start, durationMs: 0 });
  }
  const timed =
    cues.length === words.length &&
    cues.length > 1 &&
    cues.every((cue, i) => cue.startMs >= (cues[i - 1]?.startMs ?? 0));
  const result = timed ? normalizeSegments(cues) : { text: words.join(' ').replace(/\s+/gu, ' ') };
  if (result.text.length < 30) return;
  return {
    name: 'pasted',
    async fetchTranscript(videoId, _ctx, language = 'en') {
      return { provider: 'pasted', videoId, language, ...result };
    },
  };
}
