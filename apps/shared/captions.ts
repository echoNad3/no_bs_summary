import type { BackendStatus } from './api-client.js';
import { videoIdFrom } from './youtube-input.js';

export const MAX_PASTE = 300_000;

export function offerPaste(code: string) {
  const blocked = code === 'CAPTION_SERVICE_CREDITS_EXHAUSTED' || code === 'PASTE_REQUIRED';
  if (
    blocked ||
    ['NO_CAPTIONS', 'TRANSCRIPT_FAILED', 'TRANSCRIPT_TIMEOUT', 'INVALID_TRANSCRIPT'].includes(code)
  ) {
    (document.getElementById('paste-panel') as HTMLDetailsElement).open = true;
  }
  return blocked || code === 'INVALID_PASSWORD' || code === 'INVALID_TRANSCRIPT';
}

export function showBalances(status?: BackendStatus) {
  const panel = document.getElementById('caption-balances')!;
  panel.hidden = status?.access !== 'owner';
  if (panel.hidden) return;
  for (const name of ['fetchtranscript', 'supadata'] as const) {
    const value = status?.captionCredits?.[name];
    const checked = status?.captionCheckedAt?.[name];
    const row = document.getElementById(name + '-left')!;
    row.textContent =
      value === undefined
        ? 'Unknown'
        : value === 0
          ? 'Empty'
          : (value < 10 ? 'Low · ' : '') + value + ' left';
    row.classList.toggle('low', value !== undefined && value < 10);
    document.getElementById(name + '-checked')!.textContent = checked
      ? 'Last checked ' + new Date(checked).toLocaleString()
      : name === 'fetchtranscript'
        ? 'Updated after an owner lookup.'
        : 'Check again later.';
  }
}

// Associate the draft with a video, not with a particular URL spelling or timestamp.
export function captionDraft(input: HTMLTextAreaElement, url: HTMLInputElement) {
  let bound: string | undefined;
  const count = document.getElementById('paste-count')!;
  function update() {
    if (!input.value) bound = undefined;
    else bound ??= videoIdFrom(url.value);
    const excess = input.value.length - MAX_PASTE;
    count.textContent =
      excess > 0
        ? 'Too long. Remove ' + excess.toLocaleString() + ' characters. Nothing was cut.'
        : input.value
          ? input.value.length.toLocaleString() + ' / 300,000 characters'
          : '';
    count.dataset.state = excess > 0 ? 'error' : '';
    input.setAttribute('aria-invalid', String(excess > 0));
  }
  input.addEventListener('input', update);
  return (next: string) => {
    const id = videoIdFrom(next);
    if (!id) return false;
    const discard = !!bound && bound !== id;
    if (discard) {
      input.value = '';
      update();
    }
    if (input.value) bound = id;
    return discard;
  };
}
