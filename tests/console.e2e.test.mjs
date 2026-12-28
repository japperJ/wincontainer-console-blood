import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { buildConsole, startConsole, getFreePort } from './support.mjs';
import { startFakeWincontainer } from './fake-wincontainer.mjs';
import { startFakeGateway } from './fake-gateway.mjs';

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
  const gateway = await startFakeGateway();
  const consoleServer = await startConsole({
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'e2e-token',
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
  });
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close();
    await consoleServer.stop();
    await stub.stop();
    await gateway.stop();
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
  const gateway = await startFakeGateway();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINERS_SERVICE_TOKEN: 'e2e-token',
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
  });
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close();
    await consoleServer.stop();
    if (stub) await stub.stop();
    await gateway.stop();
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

test('Fixture Mode shows a persistent banner, only the read-only demo device, disabled mutations, and contacts nothing', { timeout: 60000 }, async (t) => {
  const stub = await startFakeWincontainer();
  const gateway = await startFakeGateway();
  const consoleServer = await startConsole({
    WINCONTAINER_CONSOLE_FIXTURES: '1',
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'e2e-token',
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
  });
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close();
    await consoleServer.stop();
    await stub.stop();
    await gateway.stop();
  });

  const requests = [];
  const launched = await launchPage(consoleServer.baseUrl, requests);
  browser = launched.browser;
  const { page } = launched;

  const registryResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/devices');
  const snapshotResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/snapshot');
  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });

  const registryResponse = await registryResponsePromise;
  assert.equal(registryResponse.headers()['x-wincontainer-fixture'], 'true');
  const registryBody = await registryResponse.json();
  assert.equal(registryBody.fixture, true);
  assert.equal(registryBody.source, 'fixture');
  assert.equal(registryBody.fixtureMode, true);
  assert.equal(registryBody.activeDeviceId, 'demo');
  assert.deepEqual(registryBody.devices, [
    { id: 'demo', displayName: 'Demo Device', kind: 'fixture', state: 'ready', readOnly: true, fixture: true },
  ]);

  const snapshotResponse = await snapshotResponsePromise;
  assert.equal(snapshotResponse.headers()['x-wincontainer-fixture'], 'true');
  const snapshotBody = await snapshotResponse.json();
  assert.equal(snapshotBody.fixture, true);
  assert.equal(snapshotBody.source, 'fixture');

  const banner = page.locator('#fixture-banner');
  await banner.waitFor({ state: 'visible' });
  assert.match(await banner.innerText(), /Fixture Mode/);
  assert.equal((await page.locator('#active-device-label').innerText()).trim(), 'Demo Device');
  await page.getByText('wincontainer-console').first().waitFor({ state: 'visible' });

  const allViews = ['containers', 'images', 'networks', 'volumes', 'stacks', 'templates', 'toolbox', 'how-it-works', 'diagnostics', 'overview'];
  for (const view of allViews) {
    await page.locator(`.nav-item[data-view="${view}"]`).click();
    await page.locator(`#view-${view}.active`).waitFor({ state: 'visible' });
    assert.ok(await banner.isVisible(), `Fixture Mode banner must stay visible on ${view}`);
    assert.match(await banner.innerText(), /Fixture Mode/);
    assert.equal((await page.locator('#active-device-label').innerText()).trim(), 'Demo Device');
  }
  assert.doesNotMatch(await page.locator('body').innerText(), /This PC/);

  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('wincontainer-console').first().waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-action="wincontainer_run_container"]').first().isDisabled(), 'Run container must be disabled');
  assert.ok(await page.locator('#ct-list [data-ct-row-action="start"]').first().isDisabled(), 'container row start must be disabled');
  assert.ok(await page.locator('#ct-list [data-ct-row-action="stop"]').first().isDisabled(), 'container row stop must be disabled');
  assert.ok(await page.locator('#ct-list [data-ct-row-action="remove"]').first().isDisabled(), 'container row remove must be disabled');
  await page.locator('#ct-list [data-ct-open="demo-7f3a"]').click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  for (const selector of ['#ct-detail-start', '#ct-detail-stop', '#ct-detail-delete', '#ct-access-toggle', '#ct-files-import', '#ct-shell-run', '#ct-shell-command']) {
    assert.ok(await page.locator(selector).isDisabled(), `${selector} must be disabled`);
  }
  await page.locator('#ct-back').click();

  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#im-list').getByText('nginx').first().waitFor({ state: 'visible' });
  for (const selector of ['#im-build-open', '#im-detail-delete', '#im-detail-update']) {
    assert.ok(await page.locator(selector).isDisabled(), `${selector} must be disabled`);
  }
  assert.ok(await page.locator('#im-list [data-im-delete]').first().isDisabled(), 'image row delete must be disabled');
  assert.ok(await page.locator('#im-list [data-im-update]').first().isDisabled(), 'image row update must be disabled');

  await page.locator('.nav-item[data-view="networks"]').click();
  await page.locator('#networks-table').getByText('bridge').first().waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-action="wincontainer_create_network"]').first().isDisabled(), 'Create network must be disabled');
  assert.ok(await page.locator('#networks-table [data-action="wincontainer_remove_network"]').first().isDisabled(), 'Remove network must be disabled');

  await page.locator('.nav-item[data-view="volumes"]').click();
  await page.locator('#volumes-table').getByText('console-data').first().waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-action="wincontainer_create_volume"]').first().isDisabled(), 'Create volume must be disabled');
  assert.ok(await page.locator('#volumes-table [data-action="wincontainer_remove_volume"]').first().isDisabled(), 'Remove volume must be disabled');

  await page.locator('.nav-item[data-view="stacks"]').click();
  assert.ok(await page.locator('#stack-import-button').isDisabled(), 'Import YAML must be disabled');

  await page.locator('.nav-item[data-view="toolbox"]').click();
  assert.ok(await page.locator('#tool-grid [data-action]').first().isDisabled(), 'Toolbox mutation tools must be disabled');
  assert.ok(await page.locator('#exec-form button[type="submit"]').isDisabled(), 'Workspace exec must be disabled');

  const mutationRequests = requests.filter((request) => !['GET', 'HEAD', 'OPTIONS'].includes(request.method));
  assert.deepEqual(mutationRequests, [], 'Fixture Mode must make no mutation requests');
  assert.equal(stub.requests.length, 0, 'Fixture Mode must not call real Wincontainer REST');
  assert.equal(stub.mcpCalls.length, 0, 'Fixture Mode must not call real Wincontainer MCP');
  assert.equal(gateway.requests.length, 0, 'Fixture Mode must not call the Gateway');
});
