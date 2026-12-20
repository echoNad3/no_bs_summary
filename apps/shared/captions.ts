export function hideCaptionRetry(code: string): boolean {
  return [
    'CAPTION_SERVICE_CREDITS_EXHAUSTED',
    'OWNER_REQUIRED',
    'INVALID_PASSWORD',
    'NO_CAPTIONS',
  ].includes(code);
}

/** Move a single live region with the action that started the job. */
export function bindFeedback(input: HTMLInputElement) {
  const status = document.getElementById('status')!;
  const errors = document.getElementById('error-actions')!;
  const cancel = document.getElementById('cancel-request')!;
  const top = status.parentElement!,
    original = cancel.parentElement!;
  const bottom = document.querySelector<HTMLElement>('.regenerate-actions')!;
  const result = bottom.parentElement!;
  input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
  function place(regenerating = false) {
    const below = regenerating && !result.hidden;
    status.textContent = '';
    errors.hidden = true;
    errors.querySelector('details')!.open = false;
    (below ? bottom : original).append(cancel);
    (below ? result : top).append(status, errors);
  }
  function reveal() {
    if (status.parentElement === result && bottom.getBoundingClientRect().top < innerHeight)
      (errors.hidden ? status : errors).scrollIntoView({ block: 'nearest' });
  }
  function invalid() {
    place();
    input.setAttribute('aria-invalid', 'true');
    status.dataset.state = 'error';
    status.textContent = 'Paste a valid YouTube video link.';
    input.focus();
  }
  return { place, reveal, invalid };
}
