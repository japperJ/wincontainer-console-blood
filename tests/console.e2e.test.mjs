import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { buildConsole, startConsole, getFreePort } from './support.mjs';
import { startFakeWincontainer } from './fake-wincontainer.mjs';

before(() => buildConsole());

async function launchPage(baseUrl, requests) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  await context.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await context.route('https://fonts.gstatic.com/**', (route) => route.abort());
  const page = await context.newPage();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === baseUrl && url.pathname.startsWith('/api/')) {
      requests.push({ method: request.method(), path: url.pathname, headers: request.headers() });
    }
  });
  return { browser, page };
}

function assertDeviceHeaders(requests) {
  assert.ok(requests.length > 0, 'expected browser API requests');
  for (const request of requests) {
    assert.equal(
      request.headers['x-wincontainer-device'],
      'local',
      `${request.method} ${request.path} must carry the active device header`,
    );
  }
}

test('browser UI shows the local device, live data, and attaches the device header to every device-scoped call', { timeout: 60000 }, async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'e2e-token',
  });
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close();
    await consoleServer.stop();
    await stub.stop();
  });

  const requests = [];
  const launched = await launchPage(consoleServer.baseUrl, requests);
  browser = launched.browser;
  const { page } = launched;

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.locator('#active-device-label').filter({ hasText: 'This PC' }).waitFor({ state: 'visible' });
  assert.equal((await page.locator('#active-device-label').innerText()).trim(), 'This PC');
  assert.ok(await page.getByText('Active device', { exact: true }).isVisible(), 'active device label should be visible');
  await page.getByText('api-web').first().waitFor({ state: 'visible' });

  const initialBody = await page.locator('body').innerText();
  assert.doesNotMatch(initialBody, /demo-7f3a|worker-preview|fixture/i);

  const imagesResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/images/list');
  await page.getByRole('button', { name: /Images/ }).first().click();
  assert.equal((await imagesResponse).status(), 200);
  await page.locator('#im-list').getByText('nginx').first().waitFor({ state: 'visible' });

  const containersResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/containers/list');
  await page.getByRole('button', { name: /Containers/ }).first().click();
  assert.equal((await containersResponse).status(), 200);
  await page.locator('#view-containers').getByText('api-web').first().waitFor({ state: 'visible' });

  assert.ok(requests.some((request) => request.path === '/api/devices'), 'device registry should be loaded');
  assert.ok(requests.some((request) => request.path === '/api/snapshot'), 'snapshot should be requested');
  assert.ok(requests.some((request) => request.path === '/api/images/list'), 'images should be requested');
  assert.ok(requests.some((request) => request.path === '/api/containers/list'), 'containers should be requested');
  const deviceScoped = requests.filter((request) => !request.path.startsWith('/api/devices'));
  assert.ok(deviceScoped.length >= 3);
  assertDeviceHeaders(deviceScoped);
  assert.equal(stub.mcpCalls.some((call) => call.method === 'initialize'), true, 'live MCP session should initialize');
});

test('browser shows an accessible offline state naming the active device and recovers with Retry', { timeout: 60000 }, async (t) => {
  const fakePort = await getFreePort();
  let stub = await startFakeWincontainer({ port: fakePort });
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINERS_SERVICE_TOKEN: 'e2e-token',
  });
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close();
    await consoleServer.stop();
    if (stub) await stub.stop();
  });

  // Stop the runtime before loading so the console reports a structured connection error.
  await stub.stop();
  stub = null;

  const requests = [];
  const launched = await launchPage(consoleServer.baseUrl, requests);
  browser = launched.browser;
  const { page } = launched;

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  const alert = page.getByRole('alert');
  await alert.waitFor({ state: 'visible', timeout: 10000 });
  const alertText = await alert.innerText();
  assert.match(alertText, /This PC is offline/);
  assert.match(alertText, /Wincontainer is not running or could not be reached/);
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  assert.ok(await retry.isVisible(), 'Retry action should be accessible');
  assert.equal((await page.locator('#active-device-label').innerText()).trim(), 'This PC');
  assert.equal((await page.locator('#health-label').innerText()).trim(), 'Offline');

  const offlineBody = await page.locator('body').innerText();
  assert.doesNotMatch(offlineBody, /demo-7f3a|worker-preview|fixture/i);
  assert.doesNotMatch(offlineBody, /api-web/, 'offline state must not display stale or fixture runtime data');

  const stillOfflineResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/snapshot');
  await retry.click();
  assert.equal((await stillOfflineResponse).status(), 502);
  assert.ok(await alert.isVisible(), 'Retry must keep the explicit offline state until the device recovers');

  stub = await startFakeWincontainer({ port: fakePort });
  const recoveredResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/snapshot');
  await retry.click();
  assert.equal((await recoveredResponse).status(), 200);
  await alert.waitFor({ state: 'hidden', timeout: 10000 });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });

  const recoveredBody = await page.locator('body').innerText();
  assert.doesNotMatch(recoveredBody, /demo-7f3a|worker-preview|fixture/i);
  assert.equal((await page.locator('#health-label').innerText()).trim(), 'Healthy');
  assert.ok(requests.filter((request) => request.path === '/api/snapshot').length >= 3);
  assertDeviceHeaders(requests.filter((request) => !request.path.startsWith('/api/devices')));
});
