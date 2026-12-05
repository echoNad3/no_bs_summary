import { parseInlineMarkdown, parseSummaryBlocks } from './summary-format.js';

export function renderDetailedSummary(
  element: HTMLElement,
  summary: string,
  videoId?: string,
  startSeconds?: number[],
): void {
  const blocks = parseSummaryBlocks(summary);
  element.replaceChildren();

  let list: HTMLUListElement | undefined;
  const hasTimestamps =
    videoId &&
    /^[\w-]{11}$/u.test(videoId) &&
    Array.isArray(startSeconds) &&
    startSeconds.length === blocks.length;
  for (const [index, block] of blocks.entries()) {
    if (block.kind === 'topic') {
      if (!list) {
        list = document.createElement('ul');
        list.className = 'summary-topics';
        element.append(list);
      }
      const item = document.createElement('li');
      const label = document.createElement('strong');
      const seconds = hasTimestamps ? startSeconds?.[index] : undefined;
      if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0) {
        const link = document.createElement('a');
        link.className = 'summary-timestamp';
        link.href = `https://www.youtube.com/watch?v=${videoId}&t=${seconds}s`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        link.textContent = block.label;
        link.title = `Watch from ${clock}`;
        link.setAttribute('aria-label', `${block.label}, watch from ${clock}`);
        label.append(link, ': ');
      } else {
        label.textContent = `${block.label}: `;
      }
      item.append(label);
      appendInlineFormatting(item, block.body);
      list.append(item);
      continue;
    }

    list = undefined;
    const paragraph = document.createElement('p');
    appendInlineFormatting(paragraph, block.text);
    element.append(paragraph);
  }
}

function appendInlineFormatting(element: HTMLElement, text: string): void {
  for (const part of parseInlineMarkdown(text)) {
    if (part.kind === 'text') {
      element.append(document.createTextNode(part.text));
      continue;
    }
    const formatted = document.createElement(part.kind === 'strong' ? 'strong' : 'em');
    formatted.textContent = part.text;
    element.append(formatted);
  }
}
