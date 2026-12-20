import { checkBackend, type BackendStatus } from './api-client.js';

export function monthlyUsage(status: BackendStatus) {
  if (status.access === 'free') {
    const { user, shared } = status.freeGeneration;
    return {
      label: 'Guest videos this month',
      counter: user,
      note: !shared.remaining
        ? 'Guest access is full this month. Saved summaries still work.'
        : !user.remaining
          ? 'Your network has reached its limit. Saved summaries still work.'
          : shared.remaining < user.remaining
            ? 'Shared guest access is running low.'
            : 'Shared by this network. Copy and summarize within 10 minutes for one use. Saved results are free.',
    };
  }
  const credits = status.monthlyCredits;
  const counter =
    credits &&
    Number.isSafeInteger(credits.limit) &&
    credits.limit > 0 &&
    Number.isSafeInteger(credits.used) &&
    credits.used >= 0 &&
    credits.used <= credits.limit
      ? credits
      : undefined;
  return {
    label: 'Transcript credits this month',
    counter,
    note: !counter
      ? 'Monthly usage unavailable. Check again after your next transcript lookup.'
      : credits?.estimated
        ? 'Estimate. Refresh after the next successful lookup.'
        : counter.used === counter.limit
          ? 'All credits used. Saved transcripts still work.'
          : 'Includes all users. Saved transcripts are free.',
  };
}

export function bindSettingsUsage(
  apiBase: string,
  password: HTMLInputElement,
  dialog: HTMLDialogElement,
) {
  const button = dialog.querySelector<HTMLButtonElement>('#test-connection')!;
  const status = dialog.querySelector<HTMLElement>('#connection-status')!;
  const panel = dialog.querySelector<HTMLElement>('#monthly-usage')!;
  const label = dialog.querySelector<HTMLElement>('#usage-label')!;
  const value = dialog.querySelector<HTMLElement>('#usage-value')!;
  const meter = dialog.querySelector<HTMLProgressElement>('#usage-meter')!;
  const note = dialog.querySelector<HTMLElement>('#usage-note')!;
  let active: AbortController | undefined;
  let saved = '',
    verified: string | undefined;
  const done = dialog.querySelector<HTMLButtonElement>('#save-settings')!;

  function reset() {
    active?.abort();
    active = undefined;
    verified = undefined;
    done.disabled = false;
    panel.hidden = true;
    label.textContent = value.textContent = note.textContent = status.textContent = '';
    status.dataset.state = '';
    button.disabled = false;
    button.textContent = 'Check';
    meter.removeAttribute('value');
    meter.removeAttribute('max');
  }

  async function refresh() {
    reset();
    const key = password.value.trim();
    const controller = new AbortController();
    active = controller;
    button.disabled = true;
    status.textContent = 'Checking access…';
    try {
      const backend = await checkBackend(apiBase, {
        password: key,
        timeoutMs: 8000,
        signal: controller.signal,
      });
      if (active !== controller || key !== password.value.trim()) return;
      if (key && backend.access !== 'owner') {
        status.textContent = 'Incorrect password. Clear it for guest access.';
        status.dataset.state = 'error';
        return;
      }
      verified = key;
      const usage = monthlyUsage(backend);
      status.textContent = backend.access === 'owner' ? 'Owner access' : 'Guest access';
      status.dataset.state = 'success';
      button.textContent = 'Refresh';
      label.textContent = usage.label;
      note.textContent = usage.note;
      meter.hidden = !usage.counter;
      if (usage.counter) {
        const { used, limit } = usage.counter;
        value.textContent = `${used} of ${limit} used`;
        meter.max = limit;
        meter.value = used;
      }
      panel.hidden = false;
    } catch {
      if (active !== controller) return;
      status.textContent = 'Couldn’t check access. Try again.';
      status.dataset.state = 'error';
    } finally {
      if (active === controller) button.disabled = false;
    }
  }
  password.addEventListener('input', () => {
    reset();
    if (!password.value.trim()) void refresh();
    else status.textContent = 'Check password to see usage.';
  });
  dialog.addEventListener('close', () => {
    reset();
    password.value = saved;
    dialog.querySelector('details')?.removeAttribute('open');
  });
  button.addEventListener('click', () => void refresh());
  password.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      done.click();
    }
  });
  return {
    load(key: string) {
      password.value = saved = key;
    },
    current: () => saved,
    refresh,
    async commit(save: (value: string) => void) {
      const key = password.value.trim();
      if (key !== saved) {
        if (key && verified !== key) {
          const check = refresh();
          done.disabled = true;
          await check;
          if (!dialog.open || key !== password.value.trim()) return;
          done.disabled = false;
          if (verified !== key) {
            password.focus();
            return;
          }
        }
        saved = key;
        save(key);
      }
      dialog.close();
    },
  };
}
