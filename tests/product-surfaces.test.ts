import { promises as fs } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseInlineMarkdown, parseSummaryBlocks } from '../apps/shared/summary-format.js';

describe('local MVP manifests', () => {
  it('declares an installable PWA with an Android URL share target', async () => {
    const manifest = JSON.parse(
      await fs.readFile('apps/pwa/public/manifest.webmanifest', 'utf8'),
    ) as Record<string, unknown>;

    expect(manifest).toMatchObject({
      name: 'No BS Summary',
      short_name: 'No BS',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#161616',
      theme_color: '#161616',
      prefer_related_applications: false,
      share_target: {
        action: '/share',
        method: 'GET',
        enctype: 'application/x-www-form-urlencoded',
        params: { title: 'title', text: 'text', url: 'url' },
      },
    });
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sizes: '192x192', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ sizes: '512x512', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ sizes: '512x512', type: 'image/png', purpose: 'maskable' }),
      ]),
    );
  });

  it('keeps both product surfaces dark-only with shared design tokens and no light flash', async () => {
    const [theme, sharedCss, pwaCss, extensionCss, pwaHtml, extensionHtml] = await Promise.all(
      [
        'apps/shared/theme.css',
        'apps/shared/app.css',
        'apps/pwa/src/styles.css',
        'apps/extension/src/styles.css',
        'apps/pwa/index.html',
        'apps/extension/sidepanel.html',
      ].map((file) => fs.readFile(file, 'utf8')),
    );

    expect(theme).toContain('color-scheme: dark');
    expect(theme).toContain('--color-bg: #161616');
    expect(theme).toContain('--color-text: #f1eee7');
    expect(theme).toContain('--color-border: #343230');
    expect(theme).toContain('--color-border-strong: #514c47');
    expect(theme).toContain('--color-accent: #e86437');
    expect(theme).toContain('--color-accent-glow: rgb(232 100 55 / 18%)');
    expect(theme).toContain('--space-6: 24px');
    expect(theme).toContain('--tap: 48px');
    expect(sharedCss).toContain('width: min(100%, 460px)');
    expect(sharedCss).toContain('border-radius: var(--radius-card)');
    expect(sharedCss).toContain('env(safe-area-inset-top, 0px)');
    expect(sharedCss).toContain('420px');
    expect(sharedCss).toContain('#usage-meter');
    expect(sharedCss).toContain('.access-status');
    expect(sharedCss).toContain('.resource-actions .resource-link + .resource-link');
    expect(pwaCss).toContain("@import '../../shared/theme.css'");
    expect(pwaCss).toContain('width: min(100%, 736px)');
    expect(extensionCss).toContain("@import '../../shared/theme.css'");
    expect(`${theme}\n${pwaCss}\n${extensionCss}`).not.toMatch(/#(?:ff8a61|ff7448)\b/iu);

    for (const html of [pwaHtml, extensionHtml]) {
      expect(html).toContain('<meta name="color-scheme" content="dark" />');
      expect(html).toContain('background: #161616');
      expect(html).not.toMatch(/theme[- ]toggle|light mode/iu);
    }
  });

  it('keeps the extension minimal and limited to production plus supported YouTube tabs', async () => {
    const manifestText = await fs.readFile('apps/extension/public/manifest.json', 'utf8');
    const manifest = JSON.parse(manifestText) as Record<string, unknown>;

    expect(manifest).toMatchObject({
      manifest_version: 3,
      name: 'No BS Summary',
      version: '0.9.8',
      minimum_chrome_version: '114',
      permissions: ['sidePanel', 'storage'],
      background: { service_worker: 'background.js', type: 'module' },
      side_panel: { default_path: 'sidepanel.html' },
    });
    expect(manifest.host_permissions).toEqual(
      expect.arrayContaining([
        'https://no-bs-summary.echonad3.workers.dev/*',
        'https://youtube.com/*',
        'https://www.youtube.com/*',
        'https://m.youtube.com/*',
        'https://music.youtube.com/*',
        'https://youtu.be/*',
      ]),
    );
    expect(manifestText).not.toContain('http://127.0.0.1');
    expect(manifestText).not.toMatch(/TRANSCRIPTAPI_API_KEY|GEMINI_API_KEY|OPENAI_API_KEY/u);
  });

  it('ships the required privacy policy without adding it to the primary UI', async () => {
    const [privacy, pwaHtml] = await Promise.all([
      fs.readFile('apps/pwa/public/privacy.html', 'utf8'),
      fs.readFile('apps/pwa/index.html', 'utf8'),
    ]);

    expect(pwaHtml).not.toContain('href="/privacy"');
    expect(privacy).toMatch(/Chrome\s+Web Store User Data Policy/u);
    expect(privacy).toContain('The URL and title of the active YouTube video.');
    expect(privacy).toContain('shared app password');
    expect(privacy).toContain('public network address');
    expect(privacy).toMatch(/keyed\s+hash/u);
    expect(privacy).toMatch(/only the text-size setting\s+may use Chrome Sync/iu);
    expect(privacy).toMatch(
      /Video titles stay on the device\s+for display and saved-result restoration/u,
    );
    const policy = privacy.replace(/\s+/gu, ' ');
    expect(policy).toContain('Full transcripts and the app password are not stored');
    expect(policy).not.toContain('Pasted captions');
    expect(policy).toContain('FetchTranscript, Supadata');
    expect(policy).toContain('For owner summaries, the backend sends captions to OpenAI');
    expect(policy).toContain('Google Gemini handles guest summaries');
  });

  it('turns a multi-topic detailed summary into separate labeled blocks', () => {
    expect(
      parseSummaryBlocks(
        '- **First topic:** Specific facts stay together.\n\n- **Second topic:** The conclusion stays separate.',
      ),
    ).toEqual([
      { kind: 'topic', label: 'First topic', body: 'Specific facts stay together.' },
      { kind: 'topic', label: 'Second topic', body: 'The conclusion stays separate.' },
    ]);
  });

  it('keeps mixed paragraphs, continued bullets, and nested bold text renderable', () => {
    expect(
      parseSummaryBlocks(
        'Short intro.\n\n- **Training research:** The studies mostly use beginners.\n  **Main caveat:** Results may not transfer to advanced lifters.\n- **Programming philosophy**: The plan rotates hard techniques.\n\nShort conclusion.',
      ),
    ).toEqual([
      { kind: 'paragraph', text: 'Short intro.' },
      {
        kind: 'topic',
        label: 'Training research',
        body: 'The studies mostly use beginners. **Main caveat:** Results may not transfer to advanced lifters.',
      },
      {
        kind: 'topic',
        label: 'Programming philosophy',
        body: 'The plan rotates hard techniques.',
      },
      { kind: 'paragraph', text: 'Short conclusion.' },
    ]);
    expect(inlineText('A **nested label** and \\*literal star\\*.')).toBe(
      'A nested label and *literal star*.',
    );
    expect(inlineText('An unmatched **marker never leaks.')).toBe(
      'An unmatched marker never leaks.',
    );
  });

  it('folds a legacy empty parent heading into its nested topics', () => {
    expect(
      parseSummaryBlocks(
        '- **Potential Structural Fixes:**\n - **Surgical Procedures:** One option.\n\n - **Orthotropics:** Another option.\n\n- **Immediate Changes:** Sleep on your side.',
      ),
    ).toEqual([
      {
        kind: 'topic',
        label: 'Potential Structural Fixes — Surgical Procedures',
        body: 'One option.',
      },
      {
        kind: 'topic',
        label: 'Potential Structural Fixes — Orthotropics',
        body: 'Another option.',
      },
      { kind: 'topic', label: 'Immediate Changes', body: 'Sleep on your side.' },
    ]);
  });

  it('parses safe inline emphasis without leaking Markdown markers', () => {
    expect(
      parseInlineMarkdown('Marvel cast *Noah Jupe* in **Secret Wars**, not \\*Fantastic Four\\*.'),
    ).toEqual([
      { kind: 'text', text: 'Marvel cast ' },
      { kind: 'emphasis', text: 'Noah Jupe' },
      { kind: 'text', text: ' in ' },
      { kind: 'strong', text: 'Secret Wars' },
      { kind: 'text', text: ', not *Fantastic Four*.' },
    ]);
    expect(inlineText('Watch *Avengers* and **X-Men**; ignore *broken markup.')).toBe(
      'Watch Avengers and X-Men; ignore broken markup.',
    );
    expect(inlineText('The calculation is 2*3 and 5 * 10.')).toBe(
      'The calculation is 2*3 and 5 * 10.',
    );
  });

  it('precaches the built JS and CSS needed for a first offline launch', async () => {
    const worker = await fs.readFile('apps/pwa/public/sw.js', 'utf8');
    expect(worker).toContain("const CACHE = 'nbs-shell-v28'");
    expect(worker).toContain("event.data?.type === 'SKIP_WAITING'");
    expect(worker).toContain('/\\.(?:css|js)$/u');
    expect(worker).toContain("'/icons/icon-192.svg'");
    expect(worker).toContain('precacheAppShell');
  });

  it('keeps secondary controls in Settings and removes explanatory clutter', async () => {
    const [pwa, extension] = await Promise.all([
      fs.readFile('apps/pwa/index.html', 'utf8'),
      fs.readFile('apps/extension/sidepanel.html', 'utf8'),
    ]);

    for (const html of [pwa, extension]) {
      expect(html).toContain('id="cancel-request"');
      expect(html).toContain('id="retry-request"');
      expect(html).toContain('id="copy-diagnostics"');
      expect(html).toContain('id="test-connection"');
      expect(html).toContain('id="monthly-usage"');
      expect(html).toContain('id="usage-meter"');
      expect(html).not.toContain('Passwordless access this month');
      expect(html).not.toContain('Shared pool');
      expect(html).toContain('id="save-settings"');
      expect(html).toContain('id="text-size"');
      expect(html).toContain('id="video-thumbnail"');
      expect(html).toContain('class="control-icon"');
      expect(html).toContain('id="settings-button"');
      expect(html).toContain('id="regenerate" class="regenerate-button"');
      expect(html).toContain('id="regenerate-label"');
      expect(html).not.toContain('Uses a generation from your limit.');
      expect(html).toContain('>GitHub repo');
      expect(html).not.toContain('id="help-button"');
      expect(html).not.toContain('id="language"');
      expect(html).not.toContain('id="reading-stats"');
      expect(html).not.toContain('id="meta"');
      expect(html).not.toContain('class="result-actions"');
      expect(html).not.toContain('id="copy-summary"');
      expect(html).not.toContain('id="share-summary"');
      expect(html).not.toContain('id="open-video"');
      expect(html).not.toContain('&#x24d8;');
      expect(html).not.toMatch(/\bdemo\b/iu);
      expect(html).not.toMatch(/YouTube, without the padding|Cached summaries reopen instantly/iu);
      expect(html).not.toMatch(
        /These preferences stay on this device|Must match the server password/iu,
      );
    }
    expect(pwa).toContain('id="app-update-action"');
    expect(pwa).toContain('id="android-update-status"');
    expect(pwa).not.toContain('id="install-pwa"');
    expect(pwa).not.toContain('Install web app');
    expect(pwa).toContain(
      'https://chromewebstore.google.com/detail/no-bs-summary/fnphiadakmbpimdclfohfpbbliejhnmc',
    );
    expect(pwa).toContain('https://github.com/echoNad3/no_bs_summary');
    for (const html of [pwa, extension]) {
      expect(html).not.toMatch(/paste-panel|pasted-captions|Find a transcript|Paste transcript/i);
      expect(html).toContain('id="copy-transcript"');
    }
    expect(pwa.indexOf('>Chrome extension')).toBeLessThan(pwa.indexOf('>GitHub repo'));
    expect(extension).not.toContain('id="lock-video"');
    expect(extension).toContain('class="manual-link-field"');
    expect(extension).toContain(
      'https://chromewebstore.google.com/detail/no-bs-summary/fnphiadakmbpimdclfohfpbbliejhnmc',
    );
    expect(extension.indexOf('>Chrome extension')).toBeLessThan(extension.indexOf('>GitHub repo'));
  });

  it('keeps one canonical logo source and current palette across product surfaces', async () => {
    const [source, icon192, icon512, splash] = await Promise.all([
      fs.readFile('brand/no-bs-summary-logo.svg', 'utf8'),
      fs.readFile('apps/pwa/public/icons/icon-192.svg', 'utf8'),
      fs.readFile('apps/pwa/public/icons/icon-512.svg', 'utf8'),
      fs.readFile('apps/android/app/src/main/res/drawable/splash_logo_vector.xml', 'utf8'),
    ]);
    for (const asset of [source, icon192, icon512]) {
      expect(asset).toContain('#f1eee7');
      expect(asset).toContain('#e86437');
      expect(asset).not.toContain('#ff8a61');
      expect(asset).not.toContain('#f5f7fa');
      expect(asset).toContain('transform="translate(-11 11)"');
    }
    expect(splash).toContain('#F1EEE7');
    expect(splash).toContain('#E86437');
    expect(splash).toContain('M101,137 H173 L285,305');
    expect(splash).toContain('M378,89 A48,48');
  });
});

function inlineText(text: string): string {
  return parseInlineMarkdown(text)
    .map((part) => part.text)
    .join('');
}
