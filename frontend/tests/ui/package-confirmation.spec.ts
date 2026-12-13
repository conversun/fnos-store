import { expect, test, type Page } from '@playwright/test';

const confirmation = { step: 'error', code: 'package_confirmation_required' };
const stream = (...events: object[]) => ({
  contentType: 'text/event-stream',
  body: events.map(event => `event: progress\ndata: ${JSON.stringify(event)}\n\n`).join(''),
});

test.beforeEach(async ({ page }) => {
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    switch (path) {
      case '/api/apps':
        return route.fulfill({ json: {
          apps: [false, true].map(installed => ({
            appname: installed ? 'existing' : 'new', display_name: installed ? 'Existing' : 'New',
            installed, has_update: installed, installed_version: installed ? '1.0' : '',
            latest_version: '2.0', status: installed ? 'running' : 'not_installed',
            platform: 'x86, arm', release_url: '', release_notes: '',
          })),
          last_check: '2026-11-10T10:00:00Z',
        } });
      case '/api/apps/new/wizard':
        return route.fulfill({ json: { appname: 'new', has_wizard: false } });
      case '/api/apps/new/install':
      case '/api/apps/existing/update':
        return route.fulfill(stream(confirmation));
      case '/api/settings':
        return route.fulfill({ json: {
          check_interval_hours: 24, mirror: 'direct', docker_mirror: 'direct', install_volume: 0,
        } });
      case '/api/store-update':
        if (request.method() === 'POST') return route.fulfill(stream(confirmation));
        return route.fulfill({ json: { current_version: '1.0', available_version: '2.0', has_update: true } });
      case '/api/recommended':
        return route.fulfill({ json: { apps: [] } });
      default:
        return route.fulfill({ status: 404 });
    }
  });
});

async function expectManualInstall(page: Page, appname: string, upgrade: boolean) {
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText(/应用中心 → 手动安装.*确认签名/)).toBeVisible();
  await expect(page.getByText(/升级时请保留数据/)).toHaveCount(upgrade ? 1 : 0);
  const download = page.getByRole('link', { name: '下载 FPK', exact: true });
  await expect(download).toHaveAttribute('href', `/api/apps/${appname}/download`);
  await expect(download).toHaveAttribute('download', '');
  // Native downloads bypass page.route. Check actionability without contacting a backend.
  await download.click({ trial: true });
  await expect(page.getByText(/应用操作失败|商店更新失败/)).toHaveCount(0);
}

for (const required of [true, false]) {
  test(`confirmation flag selects the download or cancellable wizard (required: ${required})`, async ({ page }) => {
    const posts: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST') posts.push(request.url());
    });
    await page.route('**/api/apps/new/wizard', route => route.fulfill({ json: {
      appname: 'new', has_wizard: true, requires_package_confirmation: required,
      content: [{ items: [{ type: 'text', field: 'token', label: 'Token' }] }],
    } }));
    await page.goto('/');
    await page.getByRole('button', { name: '安装', exact: true }).click();
    if (required) {
      await expectManualInstall(page, 'new', false);
    } else {
      await expect(page.getByLabel('Token')).toBeVisible();
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByRole('link', { name: '下载 FPK' })).toHaveCount(0);
    }
    expect(posts).toEqual([]);
  });
}

for (const [action, appname] of [['安装', 'new'], ['更新', 'existing']] as const) {
  test(`${action} handles confirmation from the operation stream and releases the card`, async ({ page }) => {
    await page.goto('/');
    const button = page.getByRole('button', { name: action, exact: true });
    await button.click();
    await expectManualInstall(page, appname, action === '更新');
    await expect(button).toBeEnabled();
  });
}

for (const restartSeen of [false, true]) {
  test(`store confirmation clears the overlay and restart polling (restart seen: ${restartSeen})`, async ({ page }) => {
    await page.clock.install();
    const polls: string[] = [];
    page.on('request', request => {
      if (request.url().endsWith('/api/status')) polls.push(request.url());
    });
    if (restartSeen) {
      await page.route('**/api/store-update', route => route.request().method() === 'POST'
        ? route.fulfill(stream({ step: 'self_update' }, { ...confirmation, appname: 'custom-store' }))
        : route.fallback());
    }
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'New', exact: true })).toBeVisible();
    const menu = page.getByRole('button', { name: '打开导航', exact: true });
    if (await menu.isVisible()) await menu.click();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '更新商店', exact: true }).click();
    await expectManualInstall(page, restartSeen ? 'custom-store' : 'fnos-apps-store', true);
    await page.clock.fastForward(3000);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(polls).toEqual([]);
  });
}
