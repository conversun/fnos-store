import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';

const gateway = '/app/fnos-apps-store';
const github = [{ key: 'gh-proxy', label: 'GH-Proxy' }, { key: 'ghfast', label: 'GHFast' }];
const docker = [{ key: 'daocloud', label: 'DaoCloud' }, { key: '1panel', label: '1Panel' }];
const extra = [{ key: 'direct', label: 'Direct' }, { key: 'custom', label: 'Custom' }];
const preferences = {
  mirror: 'gh-proxy', docker_mirror: 'daocloud', check_interval_hours: 12, install_volume: 2,
  custom_github_mirror: 'https://example.org/custom/', custom_docker_mirror: 'registry.example.org/',
};
const base = {
  appname: 'reader', display_name: 'Reader', category: 'content', app_type: 'native', latest_version: '2.1.0',
  installed: false, installed_version: '', has_update: false, status: 'not_installed', platform: 'x86, arm',
  description: '在浏览器中阅读电子书，管理个人书架和阅读进度。', download_available: true, download_count: 14328,
};
const external = { third_party: true, source_url: 'https://example.org/releases' };
const installed = { installed: true, installed_version: '1.0', status: 'running' };
const apps = [
  base,
  { ...base, ...installed, appname: 'notes', display_name: 'Notes', description: '整理笔记，在多台设备之间同步。', has_update: true, download_count: 831 },
  { ...base, ...external, appname: 'library', display_name: 'Library Tools', description: '多个应用的合集，可在作者发布页选择安装包。', link_only: true, download_available: false, app_type: '', latest_version: '', download_count: 0 },
  { ...base, ...external, appname: 'photos', display_name: 'Photos', app_type: 'docker', category: 'media', description: '将家人的照片和视频归档到 NAS。', download_count: 1024 },
  { ...base, ...installed, appname: 'calendar', display_name: 'Calendar', app_type: 'docker', category: 'automation', description: '安排日程和提醒，与家庭成员共享日历。', download_count: 392 },
  { ...base, appname: 'media', display_name: 'Media Station', category: 'media', description: '整理影片、音乐和电视节目，随时在家中播放。', download_count: 13718 },
];

async function fixture(page: Page, fail = false, mount = '', catalog = apps) {
  const counts = { checks: 0, changes: [] as object[], switched: [] as object[] };
  let settings = { ...preferences, access_protection: true, mirror_options: [...github, ...extra], docker_mirror_options: [...docker, ...extra] };
  await page.route(url => url.pathname.startsWith(`${mount}/api/`), route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(mount.length);
    if (path === '/api/csrf') return route.fulfill({ json: { csrf_token: 'mock-token' } });
    if (mount && req.method() !== 'GET') expect(req.headers()['x-fnos-csrf-token']).toBe('mock-token');
    switch (path) {
      case '/api/apps': return route.fulfill({ json: { apps: catalog, last_check: '2026-11-10T10:00:00Z' } });
      case '/api/store-update': return route.fulfill({ json: { current_version: '1.9.18', has_update: false } });
      case '/api/settings':
        if (req.method() === 'PUT') {
          counts.changes.push(req.postDataJSON());
          settings = { ...settings, ...req.postDataJSON() };
        }
        return route.fulfill({ json: settings });
      case '/api/mirrors/check':
        counts.checks++;
        if (fail) return route.fulfill({ status: 503 });
        return route.fulfill({ json: {
          github_mirrors: github.map((item, i) => ({ ...item, status: 'ok', latency_ms: i ? 210 : 98 })),
          docker_mirrors: docker.map((item, i) => ({ ...item, status: i ? 'error' : 'ok', latency_ms: i ? 0 : 1700 })),
        } });
      case '/api/downloads/switch':
        expect(req.method()).toBe('POST');
        counts.switched.push(req.postDataJSON());
        return route.fulfill({ json: { switched: req.postDataJSON().kind === 'github' ? ['notes'] : [] } });
      default: return route.fulfill({ status: 404 });
    }
  });
  await page.goto(`${mount}/`);
  await expect(page.getByRole('heading', { name: 'Reader', exact: true })).toBeVisible();
  return counts;
}

async function screenshot(page: Page, name: string) {
  const dir = process.env.UI_TEST_EVIDENCE;
  if (dir) await page.screenshot({ path: join(dir, `${test.info().project.name}-${name}.png`), animations: 'disabled', scale: 'css' });
}

for (const locale of ['zh-CN', 'en']) {
  test(`sidebar title, tabs and long versions fit at intermediate widths in ${locale}`, async ({ page }) => {
    await page.addInitScript(language => localStorage.setItem('fnos-store-language', language), locale);
    const versions = { installed_version: '2026.10.09-rc.2-r123', latest_version: '2026.11.10-rc.3-r156' };
    await fixture(page, false, '', apps.map(app => app.appname === 'notes' ? { ...app, ...versions } : app));
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.getByRole('button', { name: /GitHub.*(正常|Good)/ })).toBeVisible();
    for (const width of [768, 1024, 1279, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const brand = page.locator('aside').getByText('fnOS Apps', { exact: true });
      await expect(brand).toBeVisible();
      await expect(page.locator('header [role=tab]')).toHaveCount(4);
      const layout = await page.evaluate(`(() => {
        const brand = document.querySelector('aside img + span');
        const range = document.createRange();
        range.selectNodeContents(brand);
        const bounds = el => el.getBoundingClientRect();
        const list = document.querySelector('header [role=tablist]');
        const arrow = document.querySelector('main .lucide-arrow-right');
        const target = document.querySelector('main [title="${versions.latest_version}"]');
        return {
          lines: range.getClientRects().length,
          titleFits: bounds(brand).right <= bounds(brand.nextElementSibling).left,
          pageFits: document.documentElement.scrollWidth <= innerWidth,
          tabsFit: bounds(list).right <= innerWidth && [...list.children].every(tab =>
            bounds(tab).right <= bounds(list).right && tab.scrollWidth <= tab.clientWidth),
          arrowAligned: bounds(arrow).top >= bounds(target).top && bounds(arrow).bottom <= bounds(target).bottom,
        };
      })()`);
      expect(layout, `${locale} ${width}px`).toEqual({
        lines: 1, titleFits: true, pageFits: true, tabsFit: true, arrowAligned: true,
      });
      if (width === 768 || width === 1280) await screenshot(page, `review-${locale}-${width}`);
    }
    // A crowded catalog adds up to eight more digits to the same tab row.
    await page.setViewportSize({ width: 768, height: 800 });
    const crowded = Array.from({ length: 124 }, (_, index) => ({
      ...base, ...installed, ...external, has_update: true, appname: `book-${index}`, display_name: `Book ${index}`,
    }));
    await page.route('**/api/apps', route => route.fulfill({ json: {
      apps: crowded, last_check: '2026-11-10T10:00:00Z',
    } }));
    await page.reload();
    await expect(page.locator('header [role=tab] span')).toHaveText(['124', '124', '124', '124']);
    await expect(page.locator('header [role=tab]').last()).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
  });
}

test('English download and pull progress translates direct and custom sources, preserving brands', async ({ page }) => {
  await page.addInitScript({ content: `
    localStorage.setItem('fnos-store-language', 'en');
    const originalFetch = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/notes/update') ? Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        window.transfer = (step, mirror) => controller.enqueue(new TextEncoder().encode('data: ' +
          JSON.stringify({step, mirror, progress: 37}) + '\\n\\n'));
        window.transfer('downloading', '直连 GitHub');
      }
    }))) : originalFetch(input, init);
  ` });
  await fixture(page);
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  const status = page.locator('main [role=status]');
  await expect(status.getByText('Direct GitHub', { exact: true })).toBeVisible();
  await expect(status.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '37');
  await page.evaluate(`window.transfer('pulling', '直连 Docker Hub')`);
  await expect(status.getByText('Direct Docker Hub', { exact: true })).toBeVisible();
  await page.evaluate(`window.transfer('pulling', '自定义')`);
  await expect(status.getByText('Custom', { exact: true })).toBeVisible();
  await page.evaluate(`window.transfer('pulling', 'DaoCloud')`);
  await expect(status.getByText('DaoCloud', { exact: true })).toBeVisible();
});

test('English store update overlay translates the current source and exposes progress', async ({ page }) => {
  await page.addInitScript({ content: `
    localStorage.setItem('fnos-store-language', 'en');
    const originalFetch = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/store-update') && init?.method === 'POST'
      ? Promise.resolve(new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('data: {"step":"downloading","mirror":"直连 GitHub","progress":45}\\n\\n')); }
        }))) : originalFetch(input, init);
  ` });
  await fixture(page);
  await page.route('**/api/store-update', route => route.fulfill({ json: {
    current_version: '1.0', available_version: '2.0', has_update: true,
  } }));
  await page.getByRole('button', { name: /GitHub.*GH-Proxy/ }).click();
  await page.getByRole('button', { name: 'More settings' }).click();
  await page.getByRole('button', { name: 'Update store', exact: true }).click();
  const overlay = page.getByRole('dialog');
  await expect(overlay.getByText('Direct GitHub', { exact: true })).toBeVisible();
  await expect(overlay.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '45');
});

test('direct connections explicitly opt out of the mirror speed test', async ({ page }) => {
  const counts = await fixture(page);
  await page.getByRole('button', { name: /GitHub.*正常/ }).click();
  const direct = page.getByRole('dialog').getByRole('button', { name: /直连.*不参与测速/ });
  await direct.click();
  const github = page.getByRole('button', { name: /GitHub.*直连.*不参与测速/ });
  await github.click();
  await page.getByRole('button', { name: '测速', exact: true }).click();
  await expect.poll(() => counts.checks).toBe(2);
  await expect(direct).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('tab', { name: 'Docker' }).click();
  await direct.click();
  await expect(page.getByRole('button', { name: /Docker.*直连.*不参与测速/ })).toBeVisible();
  await expect(github).toBeVisible();
});

test('open tabs drop expired results without background polling', async ({ page }) => {
  await page.clock.install();
  const counts = await fixture(page);
  await expect(page.getByRole('button', { name: /GitHub.*正常/ })).toBeVisible();
  await page.clock.fastForward(30 * 60 * 1000 + 100);
  const expired = page.getByRole('button', { name: /GitHub.*已过期/ });
  await expect(expired).toBeVisible();
  await expect(page.getByRole('button', { name: /Docker.*已过期/ })).toBeVisible();
  expect(counts.checks).toBe(1);
  await expired.click();
  await expect(page.getByRole('dialog').getByText(/98 ms/)).toBeVisible();
  expect(counts.checks).toBe(2);
});

test('reselecting a mirror reopens the expired switch action without saving twice', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript({ content: `
    const originalFetch = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/notes/update') ? Promise.resolve(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"step":"downloading","mirror":"GH-Proxy","progress":30}\\n\\n')); }
    }))) : originalFetch(input, init);
  ` });
  const counts = await fixture(page);
  const gh = page.getByRole('button', { name: /GitHub.*正常/ });
  await expect(gh).toBeVisible();
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect(page.locator('main [role=status]')).toContainText('GH-Proxy');
  await gh.click();
  // Already on the selected mirror: there is nothing to move.
  await expect(page.getByRole('dialog').getByText('切换进行中的下载…')).toHaveCount(0);
  await page.getByRole('button', { name: /GHFast.*210 ms/ }).click();
  const action = page.getByRole('button', { name: '立即切换' });
  await expect(action).toBeVisible();
  await page.mouse.move(0, 0);
  await page.clock.fastForward(16_000);
  await expect(action).toHaveCount(0);
  await gh.click();
  await page.getByRole('button', { name: /GHFast.*切换进行中的下载/ }).click();
  await expect(action).toBeVisible();
  expect(counts.changes).toHaveLength(1);
  expect(counts.switched).toEqual([]);
  await action.click();
  await expect.poll(() => counts.switched).toEqual([{ kind: 'github' }]);
});

// Chromium can return color-mix() backgrounds in oklab. Let the browser
// composite the actual CSS layers into sRGB before computing WCAG contrast.
async function contrast(page: Page, selectors: Record<string, string>) {
  // Colours sampled halfway through a theme or hover transition mean nothing.
  await page.waitForFunction('document.getAnimations().every(a => !(a instanceof CSSTransition))');
  const rows = await page.evaluate<Record<string, number>>(`(() => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    function paint(color) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const rgb = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3).map(value => {
        const c = value / 255;
        return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
      });
      return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
    }
    return Object.fromEntries(Object.entries(${JSON.stringify(selectors)}).map(([key, selector]) => {
      const el = document.querySelector(selector);
      if (!el || !el.getClientRects().length) throw Error('Missing contrast target ' + selector);
      const layers = [];
      for (let node = el; node; node = node.parentElement) layers.unshift(getComputedStyle(node).backgroundColor);
      const style = getComputedStyle(el, key.endsWith('Placeholder') ? '::placeholder' : null);
      const focus = key.endsWith('Focus');
      if (focus) {
        if (!el.matches(':focus-visible') || style.outlineStyle === 'none' || parseFloat(style.outlineWidth) < 2)
          throw Error('Missing keyboard focus indicator on ' + selector);
        // The outline is drawn outside the control, on its parent's surface.
        if (parseFloat(style.outlineOffset) >= 0) layers.pop();
      }
      const bg = layers.reduce((_, color) => paint(color), paint('white'));
      const fg = paint(key === 'blackMarkIcon' ? 'black' : focus ? style.outlineColor : style.color);
      return [key, (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05)];
    }));
  })()`);
  for (const [key, value] of Object.entries(rows)) {
    expect(value, key).toBeGreaterThanOrEqual(/(Focus|Icon)$/.test(key) ? 3 : 4.5);
  }
  return rows;
}

for (const theme of ['light', 'dark'] as const) {
  test(`uninstall and report dialogs keep actions separate from initial focus in ${theme}`, async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
    await page.emulateMedia({ colorScheme: theme });
    const icon = 'data:image/svg+xml,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/></svg>',
    );
    await fixture(page, false, '', apps.map(app => ({ ...app, icon_url: icon })));
    const img = page.locator('.store-card img').first();
    await expect(img).toBeVisible();
    // A black mark on a transparent image needs a light backing in either theme.
    const samples = await contrast(page, { blackMarkIcon: '.store-card img' });
    await page.getByRole('button', { name: '卸载 Notes' }).click();
    const alert = page.getByRole('alertdialog');
    await expect(alert).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveCSS('border-top-width', '0px');
    await page.mouse.move(0, 0);
    Object.assign(samples, await contrast(page, {
      uninstallDescription: '[role=alertdialog] p', uninstall: '[role=alertdialog] button.bg-destructive',
    }));
    await screenshot(page, `${theme}-uninstall`);
    await page.keyboard.press('Escape');
    await expect(alert).toHaveCount(0);
    await page.route('**/api/apps/reader/wizard', route => route.fulfill({
      json: { appname: 'reader', has_wizard: false },
    }));
    await page.route('**/api/apps/reader/install', route => route.fulfill({
      contentType: 'text/event-stream', body: 'data: {"step":"error","message":"下载失败"}\n\n',
    }));
    await page.route('**/api/apps/reader/diagnostic?*', route => route.fulfill({
      json: { report: { display_name: 'Reader', version: '2.1.0', arch: 'arm64', failed_step: 'downloading',
        error_message: '下载失败', log_tail: 'GET https://example.org/reader.fpk\n503 Service Unavailable' } },
    }));
    await page.getByRole('button', { name: '安装', exact: true }).first().click();
    await page.getByRole('button', { name: '上报', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('pre')).toContainText('503 Service Unavailable');
    await expect(dialog).toBeFocused();
    await expect(dialog).toHaveCSS('border-top-width', '0px');
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    Object.assign(samples, await contrast(page, {
      reportError: '[role=dialog] .text-destructive', reportLog: '[role=dialog] pre',
      reportHelp: '[role=dialog] p', reportSubmit: '[role=dialog] .store-action',
    }));
    await screenshot(page, `${theme}-report`);
    if (process.env.UI_TEST_EVIDENCE) {
      await writeFile(join(process.env.UI_TEST_EVIDENCE, `${test.info().project.name}-${theme}-actions.json`),
        JSON.stringify(samples, null, 2));
    }
  });

  test(`wizard shows the transfer before reading installation settings in ${theme}`, async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript({ content: `
      const originalFetch = window.fetch;
      window.fetch = (input, init) => String(input).endsWith('/reader/wizard') ? Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          const emit = data => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(data) + '\\n\\n'));
          emit({step: 'downloading', progress: 42, downloaded: 44040192, total: 104857600, speed: 3670016, mirror: 'GHFast'});
          window.prepare = () => emit({step: 'preparing'});
          window.finish = () => {
            emit({step: 'wizard', wizard: {appname: 'reader', has_wizard: true, content: [
              {items: [{type: 'text', field: 'token', label: 'Token'}]}
            ]}});
            controller.close();
          };
        }
      }), {headers: {'Content-Type': 'text/event-stream'}})) : originalFetch(input, init);
    ` });
    await fixture(page);
    await page.getByRole('button', { name: '安装', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeFocused();
    const bar = dialog.getByRole('progressbar');
    await expect(bar).toHaveAttribute('aria-valuenow', '42');
    for (const text of ['42%', '42.0/100.0 MB', '3.5 MB/s', 'GHFast']) {
      await expect(dialog.getByText(text, { exact: true })).toBeVisible();
    }
    await screenshot(page, `${theme}-preparing-download`);
    await page.evaluate('window.prepare()');
    await expect(dialog.getByText('正在读取安装配置…')).toBeVisible();
    await expect(bar).not.toHaveAttribute('aria-valuenow');
    await page.evaluate('window.finish()');
    await expect(dialog.getByLabel('Token')).toBeVisible();
    await expect(dialog).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  test(`catalog, mirrors, detail and install dialogs in ${theme}`, async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
    await page.emulateMedia({ colorScheme: theme });
    const counts = await fixture(page);
    const gh = page.getByRole('button', { name: /GitHub.*GH-Proxy.*正常/ });
    await expect(gh).toBeVisible();
    await expect(page.getByRole('button', { name: /Docker.*DaoCloud.*较慢/ })).toBeVisible();
    const capture = async (name: string) => screenshot(page, `${theme}-${name}`);
    await capture('all');
    const samples = await contrast(page, {
      heading: 'header h1', title: '.store-card h3 button', description: '.store-card p',
      version: '.store-card h3 + div span', primary: '.store-action', activeTab: 'header [aria-selected=true]',
      secondaryTab: 'header [aria-selected=false]', searchPlaceholder: 'header input', sort: 'header [role=combobox]',
      sortIcon: 'header [role=combobox] svg:first-child', chevronIcon: 'header [role=combobox] svg:last-child',
      searchIcon: 'header .lucide-search', mirrorIcon: 'header button[aria-label^="GitHub"] svg:last-of-type',
      running: '.store-card span.text-success', docker: '.store-card div.text-primary', source: '.store-card .text-source',
      ...isMobile ? {} : { category: 'aside nav [aria-pressed=true]' },
    });
    for (const selector of ['header input', 'header [role=combobox]', '.store-card']) {
      await expect(page.locator(selector).first()).toHaveCSS('border-top-width', '0px');
    }
    await page.keyboard.press('/');
    Object.assign(samples, await contrast(page, { searchFocus: 'header input' }));
    await page.keyboard.press('Tab');
    Object.assign(samples, await contrast(page, { sortFocus: 'header [role=combobox]' }));
    await gh.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(/98 ms/)).toBeVisible();
    await expect(dialog).toBeFocused();
    Object.assign(samples, await contrast(page, {
      selectedMirror: '[role=dialog] [aria-pressed=true] span',
      mirrorStatus: '[role=dialog] [aria-pressed=true] span:nth-child(2)',
    }));
    await capture('mirrors');
    await dialog.getByRole('tab', { name: 'Docker' }).click();
    await expect(dialog.getByText('不可用')).toBeVisible();
    await dialog.getByRole('button', { name: '更多设置' }).click();
    await expect(page.locator('#check-interval')).toBeVisible();
    await expect(dialog).toBeFocused();
    Object.assign(samples, await contrast(page, {
      language: '#store-language', settingsHelp: '#store-language-help',
      tokenPlaceholder: '#access-token', interval: '#check-interval',
    }));
    await capture('settings');
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: '发现' }).click();
    await capture('discover');
    await page.getByRole('tab', { name: '全部', exact: true }).click();
    await page.getByRole('heading', { name: 'Reader', exact: true }).click();
    await expect(dialog.getByRole('link', { name: '下载FPK' })).toBeVisible();
    await capture('detail');
    Object.assign(samples, await contrast(page, { download: '[role=dialog] a[download]' }));
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/apps/reader/wizard', async route => {
      await pending;
      await route.fulfill({ json: {
        appname: 'reader', has_wizard: true, requires_package_confirmation: true,
        package_risk: { status: 'unsigned', appname: 'reader', version: '2.1.0-r1', reason: 'signature_missing', fingerprint: '0a1b2c3d'.repeat(8) },
        content: [{ items: [{ type: 'text', field: 'token', label: 'Token' }] }],
      } });
    });
    await dialog.getByRole('button', { name: '安装', exact: true }).click();
    await expect(dialog.getByText('正在读取安装配置…')).toBeVisible();
    await expect(dialog).toBeFocused();
    await expect(dialog.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
    await expect(dialog.getByRole('button', { name: '取消' })).not.toBeFocused();
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).not.toBeFocused();
    await capture('loading');
    // The detail action can leave the desktop cursor over the consent button.
    // Sample its resting colors consistently on desktop and touch devices.
    await page.mouse.move(0, 0);
    release();
    const alert = page.getByRole('alertdialog');
    await expect(alert).toBeFocused();
    await expect(alert.getByText('Reader', { exact: true })).toBeVisible();
    await expect(alert.getByText('2.1.0-r1')).toBeVisible();
    await expect(alert.locator('button.bg-warning:hover')).toHaveCount(0);
    await capture('unsigned');
    Object.assign(samples, await contrast(page, {
      risk: '[role=alertdialog] p', help: '[role=alertdialog] p + p', disclosure: 'summary',
      cancel: '[role=alertdialog] button.bg-secondary', consent: '[role=alertdialog] button.bg-warning',
      shieldIcon: '[role=alertdialog] .lucide-shield-alert',
    }));
    await page.keyboard.press('Tab');
    await expect(alert.locator('summary')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(alert.getByText('signature_missing')).toBeVisible();
    await capture('unsigned-expanded');
    await alert.getByRole('button', { name: '我了解风险，继续安装' }).click();
    await expect(dialog.getByLabel('Token')).toBeVisible();
    await expect(dialog).toBeFocused();
    await expect(dialog.getByRole('button', { name: '取消' })).not.toBeFocused();
    await expect(dialog.getByRole('button', { name: '安装', exact: true })).not.toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await capture('install');
    await page.keyboard.press('Tab');
    await expect(dialog.getByLabel('Token')).toBeFocused();
    Object.assign(samples, await contrast(page, {
      wizardLabel: '[role=dialog] label', wizardText: '[role=dialog] input', wizardFocus: '[role=dialog] input',
    }));
    if (process.env.UI_TEST_EVIDENCE) {
      const file = join(process.env.UI_TEST_EVIDENCE, `${test.info().project.name}-${theme}-contrast.json`);
      await writeFile(file, JSON.stringify(samples, null, 2));
    }
    await page.keyboard.press('Escape');
    expect(counts.checks).toBe(1);
  });
}

test('an active transfer defers the initial idle probe until the transfer finishes', async ({ page }) => {
  await page.addInitScript({ content: `
    const originalFetch = window.fetch;
    const idleTasks = new Map();
    let id = 0;
    window.requestIdleCallback = task => { idleTasks.set(++id, task); return id; };
    window.cancelIdleCallback = key => idleTasks.delete(key);
    window.flushIdle = () => { for (const task of idleTasks.values()) task(); idleTasks.clear(); };
    window.fetch = (input, init) => String(input).endsWith('/notes/update') ? Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        const emit = step => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({step}) + '\\n\\n'));
        emit('downloading');
        window.doneDownloading = () => emit('installing');
      }
    }))) : originalFetch(input, init);
  ` });
  const counts = await fixture(page);
  await expect(page.getByRole('button', { name: /GitHub.*未检测/ })).toBeVisible();
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect(page.locator('main [role=status]')).toContainText('下载');
  await page.evaluate('window.flushIdle()');
  await page.evaluate('window.doneDownloading()');
  await expect(page.locator('main [role=status]')).toContainText('安装');
  expect(counts.checks).toBe(0);
  await page.evaluate('window.flushIdle()');
  await expect(page.getByRole('button', { name: /GitHub.*正常/ })).toBeVisible();
  expect(counts.checks).toBe(1);
});

test('quick switch preserves settings and cached results with no active transfer', async ({ page }) => {
  const counts = await fixture(page, false, gateway);
  await page.getByRole('button', { name: /GitHub.*正常/ }).click();
  await page.getByRole('button', { name: /GHFast.*210 ms/ }).click();
  await expect(page.getByRole('button', { name: /GitHub.*GHFast.*正常/ })).toBeVisible();
  expect(counts.changes).toEqual([{ ...preferences, mirror: 'ghfast' }]);
  await expect(page.getByText('进行中的下载继续使用原线路')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: /GitHub.*GHFast.*正常/ })).toBeVisible();
  expect(counts.checks).toBe(1);
  expect(counts.switched).toEqual([]);
});

test('speed test failure stays quiet until the panel opens and only explicit retry repeats it', async ({ page }) => {
  const counts = await fixture(page, true);
  const gh = page.getByRole('button', { name: /GitHub.*测速失败/ });
  await expect(gh).toBeVisible();
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
  await gh.click();
  await expect(page.getByText('检测失败，请重试')).toBeVisible();
  expect(counts.checks).toBe(1);
  await page.getByRole('button', { name: '测速', exact: true }).click();
  await expect.poll(() => counts.checks).toBe(2);
});

for (const [step, kind] of [['downloading', 'github'], ['pulling', 'docker'], ['pulling', 'github'], ['installing', 'github']] as const) {
  test(`switching ${kind} during ${step} only offers to move a matching transfer`, async ({ page }) => {
    // Playwright route.fulfill buffers the body. Keep the operation stream open
    // in the page so the test can interact with the toolbar between events.
    await page.addInitScript({ content: `
      const originalFetch = window.fetch;
      window.fetch = (input, init) => String(input).endsWith('/notes/update') ? Promise.resolve(new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('data: {"step":"${step}","mirror":"Current route","progress":30}\\n\\n')); }
      }))) : originalFetch(input, init);
    ` });
    const counts = await fixture(page, false, gateway);
    await expect(page.getByRole('button', { name: /GitHub.*正常/ })).toBeVisible();
    await page.getByRole('button', { name: '更新', exact: true }).click();
    await expect(page.getByText('Current route')).toBeVisible();
    const githubActive = kind === 'github';
    await page.getByRole('button', { name: githubActive ? /GitHub/ : /Docker/ }).click();
    await page.getByRole('button', { name: githubActive ? /GHFast/ : /1Panel/ }).click();
    await expect(page.getByText(/已切换 .* 线路/)).toBeVisible();
    expect(counts.changes).toEqual([{ ...preferences, ...(githubActive ? { mirror: 'ghfast' } : { docker_mirror: '1panel' }) }]);
    expect(counts.switched).toEqual([]);
    const switchNow = page.getByRole('button', { name: '立即切换' });
    if (step === 'installing' || (step === 'pulling' && githubActive)) {
      await expect(switchNow).toHaveCount(0);
    } else {
      await expect(page.getByText('进行中的下载继续使用原线路')).toBeVisible();
      await screenshot(page, `${step}-switch`);
      await switchNow.click();
      await expect(page.getByText(githubActive ? '已切换 1 个下载任务' : '没有可切换的下载任务')).toBeVisible();
      expect(counts.switched).toEqual([{ kind }]);
    }
  });
}
