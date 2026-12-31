import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';

const gateway = '/app/fnos-apps-store';
const app = {
  appname: 'reader', display_name: 'Reader', description: '在浏览器中阅读和管理电子书。',
  installed: false, installed_version: '', latest_version: '2.0', has_update: false,
  status: 'not_installed', platform: 'x86, arm', app_type: 'native',
  release_url: '', release_notes: '', download_available: true,
};
const installed = { ...app, installed: true, installed_version: '1.0', status: 'running' };
const apps = [
  app,
  { ...installed, appname: 'notes', display_name: 'Notes', description: '整理笔记，在多台设备之间同步。', has_update: true },
  { ...installed, appname: 'photos', display_name: 'Photos', description: '浏览家庭照片和视频。', installed_version: '2.0', app_type: 'docker' },
  { ...installed, appname: 'local', display_name: 'Local', description: '本机应用。', download_available: false },
];

async function catalog(page: Page, mount = '', upgradeAllowed = true, storeDownload = true) {
  const operations: string[] = [];
  await page.route(url => url.pathname.includes('/api/'), route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice(mount.length);
    if (path.endsWith('/download')) return route.continue();
    if (request.method() !== 'GET' || path.endsWith('/wizard') || path.endsWith('/csrf')) {
      operations.push(`${request.method()} ${path}`);
    }
    switch (path) {
      case '/api/apps':
        return route.fulfill({ json: { apps, last_check: '2026-11-10T10:00:00Z', upgrade_allowed: upgradeAllowed } });
      case '/api/apps/reader/wizard':
        return route.fulfill({ json: {
          appname: 'reader', has_wizard: true, requires_package_confirmation: true,
          content: [{ items: [{ type: 'text', field: 'token', label: 'Token' }] }],
          package_risk: {
            appname: 'reader', version: '2.0', status: 'unsigned', reason: 'signature_missing',
            fingerprint: '1234567890abcdef'.repeat(4),
          },
        } });
      case '/api/settings':
        return route.fulfill({ json: {
          check_interval_hours: 24, mirror: 'direct', docker_mirror: 'direct', install_volume: 0,
        } });
      case '/api/store-update':
        return route.fulfill({ json: {
          current_version: '1.0', available_version: '2.0', has_update: true, download_available: storeDownload,
        } });
      case '/api/recommended':
        return route.fulfill({ json: { apps: [] } });
      default:
        return route.fulfill({ status: 404 });
    }
  });
  await page.goto(`${mount}/`);
  await expect(page.getByRole('heading', { name: 'Reader', exact: true })).toBeVisible();
  return operations;
}

function card(page: Page, name: string) {
  return page.locator('main').getByRole('heading', { name, exact: true })
    .locator('xpath=ancestor::div[contains(@class,"overflow-hidden")][1]');
}

async function download(page: Page, surface: Locator, appname: string, mount = '', label = '手动下载 FPK') {
  const link = surface.getByRole('link', { name: label, exact: true });
  const path = `${mount}/api/apps/${appname}/download`;
  await expect(link).toHaveAttribute('href', path);
  await expect(link).toHaveAttribute('download', '');
  await expect(link.locator('svg')).toBeVisible();
  await link.scrollIntoViewIfNeeded();
  await expect(link).toBeInViewport({ ratio: 1 });
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
  expect(file.suggestedFilename()).toBe(`${appname}.fpk`);
  expect(await readFile(await file.path(), 'utf8')).toBe(`GET ${path}`);
  await expect(page).toHaveURL(`${mount}/`);
  expect(page.context().pages()).toHaveLength(1);
}

async function screenshot(page: Page, name: string) {
  const dir = process.env.UI_TEST_EVIDENCE;
  if (dir) await page.screenshot({
    path: join(dir, `${test.info().project.name}-${name}.png`), animations: 'disabled',
  });
}

for (const english of [false, true]) {
  test(`card and detail download directly at ${english ? 'English gateway' : 'Chinese root'}`, async ({ page }) => {
    const mount = english ? gateway : '';
    const label = english ? 'Download FPK' : '手动下载 FPK';
    if (english) {
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.addInitScript(() => localStorage.setItem('fnos-store-language', 'en'));
    }
    const operations = await catalog(page, mount);
    await screenshot(page, english ? 'cards-en-dark' : 'cards-zh');
    for (const item of apps) {
      const surface = card(page, item.display_name);
      if (!item.download_available) {
        await expect(surface.locator('a[download]')).toHaveCount(0);
        continue;
      }
      await download(page, surface, item.appname, mount, label);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
    }
    await card(page, 'Notes').getByRole('heading').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: english ? 'Update' : '更新', exact: true })).toBeVisible();
    await screenshot(page, english ? 'detail-en-dark' : 'detail-zh');
    await download(page, dialog, 'notes', mount, label);
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await card(page, 'Local').getByRole('heading').click();
    await expect(dialog.getByRole('heading', { name: 'Local' })).toBeVisible();
    await expect(dialog.locator('a[download]')).toHaveCount(0);
    expect(operations).toEqual([]);
  });
}

test('downloading an unsigned FPK cancels the wizard and grants no consent', async ({ page }) => {
  const operations = await catalog(page, gateway);
  const install = card(page, 'Reader').getByRole('button', { name: '安装', exact: true });
  await install.click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  await screenshot(page, 'risk');
  await download(page, dialog, 'reader', gateway);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await install.click();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  expect(operations).toEqual(['GET /api/apps/reader/wizard', 'GET /api/apps/reader/wizard']);
});

test('legacy catalog only offers downloads for installable apps and known releases', async ({ page }) => {
  await catalog(page);
  const legacy = { ...installed, download_available: undefined };
  await page.route('**/api/apps', route => route.fulfill({ json: {
    apps: [
      { ...legacy, installed: false },
      { ...legacy, appname: 'notes', display_name: 'Notes', has_update: true },
      { ...legacy, appname: 'photos', display_name: 'Photos', release_url: 'https://example.com/releases/tag/photos' },
      { ...legacy, appname: 'local', display_name: 'Local', release_url: 'invalid' },
      { ...app, appname: 'blocked', display_name: 'Blocked', download_available: false },
    ],
    last_check: '2026-11-10T10:00:00Z',
  } }));
  await page.reload();
  await expect(card(page, 'Blocked')).toBeVisible();
  await expect(page.locator('main a[download]')).toHaveCount(3);
  for (const name of ['Reader', 'Notes', 'Photos']) {
    await expect(card(page, name).getByRole('link', { name: '手动下载 FPK' })).toBeVisible();
  }
});

test('manual-only notice downloads without resubmitting an update', async ({ page }) => {
  const operations = await catalog(page);
  await page.route('**/api/apps/notes/update', route => {
    operations.push(`${route.request().method()} /api/apps/notes/update`);
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"step":"error","code":"package_confirmation_required"}\n\n',
    });
  });
  await card(page, 'Notes').getByRole('button', { name: '更新', exact: true }).click();
  const notice = page.locator('[data-sonner-toast]');
  await expect(notice).toContainText('升级时请保留数据');
  await notice.getByRole('link', { name: '手动下载 FPK' }).click({ trial: true });
  await screenshot(page, 'manual-only');
  await download(page, notice, 'notes');
  expect(operations).toEqual(['POST /api/apps/notes/update']);
});

for (const available of [true, false]) {
  test(`store download availability ${available} and blocked app update`, async ({ page }) => {
    const operations = await catalog(page, gateway, false, available);
    await expect(card(page, 'Notes').getByRole('button', { name: '需手动更新' })).toBeDisabled();
    await download(page, card(page, 'Notes'), 'notes', gateway);
    const menu = page.getByRole('button', { name: '打开导航' });
    if (await menu.isVisible()) await menu.click();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const settings = page.getByRole('dialog');
    const update = settings.getByRole('button', { name: '更新商店', exact: true });
    await expect(update).toBeEnabled();
    if (available) {
      await update.scrollIntoViewIfNeeded();
      await screenshot(page, 'store-update');
      await download(page, settings, 'fnos-apps-store', gateway);
      await expect(settings).toBeVisible();
    } else {
      await expect(settings.locator('a[download]')).toHaveCount(0);
    }
    expect(operations).toEqual([]);
  });
}
