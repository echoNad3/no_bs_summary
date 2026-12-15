import type { BackendStatus } from './api-client.js';

export function hideCaptionRetry(code: string): boolean {
  return [
    'CAPTION_SERVICE_CREDITS_EXHAUSTED',
    'OWNER_REQUIRED',
    'INVALID_PASSWORD',
    'NO_CAPTIONS',
  ].includes(code);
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
