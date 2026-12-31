import { expect, test, type Page } from '@playwright/test';

const app = {
  appname: 'demo', display_name: 'Demo', description: 'demo', installed: false, has_update: false,
  latest_version: '1.0', download_url: 'x', download_available: true, app_type: 'native', category: 'system', platform: 'x86',
};
const form = [{ stepTitle: '设置', items: [
  { type: 'password', field: 'secret', label: '密码', rules: [{ pattern: '^[a-z]{4,}$', message: '只能用小写字母' }] },
] }];
const sse = (...events: object[]) => events.map(e => `event: progress\ndata: ${JSON.stringify(e)}\n\n`).join('');

async function open(page: Page) {
  const posts: string[] = [];
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST' && path.endsWith('/install')) {
      posts.push(route.request().url());
      return route.fulfill({ contentType: 'text/event-stream', body: sse({ step: 'done' }) });
    }
    if (path === '/api/apps') return route.fulfill({ json: { apps: [app], last_check: '' } });
    if (path === '/api/recommended') return route.fulfill({ json: { apps: [] } });
    if (path === '/api/csrf') return route.fulfill({ json: { token: 't' } });
    if (path === '/api/settings') return route.fulfill({ json: { check_interval_hours: 6, mirror: 'direct', docker_mirror: 'direct', install_volume: 1, mirror_options: [], docker_mirror_options: [] } });
    if (path === '/api/mirrors/check') return route.fulfill({ json: { github_mirrors: [], docker_mirrors: [] } });
    return route.fulfill({ json: {} });
  });
  return posts;
}
const install = (page: Page) => page.getByRole('button', { name: /^安装/ }).first().click();

test('an app without a form starts installing without a loading dialog', async ({ page }) => {
  const posts = await open(page);
  await page.route('**/api/apps/demo/wizard', route => route.fulfill({ json: { appname: 'demo', has_wizard: false } }));
  await page.goto('/');
  await page.evaluate(`new MutationObserver(() => {
    if (document.querySelector('[role=dialog] [role=status]')) window.sawLoading = true;
  }).observe(document.body, { childList: true, subtree: true })`);
  await install(page);
  await expect.poll(() => posts.length).toBe(1);
  expect(await page.evaluate('window.sawLoading')).toBeFalsy();
});

test('a streamed lookup ends in the form, whose pattern rule is enforced', async ({ page }) => {
  const posts = await open(page);
  await page.route('**/api/apps/demo/wizard', async route => {
    expect(route.request().headers().accept).toContain('text/event-stream');
    await route.fulfill({ contentType: 'text/event-stream', body: sse(
      { step: 'downloading', progress: 40, downloaded: 4e6, total: 1e7, speed: 1e6, mirror: 'GH-Proxy' },
      { step: 'preparing' },
      { step: 'wizard', wizard: { appname: 'demo', has_wizard: true, content: form } },
    ) });
  });
  await page.goto('/');
  await install(page);
  const dialog = page.getByRole('dialog');
  await dialog.locator('input').fill('Bad"1');
  await dialog.getByRole('button', { name: /安装/ }).click();
  await expect(dialog.getByText('只能用小写字母')).toBeVisible();
  expect(posts).toHaveLength(0);
  await dialog.locator('input').fill('good');
  await dialog.getByRole('button', { name: /安装/ }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(new URL(posts[0]).searchParams.get('wizard')).toBe(JSON.stringify([{ key: 'secret', value: 'good' }]));
});

test('help text from the catalog keeps its formatting but cannot run anything', async ({ page }) => {
  await open(page);
  const helpText = '<b onclick="window.pwned=1">注意</b><br><code>/vol1</code><img src=x onerror="window.pwned=1">'
    + '<svg onload="window.pwned=1"></svg><script>window.pwned=1</script><style>body{display:none}</style>'
    + '<iframe srcdoc="<script>parent.pwned=1</script>"></iframe>'
    + '<div style="text-align:center;position:fixed;inset:0;background:url(https://evil.example/x)">居中</div>'
    + '<a href="https://example.com/doc" onmouseover="window.pwned=1">文档</a><a href="java&#10;script:window.pwned=1">坏链接</a>';
  await page.route('**/api/apps/demo/wizard', route => route.fulfill({
    json: { appname: 'demo', has_wizard: true, content: [{ items: [{ type: 'tips', helpText }] }] },
  }));
  await page.goto('/');
  await install(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('b')).toHaveText('注意');
  await expect(dialog.locator('code')).toHaveText('/vol1');
  await expect(dialog.getByText('居中')).toHaveAttribute('style', 'text-align: center;');
  await expect(dialog.getByRole('link', { name: '文档' })).toHaveAttribute('href', 'https://example.com/doc');
  await expect(dialog.getByRole('link', { name: '文档' })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(dialog.getByText('坏链接')).not.toHaveAttribute('href');
  await expect(dialog.locator('img, script, style, iframe, [onclick], [onmouseover]')).toHaveCount(0);
  await dialog.getByText('坏链接').click();
  await dialog.locator('b').click();
  await page.waitForTimeout(200);
  expect(await page.evaluate('window.pwned')).toBeUndefined();
});

test('a second app clicked during a lookup waits its turn', async ({ page }) => {
  const posts = await open(page);
  const other = { ...app, appname: 'other', display_name: 'Other' };
  await page.route('**/api/apps', route => route.fulfill({ json: { apps: [app, other], last_check: '' } }));
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/apps/*/wizard', async route => {
    const appname = new URL(route.request().url()).pathname.split('/')[3];
    if (appname === 'demo') await held;
    await route.fulfill({ json: { appname, has_wizard: true, content: form } });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: /^安装/ })).toHaveCount(2);
  await page.evaluate(`for (const b of document.querySelectorAll('button')) if (b.textContent.trim() === '安装') { b.click(); b.click(); }`);
  answer();
  const dialog = page.getByRole('dialog');
  for (const name of ['Demo', 'Other']) {
    await expect(dialog.getByRole('heading', { name: new RegExp(name) })).toBeVisible();
    await dialog.locator('input').fill('good');
    await dialog.getByRole('button', { name: /安装/ }).click();
  }
  await expect.poll(() => posts.map(url => new URL(url).pathname)).toEqual(['/api/apps/demo/install', '/api/apps/other/install']);
});

test('malformed catalog forms do not take the page down', async ({ page }) => {
  await open(page);
  const nest = (name: string) => `<fieldset form=f name=${name}><fieldset form=f name=${name}><form id=f>x</form></fieldset></fieldset>`;
  const helpText = `<b>说明</b>${nest('childNodes')}${nest('localName')}`;
  await page.route('**/api/apps/demo/wizard', route => route.fulfill({
    json: { appname: 'demo', has_wizard: true, content: [null, { items: [null, { type: 'tips', helpText }] }] },
  }));
  await page.goto('/');
  await install(page);
  await expect(page.getByRole('dialog').locator('b')).toHaveText('说明');
});

test('empty form fields say they take input', async ({ page }) => {
  await open(page);
  const items = [
    { type: 'text', field: 'a', label: 'A', rules: [{ required: true }] },
    { type: 'text', field: 'b', label: 'B' },
    { type: 'text', field: 'c', label: 'C', placeholder: '例如 8080' },
  ];
  await page.route('**/api/apps/demo/wizard', route => route.fulfill({ json: { appname: 'demo', has_wizard: true, content: [{ items }] } }));
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto('/');
  await install(page);
  const dialog = page.getByRole('dialog');
  for (const [label, text] of [['A', '请输入'], ['B', '选填'], ['C', '例如 8080']]) {
    await expect(dialog.getByLabel(label, { exact: true })).toHaveAttribute('placeholder', text);
    await expect(dialog.getByLabel(label, { exact: true })).toHaveCSS('border-top-width', '1px');
  }
});
