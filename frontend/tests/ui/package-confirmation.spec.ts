import { expect, test, type Page, type Request } from '@playwright/test';

const confirmation = { step: 'error', code: 'package_confirmation_required' };
const gateway = '/app/fnos-apps-store';
const header = 'x-fnos-package-confirmation';
const risk = {
  appname: 'new', version: '2.0-r1', status: 'unsigned', reason: 'signature_missing',
  fingerprint: '0123abcdef456789'.repeat(4),
};
const form = [{ items: [{ type: 'text', field: 'token', label: 'Token' }] }];
const stream = (...events: object[]) => ({
  contentType: 'text/event-stream',
  body: events.map(event => `event: progress\ndata: ${JSON.stringify(event)}\n\n`).join(''),
});

test.beforeEach(async ({ page }) => {
  await page.route(url => url.pathname.includes('/api/'), route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(gateway, '');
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
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(page.getByText(/应用中心 → 手动安装.*确认签名/)).toBeVisible();
  await expect(page.getByText(/升级时请保留数据/)).toHaveCount(upgrade ? 1 : 0);
  const download = page.locator('[data-sonner-toast]').getByRole('link', { name: '下载FPK', exact: true });
  await expect(download).toHaveAttribute('href', `/api/apps/${appname}/download`);
  await expect(download).toHaveAttribute('download', '');
  // Native downloads bypass page.route. Check actionability without contacting a backend.
  await download.click({ trial: true });
  await expect(page.getByText(/应用操作失败|商店更新失败/)).toHaveCount(0);
}

function collectPosts(page: Page) {
  const posts: Request[] = [];
  page.on('request', request => {
    if (request.method() === 'POST') posts.push(request);
  });
  return posts;
}

async function expectRisk(page: Page, expected = risk) {
  const modal = page.getByRole('alertdialog', { name: '此安装包未签名' });
  await expect(modal).toHaveAccessibleDescription(/数据泄露或丢失.*核对指纹/);
  await expect(modal).toBeFocused();
  await expect(modal.getByRole('button', { name: '取消' })).not.toBeFocused();
  await expect(modal.getByRole('button', { name: /我了解风险/ })).not.toBeFocused();
  await page.keyboard.press('Enter');
  await expect(modal).toBeVisible();
  await expect(modal.getByText(expected.fingerprint)).toBeHidden();
  await modal.locator('summary').click();
  for (const value of Object.values(expected)) {
    await expect(modal.getByText(value, { exact: true })).toBeVisible();
  }
  // Check the final layout after the dialog's entrance animation, including
  // clipping by its scroll container on narrow screens.
  await modal.getByText(expected.fingerprint).scrollIntoViewIfNeeded();
  await expect(modal.getByText(expected.fingerprint)).toBeInViewport({ ratio: 1 });
  return modal;
}

async function updateStore(page: Page) {
  const menu = page.getByRole('button', { name: '打开导航', exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '更新商店', exact: true }).click();
}

for (const required of [true, false]) {
  test(`confirmation flag selects the download or cancellable wizard (required: ${required})`, async ({ page }) => {
    const posts: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST') posts.push(request.url());
    });
    await page.route('**/api/apps/new/wizard', route => route.fulfill({ json: {
      appname: 'new', has_wizard: true, requires_package_confirmation: required,
      content: form,
    } }));
    await page.goto('/');
    await page.getByRole('button', { name: '安装', exact: true }).click();
    if (required) {
      await expectManualInstall(page, 'new', false);
    } else {
      await expect(page.getByLabel('Token')).toBeVisible();
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.locator('[data-sonner-toast] a[download]')).toHaveCount(0);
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
    await updateStore(page);
    await expectManualInstall(page, restartSeen ? 'custom-store' : 'fnos-apps-store', true);
    await page.clock.fastForward(3000);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(polls).toEqual([]);
  });
}

test('wizard risk starts neutral, discards consent on form cancellation and binds a single install', async ({ page }) => {
  const posts = collectPosts(page);
  await page.route('**/api/apps/new/wizard', route => route.fulfill({ json: {
    appname: 'new', has_wizard: true, content: form, requires_package_confirmation: true, package_risk: risk,
  } }));
  await page.route('**/api/apps/new/install?*', route => route.fulfill(stream({ step: 'done' })));
  await page.goto('/');
  const install = page.getByRole('button', { name: '安装', exact: true });
  await install.click();
  const modal = await expectRisk(page);
  await expect(modal.getByRole('link', { name: '下载FPK', exact: true })).toHaveAttribute('href', '/api/apps/new/download');
  await page.keyboard.press('Tab');
  await expect(modal.getByRole('link', { name: '下载FPK' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(modal.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(modal).toHaveCount(0);
  await install.click();
  await expectRisk(page);
  const accept = modal.getByRole('button', { name: '我了解风险，继续安装' });
  await accept.click();
  await page.getByLabel('Token').fill('discard');
  await page.keyboard.press('Escape');
  await install.click();
  await expectRisk(page);
  await accept.click();
  await page.getByLabel('Token').fill('value + &');
  expect(posts).toHaveLength(0);
  await page.getByRole('dialog').getByRole('button', { name: '安装', exact: true }).click();
  await expect(page.getByText('安装成功')).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].headers()[header]).toBe(risk.fingerprint);
  expect(new URL(posts[0].url()).searchParams.get('wizard')).toBe(JSON.stringify([{ key: 'token', value: 'value + &' }]));
});

test('SSE challenge keeps wizard answers and fetches a fresh CSRF token for the confirmed POST only', async ({ page }) => {
  const posts = collectPosts(page);
  let tokenCount = 0;
  await page.route('**/api/csrf', route => {
    expect(route.request().headers()[header]).toBeUndefined();
    return route.fulfill({ json: { csrf_token: `csrf-${++tokenCount}` } });
  });
  await page.route('**/api/apps/new/wizard', route => route.fulfill({ json: {
    appname: 'new', has_wizard: true, content: form,
  } }));
  await page.route('**/api/apps/new/install?*', route => route.fulfill(stream(
    route.request().headers()[header] ? { step: 'done' } : { ...confirmation, package_risk: risk },
  )));
  await page.goto(`${gateway}/`);
  await page.getByRole('button', { name: '安装', exact: true }).click();
  await page.getByLabel('Token').fill('my answer');
  await page.getByRole('dialog').getByRole('button', { name: '安装', exact: true }).click();
  const modal = await expectRisk(page);
  expect(posts).toHaveLength(1);
  await modal.getByRole('button', { name: '我了解风险，继续安装' }).click();
  await expect(page.getByText('安装成功')).toBeVisible();
  expect(posts.map(post => post.headers()[header])).toEqual([undefined, risk.fingerprint]);
  expect(posts.map(post => post.headers()['x-fnos-csrf-token'])).toEqual(['csrf-1', 'csrf-2']);
  expect(posts[1].url()).toBe(posts[0].url());
  expect(new URL(posts[1].url()).searchParams.get('wizard')).toBe(JSON.stringify([{ key: 'token', value: 'my answer' }]));
});

test('a cancelled wizard lookup cannot open a late prompt or send a POST', async ({ page }) => {
  const posts = collectPosts(page);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/apps/new/wizard', async route => {
    await pending;
    await route.fulfill({ json: { appname: 'new', requires_package_confirmation: true, package_risk: risk } });
  });
  await page.goto('/');
  const aborted = page.waitForEvent('requestfailed', req => req.url().endsWith('/wizard'));
  await page.getByRole('button', { name: '安装', exact: true }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  release();
  await aborted;
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(posts).toHaveLength(0);
});

test('mismatched app, invalid fingerprint and non-unsigned status only offer manual installation', async ({ page }) => {
  const posts = collectPosts(page);
  for (const invalid of [{ appname: 'other' }, { fingerprint: ' ' }, { fingerprint: 'abc' }, { status: 'invalid' }]) {
    await page.route('**/api/apps/new/wizard', route => route.fulfill({ json: {
      appname: 'new', requires_package_confirmation: true, package_risk: { ...risk, ...invalid },
    } }), { times: 1 });
    await page.goto('/');
    await page.getByRole('button', { name: '安装', exact: true }).click();
    await expectManualInstall(page, 'new', false);
  }
  expect(posts).toHaveLength(0);
});

test('concurrent updates keep separate prompts and send only the chosen fingerprint', async ({ page }) => {
  const posts = collectPosts(page);
  const first = { ...risk, appname: 'first' };
  const second = { ...risk, appname: 'second', fingerprint: 'e'.repeat(64) };
  await page.route('**/api/apps', route => route.fulfill({ json: {
    apps: [first, second].map(({ appname }) => ({
      appname, display_name: appname, installed: true, has_update: true, installed_version: '1.0',
      latest_version: '2.0', status: 'running', platform: 'x86, arm', release_url: '', release_notes: '',
    })),
    last_check: '2026-11-10T10:00:00Z',
  } }));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/apps/first/update', async route => {
    await pending;
    await route.fulfill(stream({ ...confirmation, appname: first.appname, package_risk: first }));
  });
  await page.route('**/api/apps/second/update', route => route.fulfill(stream(
    route.request().headers()[header] ? { step: 'done' } : { ...confirmation, appname: second.appname, package_risk: second },
  )));
  await page.goto('/');
  const buttons = page.getByRole('button', { name: '更新', exact: true });
  await buttons.first().click();
  await expect(buttons).toHaveCount(1);
  await buttons.click();
  const modal = await expectRisk(page, second);
  const received = page.waitForEvent('requestfinished', request => request.url().endsWith('/first/update'));
  release();
  await received;
  await expect(modal.getByText(second.fingerprint)).toBeVisible();
  await modal.getByRole('button', { name: '我了解风险，继续更新' }).click();
  await expectRisk(page, first);
  await page.keyboard.press('Escape');
  await expect(page.getByText('更新成功')).toBeVisible();
  expect(posts.map(post => post.headers()[header])).toEqual([undefined, undefined, second.fingerprint]);
  expect(posts[2].url()).toBe(posts[1].url());
});

test('a preflight approval is spent even if the server reports a changed package', async ({ page }) => {
  const posts = collectPosts(page);
  await page.route('**/api/apps/new/wizard', route => route.fulfill({ json: {
    appname: 'new', has_wizard: false, requires_package_confirmation: true, package_risk: risk,
  } }));
  await page.route('**/api/apps/new/install', route => route.fulfill(stream({
    ...confirmation, package_risk: { ...risk, fingerprint: 'f'.repeat(64) },
  })));
  await page.goto('/');
  await page.getByRole('button', { name: '安装', exact: true }).click();
  const modal = await expectRisk(page);
  expect(posts).toHaveLength(0);
  await modal.getByRole('button', { name: '我了解风险，继续安装' }).click();
  await expectManualInstall(page, 'new', false);
  expect(posts.map(post => post.headers()[header])).toEqual([risk.fingerprint]);
});

for (const target of ['existing', 'fnos-apps-store']) {
  test(`${target} updates require separate consent and never loop on a second challenge`, async ({ page }) => {
    const posts = collectPosts(page);
    const store = target === 'fnos-apps-store';
    const path = store ? '/api/store-update' : '/api/apps/existing/update';
    const packageRisk = { ...risk, appname: target };
    await page.route(`**${path}`, route => {
      if (route.request().method() !== 'POST') return route.fallback();
      const challenge = { ...confirmation, appname: target, package_risk: packageRisk };
      return route.fulfill(store ? stream({ step: 'self_update' }, challenge) : stream(challenge));
    });
    await page.goto('/');
    const update = () => store ? updateStore(page) : page.getByRole('button', { name: '更新', exact: true }).click();
    await update();
    const modal = await expectRisk(page, packageRisk);
    await expect(modal.getByText(/升级时请保留数据/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    expect(posts.map(post => post.headers()[header])).toEqual([undefined]);
    await update();
    await expectRisk(page, packageRisk);
    await modal.getByRole('button', { name: '我了解风险，继续更新' }).click();
    await expectManualInstall(page, target, true);
    expect(posts.map(post => post.headers()[header])).toEqual([undefined, undefined, risk.fingerprint]);
    expect(posts.map(post => new URL(post.url()).pathname)).toEqual([path, path, path]);
  });
}
