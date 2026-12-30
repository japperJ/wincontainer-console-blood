import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import { buildConsole, startConsole, getFreePort, repoRoot } from './support.mjs';
import { startFakeWincontainer } from './fake-wincontainer.mjs';
import { startFakeGateway } from './fake-gateway.mjs';

before(() => buildConsole());

async function launchPage(baseUrl) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  await context.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await context.route('https://fonts.gstatic.com/**', (route) => route.abort());
  const page = await context.newPage();
  const requests = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === baseUrl && url.pathname.startsWith('/api/')) {
      requests.push({ method: request.method(), path: url.pathname, headers: request.headers(), body: request.postData() });
    }
  });
  if (process.env.DEBUG_E2E) {
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/api/')) console.log('RESP', response.request().method(), url.pathname, response.status(), response.headers()['x-wincontainer-device'] || '', response.request().headers()['x-wincontainer-device'] || '');
    });
    page.on('console', (message) => console.log('PAGE', message.type(), message.text()));
  }
  return { browser, page, requests };
}

async function startStack(t, { localOptions = {}, remoteOptions = {}, gatewayOptions = {}, consoleEnv = {} } = {}) {
  const localStub = await startFakeWincontainer(localOptions);
  const remoteStub = await startFakeWincontainer(remoteOptions);
  const gateway = await startFakeGateway({ backend: remoteStub, ...gatewayOptions });
  const consoleServer = await startConsole({
    WINCONTAINER_MCP_URL: `${localStub.baseUrl}/mcp`,
    WINCONTAINER_API_URL: localStub.baseUrl,
    WINCONTAINERS_SERVICE_TOKEN: 'e2e-token',
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
    ...consoleEnv,
  });
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close();
    await consoleServer.stop();
    await localStub.stop();
    await remoteStub.stop();
    await gateway.stop();
  });
  return {
    localStub,
    remoteStub,
    gateway,
    consoleServer,
    setBrowser(value) { browser = value; },
  };
}

test('device switcher shows the active device, host, state, and version on every page with menu and management entry points', { timeout: 60000 }, async (t) => {
  const stack = await startStack(t);
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });

  const switcher = page.getByRole('button', { name: /Active Device.*This PC.*Connected.*wslc 2\.9\.4\.0/ });
  await switcher.waitFor({ state: 'visible' });

  const views = ['containers', 'images', 'networks', 'volumes', 'stacks', 'templates', 'toolbox', 'how-it-works', 'diagnostics', 'overview'];
  for (const view of views) {
    await page.locator(`.nav-item[data-view="${view}"]`).click();
    await page.locator(`#view-${view}.active`).waitFor({ state: 'visible' });
    assert.ok(await switcher.isVisible(), `device switcher must stay visible on ${view}`);
  }

  await switcher.click();
  const menu = page.getByRole('menu', { name: /Switch active device/i });
  await menu.waitFor({ state: 'visible' });

  const remoteItem = menu.getByRole('menuitemradio', { name: /Office PC.*10\.0\.0\.12:5443.*Ready.*1\.0\.0/ });
  await remoteItem.waitFor({ state: 'visible' });
  const localItem = menu.getByRole('menuitemradio', { name: /This PC/ });
  assert.equal(await localItem.getAttribute('aria-checked'), 'true', 'active local device should be highlighted');
  assert.equal(await remoteItem.getAttribute('aria-checked'), 'false', 'inactive remote device should not be highlighted');
  assert.match(await localItem.innerText(), /Local Device/);
  assert.match(await remoteItem.innerText(), /Remote Device/);
  assert.match(await remoteItem.innerText(), /10\.0\.0\.12:5443/, 'remote device entry should show host/IP');
  assert.match(await remoteItem.innerText(), /Ready/, 'remote device entry should show probe state');
  assert.match(await remoteItem.innerText(), /1\.0\.0/, 'remote device entry should show version when probed');

  const manage = menu.getByRole('menuitem', { name: 'Manage Devices' });
  const add = menu.getByRole('menuitem', { name: 'Add Windows Device' });
  assert.ok(await manage.isVisible(), 'Manage Devices entry point should be visible');
  assert.ok(await add.isVisible(), 'Add Windows Device entry point should be visible');

  await manage.click();
  const manageDialog = page.getByRole('dialog', { name: 'Manage Devices' });
  await manageDialog.waitFor({ state: 'visible' });
  assert.match(await manageDialog.innerText(), /Office PC/);
  await manageDialog.getByRole('button', { name: 'Close' }).click();

  await switcher.click();
  await page.getByRole('menuitem', { name: 'Add Windows Device' }).click();
  const addDialog = page.getByRole('dialog', { name: 'Add Windows Device' });
  await addDialog.waitFor({ state: 'visible' });
  assert.ok(await addDialog.getByRole('textbox', { name: /Display name/i }).isVisible());
  assert.ok(await addDialog.getByRole('textbox', { name: /Host or IP address/i }).isVisible());
  assert.ok(await addDialog.getByRole('textbox', { name: /Pairing code/i }).isVisible());
  assert.ok(await addDialog.getByRole('textbox', { name: /Fingerprint/i }).isVisible());
});

test('switching devices clears stale data, closes detail views, persists the choice, and reloads the new device without stale flash', { timeout: 90000 }, async (t) => {
  const stack = await startStack(t, {
    remoteOptions: {
      containers: [
        { ID: 'r-running', Names: 'remote-web', Image: 'nginx:latest', State: 'running', Status: 'Up 1 hour', Ports: '127.0.0.1:8099->80/tcp', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000', Command: 'nginx' },
        { ID: 'r-stopped', Names: 'remote-db', Image: 'alpine:latest', State: 'exited', Status: 'Exited (0) 1 hour ago', Ports: '', Labels: '', CreatedAt: '2026-12-27 09:00:00 +0000', Command: '' },
      ],
    },
  });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page, requests } = launched;
  const remoteId = '11111111-1111-4111-8111-111111111111';

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#view-containers.active').waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.getElementById('ct-last-refresh')?.textContent.includes('container(s)'));

  const heldListRead = stack.localStub.holdNext('POST', (record) => record.path === '/mcp' && record.body.includes('list_containers'));
  const refreshWrite = page.waitForRequest((request) => request.method() === 'GET' && new URL(request.url()).pathname === '/api/containers/list');
  await page.locator('#ct-refresh').click();
  await refreshWrite;
  await heldListRead.arrived;
  await page.locator('#ct-list').getByText('api-web').first().click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });

  const switcher = page.locator('#device-switcher-button');
  await switcher.click();
  const menu = page.getByRole('menu', { name: /Switch active device/i });
  const remoteItem = menu.getByRole('menuitemradio', { name: /Office PC/ });
  await remoteItem.waitFor({ state: 'visible' });
  assert.equal(await remoteItem.isDisabled(), false, 'background read must not block switching');
  await remoteItem.click();
  await menu.waitFor({ state: 'hidden' });
  heldListRead.release();

  await page.getByRole('button', { name: /Active Device.*Office PC.*10\.0\.0\.12:5443/ }).waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('remote-web').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#ct-detail-view').isVisible(), false, 'open detail view should close on switch');
  assert.equal(await page.getByText('api-web').count(), 0, 'old device rows must be cleared');

  const activePut = requests.find((r) => r.method === 'PUT' && r.path === '/api/devices/active');
  assert.ok(activePut, 'switching must persist the Active Device');
  assert.match(String(activePut.headers['content-type']), /application\/json/);
  const deviceRequests = requests.filter((r) => r.path === '/api/containers/list' || r.path === '/api/snapshot');
  assert.ok(deviceRequests.some((r) => r.headers['x-wincontainer-device'] === remoteId), 'new device requests must use the new device header');

  await page.waitForTimeout(300);
  assert.equal(await page.getByText('api-web').count(), 0, 'late response from old device must not flash stale data');

  await switcher.click();
  const localItem = menu.getByRole('menuitemradio', { name: /This PC/ });
  await localItem.click();
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText('remote-web').count(), 0, 'switching back must clear remote data');
});

test('switching is blocked with a clear indicator while a foreground mutation is in flight and allowed again once it finishes', { timeout: 60000 }, async (t) => {
  const stack = await startStack(t);
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('worker').first().waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.getElementById('ct-last-refresh')?.textContent.includes('container(s)'));

  const heldStart = stack.localStub.holdNext('POST', (record) =>
    record.path === '/api/containers/c-stopped/start' ||
    (record.path === '/mcp' && record.body.includes('start_container')));
  const startButton = page.locator('#ct-list [data-ct-row-action="start"][data-ct-id="c-stopped"]');
  await startButton.click();
  await heldStart.arrived;

  const switcher = page.locator('#device-switcher-button');
  await switcher.click();
  const menu = page.getByRole('menu', { name: /Switch active device/i });
  await menu.waitFor({ state: 'visible' });
  const busy = page.locator('#switcher-busy');
  assert.ok(await busy.isVisible(), 'foreground mutation must show a switch-blocked indicator');
  assert.match(await busy.innerText(), /foreground operation/i);
  const remoteItem = menu.getByRole('menuitemradio', { name: /Office PC/ });
  assert.ok(await remoteItem.isDisabled(), 'device entries must be disabled while a foreground mutation is running');
  const blockedNote = page.locator('#switcher-blocked-note');
  assert.ok(await blockedNote.isVisible());
  assert.match(await blockedNote.innerText(), /blocked/i);
  await switcher.click();

  heldStart.release();
  await page.waitForFunction(() => document.getElementById('switcher-busy')?.hidden === true);
  await page.locator('#ct-list [data-ct-row-action="start"][data-ct-id="c-stopped"]').waitFor({ state: 'visible' });
  await switcher.click();
  await menu.waitFor({ state: 'visible' });
  assert.equal(await remoteItem.isDisabled(), false, 'switching must be allowed again after the mutation finishes');
  await remoteItem.click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
});

test('inactive remote devices are probed only on menu open, after a switch, and never while active; probes time out after about three seconds', { timeout: 60000 }, async (t) => {
  const stack = await startStack(t, { gatewayOptions: { probeDelayMs: 5000 } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page, requests } = launched;

  const testProbes = () => requests.filter((request) => request.method === 'POST' && request.path.endsWith('/test'));
  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.waitForTimeout(350);
  assert.equal(testProbes().length, 0, 'loading the Console must not probe inactive Remote Devices');

  const switcher = page.locator('#device-switcher-button');
  const menu = page.getByRole('menu', { name: /Switch active device/i });
  const remoteItem = menu.getByRole('menuitemradio', { name: /Office PC/ });
  const startedAt = Date.now();
  await switcher.click();
  await menu.waitFor({ state: 'visible' });
  await page.waitForFunction(() => /Office PC.*Offline/s.test(document.getElementById('device-switcher-menu')?.innerText || ''), null, { timeout: 5000 });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 2500 && elapsed < 4800, `probe should time out after about three seconds (took ${elapsed}ms)`);
  assert.equal(testProbes().length, 1);
  assert.equal(testProbes()[0].headers['x-wincontainer-device'], 'local');

  await switcher.click();
  await page.waitForTimeout(150);
  assert.equal(testProbes().length, 1, 'closing the menu must not trigger another probe');

  stack.gateway.setProbe(stack.gateway.defaultRemoteId, { delayMs: 0 });
  await page.waitForTimeout(300);
  await switcher.click();
  await remoteItem.waitFor({ state: 'visible' });
  await page.getByRole('menuitemradio', { name: /Office PC.*Ready/ }).waitFor({ state: 'visible' });
  assert.equal(testProbes().length, 2, 'reopening the menu probes inactive remote devices again');

  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  const probesAfterSwitch = testProbes().length;
  assert.equal(probesAfterSwitch, 2, 'switching to a remote device must not probe itself or the Local Device');

  await switcher.click();
  await menu.waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  assert.equal(testProbes().length, 2, 'active device status comes from normal polling, not a remote probe');
  await switcher.click();

  await switcher.click();
  await page.getByRole('menuitemradio', { name: /This PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelectorAll('#device-switcher-menu [data-switch-device]').length === 2);
  await page.waitForTimeout(150);
  assert.equal(testProbes().length, 3, 'switching away refreshes the now-inactive Remote Device status');
});

test('active device persists across reloads and a missing active device falls back to Local Device', { timeout: 60000 }, async (t) => {
  const remoteContainers = [
    { ID: 'remote-running', Names: 'remote-web', Image: 'nginx:latest', State: 'running', Status: 'Up 1 hour', Ports: '', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: 'nginx' },
  ];
  const stack = await startStack(t, { remoteOptions: { containers: remoteContainers } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC.*10\.0\.0\.12:5443/ }).waitFor({ state: 'visible' });
  await page.getByText('remote-web').first().waitFor({ state: 'visible' });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*Office PC.*10\.0\.0\.12:5443/ }).waitFor({ state: 'visible' });
  await page.getByText('remote-web').first().waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  const activeItem = page.getByRole('menuitemradio', { name: /Office PC/ });
  assert.equal(await activeItem.getAttribute('aria-checked'), 'true');
  await page.locator('#device-switcher-button').click();

  const remoteIndex = stack.gateway.devices.findIndex((device) => device.id === stack.gateway.defaultRemoteId);
  stack.gateway.devices.splice(remoteIndex, 1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText('remote-web').count(), 0, 'fallback Local Device must not show remote data');
});

test('an unreachable active Remote Device shows a banner naming it with Retry on every page, never substitutes fixture data, and the switcher stays usable', { timeout: 60000 }, async (t) => {
  const remoteContainers = [
    { ID: 'remote-running', Names: 'remote-web', Image: 'nginx:latest', State: 'running', Status: 'Up 1 hour', Ports: '', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: 'nginx' },
  ];
  const stack = await startStack(t, { remoteOptions: { containers: remoteContainers } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  await page.getByText('remote-web').first().waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();

  stack.gateway.setDeviceError(stack.gateway.defaultRemoteId, { status: 502, body: { error: 'Remote Companion Agent is not reachable.', code: 'device-offline' } });
  await page.locator('#refresh-button').click();
  const banner = page.locator('#offline-banner');
  await banner.waitFor({ state: 'visible' });
  assert.match(await page.locator('#offline-banner-title').innerText(), /Office PC is offline/);
  assert.match(await banner.innerText(), /Remote Companion Agent is not reachable/);
  assert.equal(await page.locator('#fixture-banner').isVisible(), false);
  assert.equal((await page.locator('body').innerText()).includes('Demo Device'), false, 'offline Remote Device must never substitute fixture data');

  const views = ['images', 'networks', 'volumes', 'stacks', 'templates', 'toolbox', 'how-it-works', 'diagnostics', 'overview', 'containers'];
  for (const view of views) {
    await page.locator(`.nav-item[data-view="${view}"]`).click();
    await page.locator(`#view-${view}.active`).waitFor({ state: 'visible' });
    assert.ok(await banner.isVisible(), `offline banner must remain visible on ${view}`);
    assert.match(await page.locator('#offline-banner-title').innerText(), /Office PC is offline/);
  }

  stack.gateway.clearDeviceError(stack.gateway.defaultRemoteId);
  await page.getByRole('button', { name: 'Retry' }).click();
  await banner.waitFor({ state: 'hidden' });
  await page.locator('#ct-list').getByText('remote-web').first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText('api-web').count(), 0, 'Retry must not fall back to Local Device data');

  stack.gateway.setDeviceError(stack.gateway.defaultRemoteId, { status: 502, body: { error: 'Remote Companion Agent is not reachable.', code: 'device-offline' } });
  await page.locator('#refresh-button').click();
  await banner.waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  const localItem = page.getByRole('menuitemradio', { name: /This PC/ });
  assert.equal(await localItem.isDisabled(), false, 'switcher must stay usable while the active device is offline');
  await localItem.click();
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await banner.waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('remote-web').count(), 0);
});

test('a failed snapshot shows a retryable error instead of remaining in Connecting', { timeout: 60000 }, async (t) => {
  const stack = await startStack(t);
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.waitForFunction(() =>
    document.querySelector('#switcher-device-name')?.textContent === 'Office PC' &&
    document.querySelector('#switcher-device-state')?.textContent === 'Connected');

  const banner = page.locator('#offline-banner');
  stack.gateway.setDeviceError(stack.gateway.defaultRemoteId, {
    status: 502,
    body: { error: 'Remote Companion Agent is not reachable.', code: 'device-offline' },
  });
  await page.locator('#refresh-button').click();
  await banner.waitFor({ state: 'visible' });

  stack.gateway.clearDeviceError(stack.gateway.defaultRemoteId);
  stack.gateway.setDeviceError(stack.gateway.defaultRemoteId, {
    status: 404,
    body: { error: 'Snapshot endpoint is temporarily unavailable.', code: 'snapshot-unavailable' },
  });
  await page.locator('#offline-retry').click();
  await banner.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#switcher-device-state')?.textContent === 'Error');
  assert.match(await page.locator('#offline-banner-title').innerText(), /Office PC runtime snapshot unavailable/);
  assert.match(await banner.innerText(), /Snapshot endpoint is temporarily unavailable/);
  assert.equal(await page.locator('#switcher-device-state').innerText(), 'Error');
  assert.equal(await page.locator('#health-label').innerText(), 'Error');
  assert.equal(await page.locator('#adapter-label').innerText(), 'Snapshot unavailable');

  stack.gateway.clearDeviceError(stack.gateway.defaultRemoteId);
  await page.locator('#offline-retry').click();
  await banner.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('#switcher-device-state')?.textContent === 'Connected');
});

test('when the Console Gateway is unavailable Local Device stays usable and remote devices and management are explicitly unavailable', { timeout: 90000 }, async (t) => {
  const stack = await startStack(t, {
    remoteOptions: {
      containers: [
        { ID: 'remote-running', Names: 'remote-web', Image: 'nginx:latest', State: 'running', Status: 'Up 1 hour', Ports: '', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: 'nginx' },
      ],
    },
  });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;
  const gatewayMessage = 'Console Gateway unavailable — remote devices and device management are unavailable. Local Device remains available.';

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });

  stack.gateway.setDown(true);
  await page.locator('#device-switcher-button').click();
  const remoteItem = page.getByRole('menuitemradio', { name: /Office PC/ });
  await page.waitForFunction(() => !document.querySelector('#switcher-gateway-flag')?.hidden);
  assert.equal(await page.locator('#switcher-gateway-flag').innerText(), gatewayMessage);
  assert.equal(await remoteItem.isDisabled(), true);
  assert.equal(await page.locator('#switcher-manage-devices').isDisabled(), true);
  assert.equal(await page.locator('#switcher-add-device').isDisabled(), true);
  assert.equal(await page.locator('#switcher-gateway-note').innerText(), gatewayMessage);
  assert.match(await page.locator('#switcher-gateway-note').innerText(), /^Console Gateway unavailable/);
  const localItem = page.getByRole('menuitemradio', { name: /This PC/ });
  assert.equal(await localItem.isDisabled(), false);
  assert.equal(await localItem.getAttribute('aria-checked'), 'true');

  await page.keyboard.press('Escape');
  await page.locator('#refresh-button').click();
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#offline-banner').isVisible(), false, 'Local Device stays usable while the Gateway is down');
  assert.equal(await page.locator('#switcher-gateway-flag').isVisible(), true, 'Gateway unavailable stays visible outside the menu');
  await page.locator('.nav-item[data-view="overview"]').click();
  assert.equal(await page.locator('#switcher-gateway-flag').isVisible(), true);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#switcher-gateway-flag').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#switcher-gateway-flag').innerText(), gatewayMessage);
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  assert.equal(await page.getByRole('menuitemradio').count(), 1);
  assert.equal(await page.getByRole('menuitemradio', { name: /This PC/ }).getAttribute('aria-checked'), 'true');
  assert.equal((await page.locator('body').innerText()).includes('Office PC'), false);
  assert.equal(await page.locator('#switcher-manage-devices').isDisabled(), true);
  assert.equal(await page.locator('#switcher-add-device').isDisabled(), true);
  assert.equal(await page.locator('#switcher-gateway-note').innerText(), gatewayMessage);

  // A remote device that was active when the Gateway went down can still fall back to Local Device for this session.
  stack.gateway.setDown(false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('remote-web').first().waitFor({ state: 'visible' });
  stack.gateway.setDown(true);
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /This PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#switcher-gateway-flag').waitFor({ state: 'visible' });
  assert.match(await page.locator('#alert-region').innerText(), /Switched to Local Device for this session/);
  assert.equal(await page.locator('#offline-banner').isVisible(), false);
  assert.equal(await page.getByText('remote-web').count(), 0);
});

test('Fixture Mode presents only the synthetic demo device in the switcher and keeps the Console read-only', { timeout: 60000 }, async (t) => {
  const stack = await startStack(t, { consoleEnv: { WINCONTAINER_CONSOLE_FIXTURES: '1' } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page, requests } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#fixture-banner').waitFor({ state: 'visible' });
  await page.getByText('wincontainer-console').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#switcher-device-name').innerText(), 'Demo Device');
  assert.equal(await page.locator('#switcher-device-state').innerText(), 'Read-only demo');
  assert.equal(await page.locator('#switcher-device-version').innerText(), 'Wincontainer version WinContainers WSLC (fixture) · WSLC version wslc 2.9.4.0 (fixture)');

  await page.locator('#device-switcher-button').click();
  const items = page.getByRole('menuitemradio');
  assert.equal(await items.count(), 1);
  const demo = items.first();
  assert.match(await demo.innerText(), /Demo Device/);
  assert.equal(await demo.getAttribute('aria-checked'), 'true');
  assert.equal(await demo.isDisabled(), true);
  assert.equal(await page.locator('#switcher-manage-devices').isDisabled(), true);
  assert.equal(await page.locator('#switcher-add-device').isDisabled(), true);
  assert.equal(await page.locator('#switcher-gateway-note').isVisible(), false);
  const menuText = await page.locator('#device-switcher-menu').innerText();
  assert.doesNotMatch(menuText, /This PC|Local Device|Office PC|Remote Device/);

  await page.keyboard.press('Escape');
  for (const view of ['containers', 'images', 'stacks', 'overview']) {
    await page.locator(`.nav-item[data-view="${view}"]`).click();
    await page.locator(`#view-${view}.active`).waitFor({ state: 'visible' });
    assert.equal(await page.locator('#switcher-device-name').innerText(), 'Demo Device');
    assert.equal(await page.locator('#fixture-banner').isVisible(), true);
  }
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('wincontainer-console').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-action="wincontainer_run_container"]').first().isDisabled(), true);
  assert.doesNotMatch(await page.locator('body').innerText(), /This PC/);
  const mutationRequests = requests.filter((request) => !['GET', 'HEAD', 'OPTIONS'].includes(request.method));
  assert.deepEqual(mutationRequests, []);
  assert.equal(stack.gateway.requests.length, 0, 'Fixture Mode must not call the Gateway');
  assert.equal(stack.localStub.requests.length, 0, 'Fixture Mode must not call local Wincontainer');
  assert.equal(stack.remoteStub.requests.length, 0, 'Fixture Mode must not call remote Wincontainer');
});

test('Manage Devices lists the Local Device without actions and Add Windows Device validates, pairs, and shows the probe result for a new remote', { timeout: 60000 }, async (t) => {
  const newId = '22222222-2222-4222-8222-222222222222';
  const stack = await startStack(t, { gatewayOptions: { probes: { [newId]: { wincontainerVersion: '2.4.1', containerCount: 4 } } } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
  const manage = page.getByRole('dialog', { name: 'Manage Devices' });
  await manage.waitFor({ state: 'visible' });

  const localRow = manage.locator('[data-device-row="local"]');
  assert.match(await localRow.innerText(), /This PC/);
  assert.match(await localRow.innerText(), /Local Device/);
  assert.equal(await localRow.getByRole('button').count(), 0, 'Local Device has no edit or remove actions');

  const remoteRow = manage.locator(`[data-device-row="${stack.gateway.defaultRemoteId}"]`);
  assert.match(await remoteRow.innerText(), /Office PC/);
  assert.match(await remoteRow.innerText(), /10\.0\.0\.12:5443/);
  assert.match(await remoteRow.innerText(), /Remote Device/);
  assert.equal(await remoteRow.getByRole('button', { name: 'Edit' }).count(), 1);
  assert.equal(await remoteRow.getByRole('button', { name: 'Test Connection' }).count(), 1);
  assert.equal(await remoteRow.getByRole('button', { name: 'Remove' }).count(), 1);

  await manage.getByRole('button', { name: 'Add Windows Device' }).click();
  const formDialog = page.getByRole('dialog', { name: 'Add Windows Device' });
  await formDialog.waitFor({ state: 'visible' });
  assert.equal(await formDialog.getByLabel('Port').inputValue(), '5443', 'port defaults to 5443');

  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await formDialog.getByRole('alert').waitFor({ state: 'visible' });
  assert.match(await formDialog.getByRole('alert').innerText(), /Display name is required/);
  assert.equal(stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === '/api/devices').length, 0, 'invalid add does not call the Gateway');

  await formDialog.getByLabel('Display name').fill('Lab PC');
  await formDialog.getByLabel('Host or IP address').fill('10.0.0.25');
  await formDialog.getByLabel('Pairing code').fill('ABCD2345');
  await formDialog.getByLabel('Fingerprint').fill('00112233445566778899AABBCCDDEEFF');

  stack.gateway.failNext('POST', '/api/devices', 409, { error: 'The presented certificate does not match the confirmed fingerprint.', code: 'identity-changed' });
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await formDialog.getByRole('alert').filter({ hasText: /does not match the confirmed fingerprint/ }).waitFor({ state: 'visible' });
  assert.equal(await formDialog.isVisible(), true, 'failed pairing keeps the Add dialog open');
  assert.equal(stack.gateway.devices.length, 2, 'failed pairing must not create a partial device');
  assert.equal(stack.gateway.requests.some((request) => request.method === 'POST' && request.path === `/api/devices/${newId}/test`), false, 'failed add must not probe a new device');

  stack.gateway.setNextPairDeviceId(newId);
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await formDialog.waitFor({ state: 'hidden' });

  const addedRow = manage.locator(`[data-device-row="${newId}"]`);
  await addedRow.waitFor({ state: 'visible' });
  assert.match(await addedRow.innerText(), /Lab PC/);
  assert.match(await addedRow.innerText(), /10\.0\.0\.25:5443/);
  await addedRow.getByText(/Wincontainer version 2\.4\.1/).waitFor({ state: 'visible' });
  assert.match(await addedRow.innerText(), /Gateway version 3\.1\.4/);
  assert.match(await addedRow.innerText(), /WSLC version wslc 2\.9\.4\.0/);
  assert.match(await addedRow.innerText(), /4 containers/);
  assert.match(await addedRow.innerText(), /Ready/);

  const addRequests = stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === '/api/devices');
  assert.equal(addRequests.length, 2, 'one failed and one successful add request');
  const successBody = JSON.parse(addRequests[1].body);
  assert.deepEqual(successBody, {
    displayName: 'Lab PC',
    host: '10.0.0.25',
    port: 5443,
    pairingCode: 'ABCD2345',
    fingerprint: '00112233445566778899AABBCCDDEEFF'
  });
  const probeRequests = stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === `/api/devices/${newId}/test`);
  assert.equal(probeRequests.length, 0, 'pairing returns the probe result; the browser does not issue a redundant probe');

  await page.keyboard.press('Escape');
  await manage.waitFor({ state: 'hidden' });
  await page.locator('#device-switcher-button').click();
  const addedItem = page.getByRole('menuitemradio', { name: /Lab PC/ });
  await addedItem.waitFor({ state: 'visible' });
  await addedItem.getByText('Ready', { exact: true }).waitFor({ state: 'visible' });
  await addedItem.getByText(/Wincontainer version 2\.4\.1/).waitFor({ state: 'visible' });
  assert.match(await addedItem.innerText(), /4 containers/);
});

test('Manage Devices tests connections, edits metadata and address, rejects identity changes, and removes a remote without touching it', { timeout: 90000 }, async (t) => {
  const stack = await startStack(t);
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;
  const remoteId = stack.gateway.defaultRemoteId;
  const testRequests = () => stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === `/api/devices/${remoteId}/test`);

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
  const manage = page.getByRole('dialog', { name: 'Manage Devices' });
  await manage.waitFor({ state: 'visible' });
  const row = manage.locator(`[data-device-row="${remoteId}"]`);
  await row.getByText('Ready').waitFor({ state: 'visible' });
  const probeCountBeforeTest = testRequests().length;

  stack.gateway.setProbe(remoteId, { wincontainerVersion: '3.2.1', containerCount: 7 });
  await row.getByRole('button', { name: 'Test Connection' }).click();
  await row.getByText('Wincontainer version 3.2.1').waitFor({ state: 'visible' });
  assert.match(await row.innerText(), /7 containers/);
  assert.match(await row.innerText(), /Ready/);
  assert.equal(testRequests().length, probeCountBeforeTest + 1, 'Test Connection probes exactly once');

  stack.gateway.setProbe(remoteId, { error: { status: 502, body: { error: 'The remote Windows Device could not be reached.', code: 'device-offline' } } });
  await row.getByRole('button', { name: 'Test Connection' }).click();
  await row.getByText('Offline').waitFor({ state: 'visible' });
  assert.match(await row.innerText(), /could not be reached/);

  const putRequests = () => stack.gateway.requests.filter((request) => request.method === 'PUT' && request.path === `/api/devices/${remoteId}`);
  await row.getByRole('button', { name: 'Edit' }).click();
  const editDialog = page.getByRole('dialog', { name: 'Edit Device' });
  await editDialog.waitFor({ state: 'visible' });
  assert.equal(await editDialog.getByLabel('Display name').inputValue(), 'Office PC');
  assert.equal(await editDialog.getByLabel('Host or IP address').inputValue(), '10.0.0.12');
  assert.equal(await editDialog.getByLabel('Port').inputValue(), '5443');
  assert.equal(await editDialog.getByLabel('Pairing code').isVisible(), false, 'editing does not ask for a pairing code');
  assert.equal(await editDialog.getByLabel('Fingerprint').isVisible(), false, 'editing does not ask for a fingerprint');
  await editDialog.getByLabel('Display name').fill('Office PC Home');
  const probesBeforeRename = testRequests().length;
  const remoteRequestsBeforeRename = stack.remoteStub.requests.length;
  const dataPlaneRequestsBeforeRename = stack.gateway.requests.filter((request) => request.path.startsWith('/d/')).length;
  await editDialog.getByRole('button', { name: 'Save Changes' }).click();
  await editDialog.waitFor({ state: 'hidden' });
  await row.getByText('Office PC Home').waitFor({ state: 'visible' });
  const renamePuts = putRequests();
  assert.equal(renamePuts.length, 1);
  assert.deepEqual(JSON.parse(renamePuts[0].body), { displayName: 'Office PC Home' }, 'display-name-only edit sends no address fields');
  assert.equal(stack.gateway.devices.find((device) => device.id === remoteId).host, '10.0.0.12', 'display-name-only edit does not change the address');
  await row.getByText('Offline').waitFor({ state: 'visible' });
  assert.equal(testRequests().length, probesBeforeRename, 'display-name-only edit does not probe the offline device');
  assert.equal(stack.remoteStub.requests.length, remoteRequestsBeforeRename, 'display-name-only edit does not contact the remote device');
  assert.equal(stack.gateway.requests.filter((request) => request.path.startsWith('/d/')).length, dataPlaneRequestsBeforeRename, 'display-name-only edit makes no data-plane request');

  stack.gateway.setProbe(remoteId, { wincontainerVersion: '4.5.6', containerCount: 9 });
  await row.getByRole('button', { name: 'Edit' }).click();
  await editDialog.waitFor({ state: 'visible' });
  await editDialog.getByLabel('Host or IP address').fill('10.0.0.55');
  await editDialog.getByLabel('Port').fill('6443');
  await editDialog.getByRole('button', { name: 'Save Changes' }).click();
  await editDialog.waitFor({ state: 'hidden' });
  await row.getByText('10.0.0.55:6443').waitFor({ state: 'visible' });
  await row.getByText('Wincontainer version 4.5.6').waitFor({ state: 'visible' });
  await row.getByText('9 containers').waitFor({ state: 'visible' });
  await row.getByText('Ready').waitFor({ state: 'visible' });
  const addressPuts = putRequests();
  assert.equal(addressPuts.length, 2);
  assert.deepEqual(JSON.parse(addressPuts[1].body), { host: '10.0.0.55', port: 6443 }, 'address edit sends only the changed address fields');

  const probesBeforeFailedEdit = testRequests().length;
  stack.gateway.setProbe(remoteId, { error: { status: 409, body: { error: 'The presented certificate does not match the pinned identity.', code: 'identity-changed' } } });
  await row.getByRole('button', { name: 'Edit' }).click();
  await editDialog.waitFor({ state: 'visible' });
  await editDialog.getByLabel('Host or IP address').fill('10.0.0.66');
  await editDialog.getByRole('button', { name: 'Save Changes' }).click();
  await editDialog.getByRole('alert').filter({ hasText: /does not match the pinned identity/ }).waitFor({ state: 'visible' });
  assert.equal(await editDialog.isVisible(), true, 'failed address edit keeps the Edit dialog open');
  assert.equal(stack.gateway.devices.find((device) => device.id === remoteId).host, '10.0.0.55', 'identity mismatch retains the previous saved address');
  assert.equal(testRequests().length, probesBeforeFailedEdit, 'failed edit does not probe the candidate address');
  await editDialog.getByRole('button', { name: 'Cancel' }).click();
  await editDialog.waitFor({ state: 'hidden' });
  assert.match(await row.innerText(), /10\.0\.0\.55:6443/);

  const pairRequestsBeforeOfflineAddress = stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === '/api/devices').length;
  const probesBeforeOfflineAddress = testRequests().length;
  const remoteStubRequestsBeforeOfflineAddress = stack.remoteStub.requests.length;
  stack.gateway.setProbe(remoteId, { error: { status: 502, body: { error: 'The remote Windows Device could not be reached.', code: 'device-offline' } } });
  await row.getByRole('button', { name: 'Edit' }).click();
  await editDialog.waitFor({ state: 'visible' });
  await editDialog.getByLabel('Host or IP address').fill('10.0.0.77');
  await editDialog.getByRole('button', { name: 'Save Changes' }).click();
  await editDialog.waitFor({ state: 'hidden' });
  await row.getByText('10.0.0.77:6443').waitFor({ state: 'visible' });
  await row.getByText('Offline').waitFor({ state: 'visible' });
  assert.match(await row.innerText(), /could not be reached/);
  assert.equal(stack.gateway.devices.find((device) => device.id === remoteId).host, '10.0.0.77', 'unreachable new address is saved offline');
  assert.deepEqual(JSON.parse(putRequests().at(-1).body), { host: '10.0.0.77' }, 'address edit sends only host and port, never credentials or a fingerprint');
  assert.equal(stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === '/api/devices').length, pairRequestsBeforeOfflineAddress, 'address edit never re-pairs or re-pins');
  assert.equal(testRequests().length, probesBeforeOfflineAddress, 'address edit uses the edit response probe rather than a second Test Connection');
  assert.equal(stack.remoteStub.requests.length, remoteStubRequestsBeforeOfflineAddress, 'address edit contacts the candidate address through the Gateway only');

  const remoteStubRequestsBeforeRemove = stack.remoteStub.requests.length;
  const dataPlaneRequestsBeforeRemove = stack.gateway.requests.filter((request) => request.path.startsWith('/d/')).length;
  await row.getByRole('button', { name: 'Remove' }).click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove Device' });
  await removeDialog.waitFor({ state: 'visible' });
  assert.match(await removeDialog.innerText(), /Office PC Home/);
  assert.match(await removeDialog.innerText(), /local device record and credentials are removed/i);
  await removeDialog.getByRole('button', { name: 'Cancel' }).click();
  await removeDialog.waitFor({ state: 'hidden' });
  assert.equal(await row.count(), 1, 'Cancel keeps the remote device');

  await row.getByRole('button', { name: 'Remove' }).click();
  await removeDialog.waitFor({ state: 'visible' });
  await removeDialog.getByRole('button', { name: 'Remove Device' }).click();
  await removeDialog.waitFor({ state: 'hidden' });
  await row.waitFor({ state: 'detached' });
  assert.equal(await manage.locator('[data-device-row="local"]').count(), 1, 'Local Device remains');
  assert.equal(stack.gateway.requests.filter((request) => request.method === 'DELETE' && request.path === `/api/devices/${remoteId}`).length, 1);
  assert.equal(stack.remoteStub.requests.length, remoteStubRequestsBeforeRemove, 'remove does not contact the removed device');
  assert.equal(stack.gateway.requests.filter((request) => request.path.startsWith('/d/')).length, dataPlaneRequestsBeforeRemove, 'remove makes no data-plane request');
});

test('Remote Devices disable Device-Local controls with the required inline notice while the Local Device keeps them enabled', { timeout: 90000 }, async (t) => {
  const stack = await startStack(t, {
    localOptions: {
      containers: [
        { ID: 'l-running', Names: 'local-web', Image: 'nginx:latest', State: 'running', Status: 'Up 2 hours', Ports: '127.0.0.1:8096->80/tcp', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: 'nginx' },
      ],
    },
    remoteOptions: {
      containers: [
        { ID: 'r-running', Names: 'remote-web', Image: 'nginx:latest', State: 'running', Status: 'Up 1 hour', Ports: '127.0.0.1:8099->80/tcp', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000', Command: 'nginx' },
      ],
    },
    consoleEnv: {
      LOCALAPPDATA: path.join(repoRoot, 'tests', 'fixtures', 'localappdata'),
    },
  });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page, requests } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });

  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  await page.locator('#im-list').getByText('nginx').first().waitFor({ state: 'visible' });

  const switcher = page.getByRole('button', { name: /Active Device/ });
  await switcher.click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  await page.locator('#im-list').getByText('nginx').first().waitFor({ state: 'visible' });

  const remoteNotice = page.locator('#view-images .device-local-notice').filter({ hasText: /Not available on a Remote Device/ });
  const requiredNotice = 'Not available on a Remote Device in this version';
  assert.equal((await remoteNotice.first().innerText()).trim(), requiredNotice);
  assert.equal(await page.getByRole('button', { name: 'Build from Dockerfile' }).isDisabled(), true, 'Build from Dockerfile is disabled on Remote Devices');
  assert.equal(await page.locator('#im-build-context').isDisabled(), true, 'Build Context is disabled on Remote Devices');
  assert.equal(await page.locator('#im-build-browse').isDisabled(), true, 'Build Context Browse is disabled on Remote Devices');
  const rowUpdate = page.locator('#im-list [data-im-update]').first();
  assert.equal(await rowUpdate.isDisabled(), true, 'row image update is disabled on Remote Devices');

  await page.locator('#im-list [data-im-open]').first().click();
  await page.locator('#im-detail-panel').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#im-detail-update').isDisabled(), true, 'detail image update is disabled on Remote Devices');
  assert.equal((await page.locator('#im-detail-panel .device-local-notice').innerText()).trim(), requiredNotice);

  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#view-containers.active').waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('remote-web').waitFor({ state: 'visible' });
  const statsNotice = page.locator('#ct-stats-device-local-notice');
  assert.equal((await statsNotice.innerText()).trim(), requiredNotice);
  await page.locator('#ct-list').getByText('remote-web').click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#ct-access-toggle').isDisabled(), true, 'LAN access toggle is disabled on Remote Devices');
  assert.equal((await page.locator('#ct-access-device-local-notice').innerText()).trim(), requiredNotice);
  await page.waitForTimeout(200);

  const remoteDeviceId = stack.gateway.devices[0].id;
  const remoteLocalOnly = requests.filter((request) => request.headers['x-wincontainer-device'] === remoteDeviceId
    && (request.path === '/api/runtime-stats'
      || request.path.endsWith('/access-info')
      || request.path === '/api/fs/dirs'
      || request.path === '/api/images/recreate'
      || request.path.startsWith('/api/images/build/')));
  assert.deepEqual(remoteLocalOnly, [], 'Remote Devices must not invoke Device-Local APIs');

  await switcher.click();
  await page.getByRole('menuitemradio', { name: /This PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('local-web').waitFor({ state: 'visible' });
  assert.equal(await statsNotice.isVisible(), false, 'runtime stats notice does not apply to the Local Device');
  await page.locator('#ct-list').getByText('local-web').click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  await page.locator('#ct-access-status').filter({ hasText: /Local-only access|Local-network access enabled/ }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('#ct-access-toggle').isEnabled(), true, 'LAN access toggle keeps working on the Local Device');
  assert.equal(await page.locator('#ct-access-device-local-notice').isVisible(), false);
  await page.waitForTimeout(200);
  assert.ok(requests.some((request) => request.path === '/api/containers/l-running/access-info' && request.headers['x-wincontainer-device'] === 'local'), 'Local Device still loads LAN access-info');
  assert.ok(requests.some((request) => request.path === '/api/runtime-stats' && request.headers['x-wincontainer-device'] === 'local'), 'Local Device still loads runtime stats');

  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  await page.locator('#im-list').getByText('nginx').first().waitFor({ state: 'visible' });
  assert.equal(await page.getByRole('button', { name: 'Build from Dockerfile' }).isEnabled(), true, 'Build from Dockerfile remains enabled on the Local Device');
  assert.equal(await page.locator('#view-images .device-local-notice').filter({ hasText: /Not available on a Remote Device/ }).first().isVisible(), false);
  assert.equal(await page.locator('#im-list [data-im-update]').first().isEnabled(), true, 'image update remains enabled on the Local Device');
  await page.getByRole('button', { name: 'Build from Dockerfile' }).click();
  const buildDialog = page.getByRole('dialog', { name: 'Build from Dockerfile' });
  await buildDialog.waitFor({ state: 'visible' });
  assert.equal(await page.locator('#im-build-browse').isEnabled(), true, 'Build Context Browse remains enabled on the Local Device');
  assert.equal(await buildDialog.getByText(requiredNotice).isVisible(), false);
  await page.locator('#im-build-close').click();
  await buildDialog.waitFor({ state: 'hidden' });
});

test('background local image build continues across device switches with a persistent indicator and remains monitorable', { timeout: 120000 }, async (t) => {
  const stack = await startStack(t, { remoteOptions: { containers: [] } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page, requests } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  await page.locator('#im-list').getByText('nginx').first().waitFor({ state: 'visible' });

  const heldBuild = stack.localStub.holdNext('POST', '/api/images/build');
  t.after(() => heldBuild.release());

  await page.getByRole('button', { name: 'Build from Dockerfile' }).click();
  const buildDialog = page.getByRole('dialog', { name: 'Build from Dockerfile' });
  await buildDialog.waitFor({ state: 'visible' });
  await page.locator('#im-build-browse').click();
  await page.locator('#im-folder-list .im-folder-item').first().click();
  await page.waitForFunction(() => {
    const button = document.getElementById('im-folder-select');
    return button && !button.disabled;
  });
  await page.locator('#im-folder-select').click();
  await page.locator('#im-build-tag').fill('background:test');
  await page.locator('#im-build-submit').click();
  await heldBuild.arrived;
  await page.locator('#im-build-progress-wrap').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#im-build-close').isEnabled(), true, 'build dialog can be closed while the build continues in the background');

  await page.locator('#im-build-close').click();
  await buildDialog.waitFor({ state: 'hidden' });
  const indicator = page.getByRole('status', { name: 'Background image build' });
  await indicator.waitFor({ state: 'visible' });
  assert.match(await indicator.innerText(), /Building image background:test/);

  const beforeSwitch = requests.length;
  await page.locator('#device-switcher-button').click();
  const remoteItem = page.getByRole('menuitemradio', { name: /Office PC/ });
  await remoteItem.waitFor({ state: 'visible' });
  assert.equal(await remoteItem.isDisabled(), false, 'background build polling must not block switching');
  await remoteItem.click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="networks"]').click();
  await page.locator('#view-networks.active').waitFor({ state: 'visible' });

  await indicator.waitFor({ state: 'visible' });
  assert.match(await indicator.innerText(), /Building image background:test/, 'background build indicator must stay visible on a Remote Device');
  await page.getByRole('button', { name: 'View build' }).click();
  assert.equal(await page.locator('#im-build-dialog').isVisible(), false, 'the Local Device build dialog must not open while a Remote Device is active');

  const remoteId = stack.gateway.devices.find((device) => device.kind === 'remote').id;
  const deadline = Date.now() + 4000;
  let afterSwitchBuildCalls = [];
  while (Date.now() < deadline) {
    afterSwitchBuildCalls = requests.slice(beforeSwitch).filter((r) => r.path.startsWith('/api/images/build/'));
    if (afterSwitchBuildCalls.some((r) => r.path === '/api/images/build/status')) break;
    await page.waitForTimeout(50);
  }
  assert.ok(afterSwitchBuildCalls.some((r) => r.path === '/api/images/build/status' && r.headers['x-wincontainer-device'] === 'local'), 'build status polling stays keyed to the Local Device after switching away');
  assert.equal(afterSwitchBuildCalls.some((r) => r.headers['x-wincontainer-device'] === remoteId), false, 'build polling must never target the Remote Device');
  assert.equal(afterSwitchBuildCalls.some((r) => r.path === '/api/images/build/cancel'), false, 'switching away must not cancel the Local Device build');

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /This PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await indicator.waitFor({ state: 'visible' });
  assert.match(await indicator.innerText(), /Building image background:test/, 'switching back must show the ongoing build');
  await page.getByRole('button', { name: 'View build' }).click();
  await buildDialog.waitFor({ state: 'visible' });
  assert.equal(await page.locator('#im-build-progress-wrap').isVisible(), true);
  assert.equal(await page.locator('#im-build-cancel').isEnabled(), true, 'switching back must keep the ongoing build monitorable and cancellable');
  assert.match(await page.locator('#im-build-progress-text').innerText(), /Building image background:test/);

  heldBuild.release();
  await page.locator('#im-build-status-title').filter({ hasText: 'Build succeeded' }).waitFor({ state: 'visible', timeout: 15000 });
  assert.match(await page.locator('#im-build-output').innerText(), /built image/);
});

test('direct backend device-local rejections display the structured notice instead of failing silently', { timeout: 60000 }, async (t) => {
  const requiredNotice = 'Not available on a Remote Device in this version';
  const stack = await startStack(t);
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;
  const rejected = [];
  const fulfillRejection = async (route) => {
    const url = new URL(route.request().url());
    rejected.push(url.pathname);
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: requiredNotice, code: 'device-local-only' }),
    });
  };
  await page.route((url) => url.pathname === '/api/runtime-stats', fulfillRejection);
  await page.route((url) => url.pathname.endsWith('/access-info'), fulfillRejection);
  await page.route((url) => url.pathname === '/api/fs/dirs', fulfillRejection);
  await page.route((url) => url.pathname === '/api/images/build/start', fulfillRejection);

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#view-containers.active').waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#ct-runtime-stats').filter({ hasText: requiredNotice }).waitFor({ state: 'visible' });
  assert.ok(rejected.includes('/api/runtime-stats'), 'runtime statistics request must reach the guarded API');

  await page.locator('#ct-list').getByText('api-web').first().click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  await page.locator('#ct-access-status').filter({ hasText: requiredNotice }).waitFor({ state: 'visible' });
  assert.ok(rejected.some((path) => path.endsWith('/access-info')), 'container access-info request must reach the guarded API');

  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  await page.locator('#im-list').getByText('nginx').first().waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Build from Dockerfile' }).click();
  const buildDialog = page.getByRole('dialog', { name: 'Build from Dockerfile' });
  await buildDialog.waitFor({ state: 'visible' });
  await page.locator('#im-build-browse').click();
  await page.locator('#im-folder-dialog').waitFor({ state: 'visible' });
  await page.locator('#im-folder-list .im-folder-error').filter({ hasText: requiredNotice }).waitFor({ state: 'visible' });
  assert.ok(rejected.includes('/api/fs/dirs'), 'build-context folder request must reach the guarded API');
  await page.locator('#im-folder-cancel').click();
  await page.locator('#im-folder-dialog').waitFor({ state: 'hidden' });

  await page.locator('#im-build-context').evaluate((el) => { el.value = 'C:\\src'; });
  await page.locator('#im-build-tag').fill('rejected:test');
  await page.locator('#im-build-submit').click();
  await page.locator('#im-build-status-message').filter({ hasText: requiredNotice }).waitFor({ state: 'visible' });
  assert.ok(rejected.includes('/api/images/build/start'), 'image build start request must reach the guarded API');
  await page.locator('#im-build-close').click();
  await page.locator('#im-build-dialog').waitFor({ state: 'hidden' });
});

test('container list and build-context picker action surfaces name the Active Device', { timeout: 60000 }, async (t) => {
  const stack = await startStack(t);
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });

  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#view-containers.active').waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  const listDevice = page.locator('#ct-list-active-device');
  await listDevice.waitFor({ state: 'visible' });
  assert.match(await listDevice.innerText(), /Active Device:\s*This PC/, 'container list action surface names the Local Device');
  assert.equal(await listDevice.getAttribute('role'), 'note');

  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  await page.locator('#im-list').getByText('nginx').first().waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Build from Dockerfile' }).click();
  const buildDialog = page.getByRole('dialog', { name: 'Build from Dockerfile' });
  await buildDialog.waitFor({ state: 'visible' });
  await page.locator('#im-build-browse').click();
  const folderDialog = page.locator('#im-folder-dialog');
  await folderDialog.waitFor({ state: 'visible' });
  assert.match(await folderDialog.innerText(), /Active Device:\s*This PC/, 'build-context picker names the Active Device');
  await page.locator('#im-folder-cancel').click();
  await folderDialog.waitFor({ state: 'hidden' });
  await page.locator('#im-build-close').click();
  await buildDialog.waitFor({ state: 'hidden' });

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#view-containers.active').waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await listDevice.waitFor({ state: 'visible' });
  const remoteListText = await listDevice.innerText();
  assert.match(remoteListText, /Active Device:\s*Office PC/, 'container list action surface updates to the Remote Device');
  assert.doesNotMatch(remoteListText, /This PC/, 'container list action surface never names the previous device');
});

test('destructive confirmations and action screens name the Active Device before confirming and update after switching', { timeout: 90000 }, async (t) => {
  const remoteId = '11111111-1111-4111-8111-111111111111';
  const stack = await startStack(t, {
    localOptions: {
      images: [
        { ID: 'sha256:spare', Repository: 'spare', Tag: 'latest', Size: '5MB', CreatedAt: '2026-12-27 10:00:00 +0000 UTC' },
        { ID: 'sha256:nginx', Repository: 'nginx', Tag: 'latest', Size: '161MB', CreatedAt: '2026-12-27 09:00:00 +0000 UTC' },
      ],
    },
    remoteOptions: {
      containers: [
        { ID: 'r-running', Names: 'remote-web', Image: 'remote-img:latest', State: 'running', Status: 'Up 1 hour', Ports: '', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: '' },
      ],
      images: [
        { ID: 'sha256:remote-spare', Repository: 'remote-spare', Tag: 'latest', Size: '6MB', CreatedAt: '2026-12-27 10:00:00 +0000 UTC' },
        { ID: 'sha256:remote', Repository: 'remote-img', Tag: 'latest', Size: '12MB', CreatedAt: '2026-12-27 10:00:00 +0000 UTC' },
      ],
    },
  });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });

  // Local Device: container detail action bar names the Active Device before Stop/Delete.
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  assert.match(await page.locator('.ct-detail-bar').innerText(), /Active Device:\s*This PC/, 'container Stop/Delete actions name the Active Device');

  // Local Device: image delete confirmation names the Active Device.
  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  const localDelete = page.locator('#im-list .im-row').filter({ hasText: 'spare' }).locator('[data-im-delete]').first();
  await localDelete.waitFor({ state: 'visible' });
  await localDelete.click();
  const imageDialog = page.getByRole('dialog', { name: 'Delete image' });
  await imageDialog.waitFor({ state: 'visible' });
  assert.match(await imageDialog.innerText(), /Active Device:\s*This PC/, 'image delete confirmation names the Active Device');
  await imageDialog.getByRole('button', { name: 'Cancel' }).click();
  await imageDialog.waitFor({ state: 'hidden' });

  // Local Device: network removal action dialog names the Active Device.
  await page.locator('.nav-item[data-view="networks"]').click();
  await page.locator('#view-networks.active').waitFor({ state: 'visible' });
  const localRemoveNetwork = page.locator('#networks-table [data-action="wincontainer_remove_network"]').first();
  await localRemoveNetwork.waitFor({ state: 'visible' });
  await localRemoveNetwork.click();
  const actionDialog = page.getByRole('dialog', { name: /remove network/i });
  await actionDialog.waitFor({ state: 'visible' });
  assert.match(await actionDialog.innerText(), /Active Device:\s*This PC/, 'action dialog names the Active Device before Execute');
  await actionDialog.getByRole('button', { name: 'Cancel' }).click();
  await actionDialog.waitFor({ state: 'hidden' });

  // A Compatibility Review request is a background read: it never blocks switching.
  await page.locator('.nav-item[data-view="stacks"]').click();
  await page.locator('#view-stacks.active').waitFor({ state: 'visible' });
  const localStackCard = page.locator('#stacks-list .stack-card').filter({ hasText: 'demo' }).first();
  await localStackCard.waitFor({ state: 'visible' });
  const heldReview = stack.localStub.holdNext('POST', '/api/compose/projects/demo/review');
  t.after(() => heldReview.release());
  await localStackCard.locator('[data-stack-action="Down"]').click();
  await heldReview.arrived;
  await page.locator('#stack-review-panel').waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  const remoteItem = page.getByRole('menuitemradio', { name: /Office PC/ });
  await remoteItem.waitFor({ state: 'visible' });
  assert.equal(await remoteItem.isDisabled(), false, 'a pending stack review read must not block switching');
  await remoteItem.click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('#stack-review-panel').isVisible(), false, 'switching clears the previous device review panel');
  heldReview.release();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#stack-review-panel').isVisible(), false, 'the aborted review response never appears on the new device');

  // Remote Device: container detail action bar names the new Active Device.
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('remote-web').first().waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('remote-web').first().click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  const remoteDetailText = await page.locator('.ct-detail-bar').innerText();
  assert.match(remoteDetailText, /Active Device:\s*Office PC/, 'remote container actions name the Remote Device');
  assert.doesNotMatch(remoteDetailText, /This PC/, 'remote container actions never name the previous device');

  // Remote Device: image delete confirmation names the new Active Device.
  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  const remoteDelete = page.locator('#im-list .im-row').filter({ hasText: 'remote-spare' }).locator('[data-im-delete]').first();
  await page.locator('#im-list').getByText('remote-spare').first().waitFor({ state: 'visible' });
  await remoteDelete.click();
  await imageDialog.waitFor({ state: 'visible' });
  const remoteImageDialogText = await imageDialog.innerText();
  assert.match(remoteImageDialogText, /Active Device:\s*Office PC/, 'remote image delete confirmation names the Remote Device');
  assert.doesNotMatch(remoteImageDialogText, /This PC/, 'remote image delete confirmation never names the previous device');
  await imageDialog.getByRole('button', { name: 'Cancel' }).click();
  await imageDialog.waitFor({ state: 'hidden' });

  // Remote Device: network removal action dialog names the new Active Device.
  await page.locator('.nav-item[data-view="networks"]').click();
  await page.locator('#view-networks.active').waitFor({ state: 'visible' });
  const remoteRemoveNetwork = page.locator('#networks-table [data-action="wincontainer_remove_network"]').first();
  await remoteRemoveNetwork.waitFor({ state: 'visible' });
  await remoteRemoveNetwork.click();
  await actionDialog.waitFor({ state: 'visible' });
  const remoteActionText = await actionDialog.innerText();
  assert.match(remoteActionText, /Active Device:\s*Office PC/, 'remote action dialog names the Remote Device');
  assert.doesNotMatch(remoteActionText, /This PC/, 'remote action dialog never names the previous device');
  await actionDialog.getByRole('button', { name: 'Cancel' }).click();
  await actionDialog.waitFor({ state: 'hidden' });

  // Remote Device: stack review action screen names the Active Device before Apply.
  await page.locator('.nav-item[data-view="stacks"]').click();
  await page.locator('#view-stacks.active').waitFor({ state: 'visible' });
  const remoteStackCard = page.locator('#stacks-list .stack-card').filter({ hasText: 'demo' }).first();
  await remoteStackCard.waitFor({ state: 'visible' });
  await remoteStackCard.locator('[data-stack-action="Down"]').click();
  const reviewPanel = page.locator('#stack-review-panel');
  await reviewPanel.waitFor({ state: 'visible' });
  await reviewPanel.locator('#stack-apply-button').waitFor({ state: 'visible' });
  const remoteReviewText = await reviewPanel.innerText();
  assert.match(remoteReviewText, /Active Device:\s*Office PC/, 'stack review names the Active Device before Apply');
  assert.doesNotMatch(remoteReviewText, /This PC/, 'stack review never names the previous device');
  await reviewPanel.getByRole('button', { name: 'Cancel' }).click();
  await reviewPanel.waitFor({ state: 'hidden' });

  // Remote Device: device removal confirmation names the Active Device.
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
  const manage = page.getByRole('dialog', { name: 'Manage Devices' });
  await manage.waitFor({ state: 'visible' });
  const remoteRow = manage.locator(`[data-device-row="${remoteId}"]`);
  await remoteRow.getByRole('button', { name: 'Remove' }).click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove Device' });
  await removeDialog.waitFor({ state: 'visible' });
  const removeText = await removeDialog.innerText();
  assert.match(removeText, /Active Device:\s*Office PC/, 'device removal confirmation names the Active Device');
  await removeDialog.getByRole('button', { name: 'Cancel' }).click();
  await removeDialog.waitFor({ state: 'hidden' });
});

test('container stop and remove confirmations name the Active Device and wait before acting', { timeout: 90000 }, async (t) => {
  const stack = await startStack(t, {
    remoteOptions: {
      containers: [
        { ID: 'r-running', Names: 'remote-web', Image: 'nginx:latest', State: 'running', Status: 'Up 1 hour', Ports: '', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: '' },
        { ID: 'r-stopped', Names: 'remote-db', Image: 'alpine:latest', State: 'exited', Status: 'Exited (0) 1 hour ago', Ports: '', Labels: '', CreatedAt: '2026-12-27 09:00:00 +0000 UTC', Command: '' },
      ],
    },
  });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page, requests } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });

  const noContainerRequest = (method, suffix) => assert.equal(
    requests.some((request) => request.method === method && request.path.endsWith(suffix)),
    false,
    `cancelling the confirmation must not send ${method} ${suffix}`,
  );

  await page.locator('#ct-list [data-ct-row-action="stop"][data-ct-id="c-running"]').click();
  const stopDialog = page.getByRole('dialog', { name: 'Stop container' });
  await stopDialog.waitFor({ state: 'visible' });
  assert.match(await stopDialog.innerText(), /Active Device:\s*This PC/, 'local stop confirmation names the Active Device');
  noContainerRequest('POST', '/api/containers/c-running/stop');
  await stopDialog.getByRole('button', { name: 'Cancel' }).click();
  await stopDialog.waitFor({ state: 'hidden' });
  noContainerRequest('POST', '/api/containers/c-running/stop');

  await page.locator('#ct-list [data-ct-row-action="remove"][data-ct-id="c-stopped"]').click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove container' });
  await removeDialog.waitFor({ state: 'visible' });
  assert.match(await removeDialog.innerText(), /Active Device:\s*This PC/, 'local remove confirmation names the Active Device');
  noContainerRequest('DELETE', '/api/containers/c-stopped');
  await removeDialog.getByRole('button', { name: 'Cancel' }).click();
  await removeDialog.waitFor({ state: 'hidden' });

  await page.locator('#ct-list').getByText('api-web').first().click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  await page.locator('#ct-detail-stop').click();
  await stopDialog.waitFor({ state: 'visible' });
  assert.match(await stopDialog.innerText(), /Active Device:\s*This PC/, 'local detail Stop confirmation names the Active Device');
  await stopDialog.getByRole('button', { name: 'Cancel' }).click();
  await stopDialog.waitFor({ state: 'hidden' });
  await page.locator('#ct-detail-delete').click();
  const deleteDialog = page.getByRole('dialog', { name: 'Delete container' });
  await deleteDialog.waitFor({ state: 'visible' });
  assert.match(await deleteDialog.innerText(), /Active Device:\s*This PC/, 'local detail Delete confirmation names the Active Device');
  await deleteDialog.getByRole('button', { name: 'Cancel' }).click();
  await deleteDialog.waitFor({ state: 'hidden' });
  noContainerRequest('POST', '/api/containers/c-running/stop');
  noContainerRequest('DELETE', '/api/containers/c-running');
  await page.locator('#ct-back').click();
  await page.locator('#ct-list-view').waitFor({ state: 'visible' });

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#ct-list').getByText('remote-web').first().waitFor({ state: 'visible' });

  await page.locator('#ct-list [data-ct-row-action="stop"][data-ct-id="r-running"]').click();
  await stopDialog.waitFor({ state: 'visible' });
  const remoteStopText = await stopDialog.innerText();
  assert.match(remoteStopText, /Active Device:\s*Office PC/, 'remote stop confirmation names the Remote Device');
  assert.doesNotMatch(remoteStopText, /This PC/, 'remote stop confirmation never names the previous device');
  await stopDialog.getByRole('button', { name: 'Cancel' }).click();
  await stopDialog.waitFor({ state: 'hidden' });
  noContainerRequest('POST', '/api/containers/r-running/stop');

  await page.locator('#ct-list [data-ct-row-action="remove"][data-ct-id="r-stopped"]').click();
  await removeDialog.waitFor({ state: 'visible' });
  const remoteRemoveText = await removeDialog.innerText();
  assert.match(remoteRemoveText, /Active Device:\s*Office PC/, 'remote remove confirmation names the Remote Device');
  assert.doesNotMatch(remoteRemoveText, /This PC/, 'remote remove confirmation never names the previous device');
  await removeDialog.getByRole('button', { name: 'Cancel' }).click();
  await removeDialog.waitFor({ state: 'hidden' });

  await page.locator('#ct-list').getByText('remote-web').first().click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  await page.locator('#ct-detail-stop').click();
  await stopDialog.waitFor({ state: 'visible' });
  assert.match(await stopDialog.innerText(), /Active Device:\s*Office PC/, 'remote detail Stop confirmation names the Remote Device');
  await stopDialog.getByRole('button', { name: 'Cancel' }).click();
  await stopDialog.waitFor({ state: 'hidden' });
  await page.locator('#ct-detail-delete').click();
  await deleteDialog.waitFor({ state: 'visible' });
  const remoteDetailDeleteText = await deleteDialog.innerText();
  assert.match(remoteDetailDeleteText, /Active Device:\s*Office PC/, 'remote detail Delete confirmation names the Remote Device');
  assert.doesNotMatch(remoteDetailDeleteText, /This PC/, 'remote detail Delete confirmation never names the previous device');
  await deleteDialog.getByRole('button', { name: 'Cancel' }).click();
  await deleteDialog.waitFor({ state: 'hidden' });
  noContainerRequest('DELETE', '/api/containers/r-stopped');
  noContainerRequest('POST', '/api/containers/r-running/stop');
  noContainerRequest('DELETE', '/api/containers/r-running');
});

test('image pull and recreate confirmations name the Active Device and direct recreate rejection shows the notice', { timeout: 90000 }, async (t) => {
  const requiredNotice = 'Not available on a Remote Device in this version';
  const stack = await startStack(t, {
    localOptions: {
      images: [
        { ID: 'sha256:spare', Repository: 'spare', Tag: 'latest', Size: '5MB', CreatedAt: '2026-12-27 10:00:00 +0000 UTC' },
        { ID: 'sha256:nginx', Repository: 'nginx', Tag: 'latest', Size: '161MB', CreatedAt: '2026-12-27 09:00:00 +0000 UTC' },
      ],
    },
  });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page, requests } = launched;
  await page.route((url) => url.pathname === '/api/images/recreate', (route) => route.fulfill({
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({ error: requiredNotice, code: 'device-local-only' }),
  }));

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  const nginxUpdate = page.locator('#im-list .im-row').filter({ hasText: 'nginx' }).locator('[data-im-update]').first();
  await nginxUpdate.waitFor({ state: 'visible' });

  await nginxUpdate.click();
  const updateDialog = page.getByRole('dialog', { name: 'Update image' });
  await updateDialog.waitFor({ state: 'visible' });
  assert.match(await updateDialog.innerText(), /Active Device:\s*This PC/, 'pull confirmation names the Active Device');
  assert.equal(requests.some((request) => request.path === '/api/images/pull'), false, 'cancelling the pull confirmation must not pull the image');
  await updateDialog.getByRole('button', { name: 'Cancel' }).click();
  await updateDialog.waitFor({ state: 'hidden' });

  await nginxUpdate.click();
  await updateDialog.waitFor({ state: 'visible' });
  await updateDialog.getByRole('button', { name: 'Update' }).click();
  const recreateDialog = page.getByRole('dialog', { name: 'Recreate containers?' });
  await recreateDialog.waitFor({ state: 'visible', timeout: 15000 });
  assert.match(await recreateDialog.innerText(), /Active Device:\s*This PC/, 'recreate confirmation names the Active Device');
  await recreateDialog.getByRole('button', { name: 'Recreate' }).click();
  const unavailableDialog = page.getByRole('dialog', { name: 'Recreate unavailable' });
  await unavailableDialog.waitFor({ state: 'visible', timeout: 15000 });
  assert.match(await unavailableDialog.innerText(), new RegExp(requiredNotice), 'a direct recreate rejection displays the structured notice');
  await unavailableDialog.getByRole('button', { name: 'OK' }).click();
  await unavailableDialog.waitFor({ state: 'hidden' });
});

test('a Remote Device never presents device-local data read from the Console PC', { timeout: 90000 }, async (t) => {
  const requiredNotice = 'Not available on a Remote Device in this version';
  const statsSentinel = 'LOCAL-PC-RUNTIME-STATS-4821';
  const endpointSentinel = 'http://LOCAL-PC-HOST:8096';
  const stack = await startStack(t, {
    localOptions: {
      images: [
        { ID: 'sha256:local-only', Repository: 'local-only-image', Tag: 'latest', Size: '4MB', CreatedAt: '2026-12-27 10:00:00 +0000 UTC' },
      ],
    },
    remoteOptions: {
      containers: [
        { ID: 'r-running', Names: 'remote-web', Image: 'remote-img:latest', State: 'running', Status: 'Up 1 hour', Ports: '', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: '' },
      ],
      images: [
        { ID: 'sha256:remote-only', Repository: 'remote-only-image', Tag: 'latest', Size: '6MB', CreatedAt: '2026-12-27 10:00:00 +0000 UTC' },
      ],
    },
  });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;
  const deviceLocalRejection = async (route) => {
    const device = route.request().headers()['x-wincontainer-device'];
    if (device === 'local') {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/runtime-stats') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stats: statsSentinel }) });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ available: true, ports: [8096], allowLocalNetworkAccess: true, endpoints: [endpointSentinel] }),
        });
      }
      return;
    }
    await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: requiredNotice, code: 'device-local-only' }) });
  };
  await page.route((url) => url.pathname === '/api/runtime-stats' || url.pathname.endsWith('/access-info'), deviceLocalRejection);

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#view-containers.active').waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#ct-runtime-stats').filter({ hasText: statsSentinel }).waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  await page.locator('#ct-access-status').filter({ hasText: 'Local-network access enabled' }).waitFor({ state: 'visible' });
  await page.locator('#ct-access-endpoints').filter({ hasText: endpointSentinel }).waitFor({ state: 'visible' });

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC.*Connected/ }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#view-containers.active').waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('remote-web').first().waitFor({ state: 'visible' });

  assert.equal((await page.locator('#ct-runtime-stats').innerText()).trim(), 'Stats unavailable', 'Remote Device must not show Console PC runtime statistics');
  assert.equal((await page.locator('#ct-stats-device-local-notice').innerText()).trim(), requiredNotice);
  let visibleText = await page.locator('body').innerText();
  assert.doesNotMatch(visibleText, new RegExp(statsSentinel), 'local runtime statistics must be cleared when switching to a Remote Device');
  assert.doesNotMatch(visibleText, /api-web/, 'Local Device containers must not appear on a Remote Device');
  assert.doesNotMatch(visibleText, new RegExp(endpointSentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'local endpoints must be cleared when switching to a Remote Device');

  await page.locator('#ct-list').getByText('remote-web').first().click();
  await page.locator('#ct-detail-view').waitFor({ state: 'visible' });
  assert.equal((await page.locator('#ct-access-device-local-notice').innerText()).trim(), requiredNotice);
  assert.equal((await page.locator('#ct-access-endpoints').innerText()).trim(), '', 'Remote Device must not present Console PC LAN endpoints');
  visibleText = await page.locator('body').innerText();
  assert.doesNotMatch(visibleText, new RegExp(statsSentinel));
  assert.doesNotMatch(visibleText, /Local-network access enabled/, 'Remote Device must not present Console PC access state');
  assert.doesNotMatch(visibleText, new RegExp(endpointSentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  await page.locator('.nav-item[data-view="images"]').click();
  await page.locator('#view-images.active').waitFor({ state: 'visible' });
  await page.locator('#im-list').getByText('remote-only-image').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#im-list').getByText('local-only-image').count(), 0, 'Remote Device must not list Local Device images');

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /This PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*This PC.*Connected/ }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="containers"]').click();
  await page.locator('#view-containers.active').waitFor({ state: 'visible' });
  await page.locator('#ct-list').getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#ct-runtime-stats').filter({ hasText: statsSentinel }).waitFor({ state: 'visible' });
});

test('Add Windows Device validates inputs, surfaces pairing and connection failures without partial saves, and pairs while Wincontainer is not running', { timeout: 60000 }, async (t) => {
  const newId = '33333333-3333-4333-8333-333333333333';
  const stack = await startStack(t, { gatewayOptions: { probes: { [newId]: { state: 'wincontainer-not-running', omitVersion: true } } } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
  const manage = page.getByRole('dialog', { name: 'Manage Devices' });
  await manage.waitFor({ state: 'visible' });
  await manage.getByRole('button', { name: 'Add Windows Device' }).click();
  const formDialog = page.getByRole('dialog', { name: 'Add Windows Device' });
  await formDialog.waitFor({ state: 'visible' });
  const alert = formDialog.getByRole('alert');
  const addRequests = () => stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === '/api/devices');
  const testRequests = () => stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === `/api/devices/${newId}/test`);

  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /Display name is required/ }).waitFor({ state: 'visible' });
  await formDialog.getByLabel('Display name').fill('Lab PC');
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /Host or IP address is required/ }).waitFor({ state: 'visible' });
  await formDialog.getByLabel('Host or IP address').fill('10.0.0.25');
  await formDialog.getByLabel('Port').fill('70000');
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /Port must be between 1 and 65535/ }).waitFor({ state: 'visible' });
  await formDialog.getByLabel('Port').fill('5443');
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /Pairing code is required/ }).waitFor({ state: 'visible' });
  await formDialog.getByLabel('Pairing code').fill('ABCD2345');
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /Fingerprint is required/ }).waitFor({ state: 'visible' });
  await formDialog.getByLabel('Fingerprint').fill('not-a-fingerprint');
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /Fingerprint must be 32 hex characters/ }).waitFor({ state: 'visible' });
  assert.equal(addRequests().length, 0, 'client-side validation never calls the Gateway');

  await formDialog.getByLabel('Fingerprint').fill('00112233445566778899AABBCCDDEEFF');
  stack.gateway.failNext('POST', '/api/devices', 400, { error: 'The pairing code is invalid.', code: 'invalid-pairing-code' });
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /pairing code is invalid/ }).waitFor({ state: 'visible' });
  assert.equal(await formDialog.isVisible(), true, 'invalid pairing code keeps the Add dialog open');
  assert.equal(stack.gateway.devices.length, 2, 'invalid pairing code leaves no partial device');

  stack.gateway.failNext('POST', '/api/devices', 502, { error: 'The Windows Device could not be reached.', code: 'device-offline' });
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /could not be reached/ }).waitFor({ state: 'visible' });
  assert.equal(await formDialog.isVisible(), true, 'connection failure keeps the Add dialog open');
  assert.equal(stack.gateway.devices.length, 2, 'connection failure leaves no partial device');

  stack.gateway.failNext('POST', '/api/devices', 409, { error: 'The pairing code has expired.', code: 'pairing-code-expired' });
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await alert.filter({ hasText: /pairing code has expired/ }).waitFor({ state: 'visible' });
  assert.equal(await formDialog.isVisible(), true, 'expired pairing code keeps the Add dialog open');
  assert.equal(stack.gateway.devices.length, 2, 'expired pairing code leaves no partial device');
  assert.equal(testRequests().length, 0, 'failed adds never probe a new device');

  stack.gateway.setNextPairDeviceId(newId);
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await formDialog.waitFor({ state: 'hidden' });
  const row = manage.locator(`[data-device-row="${newId}"]`);
  await row.waitFor({ state: 'visible' });
  await row.getByText('Wincontainer not running').waitFor({ state: 'visible' });
  const rowText = await row.innerText();
  assert.match(rowText, /Lab PC/);
  assert.match(rowText, /10\.0\.0\.25:5443/);
  assert.match(rowText, /Remote Device/);
  assert.doesNotMatch(rowText, /Wincontainer \d+\.\d+/, 'no version is shown when Wincontainer is not running');
  assert.doesNotMatch(rowText, /\d+ containers?/, 'no container count is shown when Wincontainer is not running');
  assert.equal(addRequests().length, 4, 'three failed attempts and one successful pair request');

  assert.equal(await page.locator('#device-pairing-code').inputValue(), '', 'pairing code is cleared from the closed form');
  assert.equal(await page.locator('#device-fingerprint').inputValue(), '', 'fingerprint is cleared from the closed form');
  const browserState = await page.evaluate(() => ({
    local: Object.entries({ ...localStorage }),
    session: Object.entries({ ...sessionStorage }),
    cookie: document.cookie,
    pageText: document.body.innerText,
    html: document.documentElement.innerHTML,
  }));
  const storage = JSON.stringify({ local: browserState.local, session: browserState.session, cookie: browserState.cookie });
  assert.doesNotMatch(storage, /ABCD2345|00112233445566778899AABBCCDDEEFF|deviceToken|device-token|secret/i);
  assert.doesNotMatch(browserState.pageText, /ABCD2345|00112233445566778899AABBCCDDEEFF/);
  assert.doesNotMatch(browserState.html, /ABCD2345|00112233445566778899AABBCCDDEEFF/);
  assert.equal(browserState.cookie, '', 'no secret is stored in cookies');
});

test('device management actions report Console Gateway unavailability explicitly', { timeout: 60000 }, async (t) => {
  const stack = await startStack(t);
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;
  const gatewayMessage = 'Console Gateway unavailable — remote devices and device management are unavailable. Local Device remains available.';
  const remoteId = stack.gateway.defaultRemoteId;
  const gatewayError = { error: 'The Console Gateway is not available', code: 'console-gateway-unavailable' };
  const openManage = async () => {
    await page.locator('#device-switcher-button').click();
    await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
    const dialog = page.getByRole('dialog', { name: 'Manage Devices' });
    await dialog.waitFor({ state: 'visible' });
    await dialog.locator(`[data-device-row="${remoteId}"]`).waitFor({ state: 'visible' });
    return dialog;
  };
  const reloadReady = async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#switcher-menu-state')?.textContent === '2 devices');
  };

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#switcher-menu-state')?.textContent === '2 devices');
  let manage = await openManage();

  await manage.getByRole('button', { name: 'Add Windows Device' }).click();
  const formDialog = page.getByRole('dialog', { name: 'Add Windows Device' });
  await formDialog.waitFor({ state: 'visible' });
  await formDialog.getByLabel('Display name').fill('Down PC');
  await formDialog.getByLabel('Host or IP address').fill('10.0.0.40');
  await formDialog.getByLabel('Pairing code').fill('PQRS6789');
  await formDialog.getByLabel('Fingerprint').fill('11112222333344445555666677778888');
  stack.gateway.failNext('POST', '/api/devices', 503, gatewayError);
  await formDialog.getByRole('button', { name: 'Add Device' }).click();
  await formDialog.getByRole('alert').filter({ hasText: gatewayMessage }).waitFor({ state: 'visible' });
  assert.equal(stack.gateway.devices.length, 2, 'gateway failure does not partially save an added device');
  await formDialog.getByRole('button', { name: 'Cancel' }).click();
  await formDialog.waitFor({ state: 'hidden' });
  await manage.locator('#manage-gateway-note').filter({ hasText: gatewayMessage }).waitFor({ state: 'visible' });

  await reloadReady();
  manage = await openManage();
  const remoteRow = manage.locator(`[data-device-row="${remoteId}"]`);
  stack.gateway.failNext('POST', `/api/devices/${remoteId}/test`, 503, gatewayError);
  await remoteRow.getByRole('button', { name: 'Test Connection' }).click();
  await remoteRow.getByText(gatewayMessage).waitFor({ state: 'visible' });
  assert.match(await remoteRow.innerText(), /Gateway unavailable/);
  await manage.locator('#manage-gateway-note').filter({ hasText: gatewayMessage }).waitFor({ state: 'visible' });

  await reloadReady();
  manage = await openManage();
  await manage.locator(`[data-device-row="${remoteId}"]`).getByRole('button', { name: 'Edit' }).click();
  const editDialog = page.getByRole('dialog', { name: 'Edit Device' });
  await editDialog.waitFor({ state: 'visible' });
  await editDialog.getByLabel('Display name').fill('Renamed while down');
  stack.gateway.failNext('PUT', `/api/devices/${remoteId}`, 503, gatewayError);
  await editDialog.getByRole('button', { name: 'Save Changes' }).click();
  await editDialog.getByRole('alert').filter({ hasText: gatewayMessage }).waitFor({ state: 'visible' });
  assert.equal(stack.gateway.devices.find((device) => device.id === remoteId).displayName, 'Office PC', 'failed edit keeps the stored device name');
  await editDialog.getByRole('button', { name: 'Cancel' }).click();
  await editDialog.waitFor({ state: 'hidden' });
  await manage.locator('#manage-gateway-note').filter({ hasText: gatewayMessage }).waitFor({ state: 'visible' });

  await reloadReady();
  manage = await openManage();
  await manage.locator(`[data-device-row="${remoteId}"]`).getByRole('button', { name: 'Remove' }).click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove Device' });
  await removeDialog.waitFor({ state: 'visible' });
  stack.gateway.failNext('DELETE', `/api/devices/${remoteId}`, 503, gatewayError);
  await removeDialog.getByRole('button', { name: 'Remove Device' }).click();
  await removeDialog.locator('#device-remove-error').filter({ hasText: gatewayMessage }).waitFor({ state: 'visible' });
  assert.equal(stack.gateway.devices.some((device) => device.id === remoteId), true, 'failed removal keeps the device');
  await removeDialog.getByRole('button', { name: 'Cancel' }).click();
  await removeDialog.waitFor({ state: 'hidden' });
});

test('removing the active remote device falls back to the Local Device and forgets only the local record', { timeout: 90000 }, async (t) => {
  const remoteContainers = [
    { ID: 'remote-running', Names: 'remote-web', Image: 'nginx:latest', State: 'running', Status: 'Up 1 hour', Ports: '', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: 'nginx' },
  ];
  const stack = await startStack(t, { remoteOptions: { containers: remoteContainers } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;
  const remoteId = stack.gateway.defaultRemoteId;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  await page.getByText('remote-web').first().waitFor({ state: 'visible' });

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
  const manage = page.getByRole('dialog', { name: 'Manage Devices' });
  await manage.waitFor({ state: 'visible' });
  const row = manage.locator(`[data-device-row="${remoteId}"]`);
  const dataPlaneBeforeRemove = stack.gateway.requests.filter((request) => request.path.startsWith('/d/')).length;
  const remoteStubBeforeRemove = stack.remoteStub.requests.length;

  await row.getByRole('button', { name: 'Remove' }).click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove Device' });
  await removeDialog.waitFor({ state: 'visible' });
  assert.match(await removeDialog.innerText(), /Only the local device record and credentials are removed/i);
  assert.match(await removeDialog.innerText(), /Windows Device itself is not changed/i);
  await removeDialog.getByRole('button', { name: 'Remove Device' }).click();
  await removeDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText('remote-web').count(), 0, 'fallback Local Device must not show removed remote data');
  assert.equal(stack.gateway.activeDeviceId, 'local', 'Gateway active device falls back to local');
  assert.equal(stack.gateway.devices.some((device) => device.id === remoteId), false, 'remote device is removed from the registry');
  assert.equal(stack.gateway.requests.filter((request) => request.method === 'DELETE' && request.path === `/api/devices/${remoteId}`).length, 1, 'remove confirms once');
  assert.equal(stack.gateway.requests.filter((request) => request.path.startsWith('/d/')).length, dataPlaneBeforeRemove, 'remove makes no data-plane request');
  assert.equal(stack.remoteStub.requests.length, remoteStubBeforeRemove, 'remove does not contact the removed Windows Device');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Active Device.*This PC/ }).waitFor({ state: 'visible' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText('remote-web').count(), 0);
});

test('Diagnostics and device details explicitly label Gateway, Wincontainer, and WSLC versions for Local and Remote Devices', { timeout: 90000 }, async (t) => {
  const remoteId = '11111111-1111-4111-8111-111111111111';
  const stack = await startStack(t);
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });
  const switcher = page.locator('#device-switcher-button');
  const localSwitcherText = await switcher.innerText();
  assert.match(localSwitcherText, /Wincontainer version WinContainers WSLC/);
  assert.match(localSwitcherText, /WSLC version wslc 2\.9\.4\.0/);
  assert.equal(await page.locator('#runtime-version').innerText(), 'Wincontainer version WinContainers WSLC · WSLC version wslc 2.9.4.0');

  const localDiagnostics = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/diagnostics' && response.status() === 200);
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await localDiagnostics;
  const endpoints = page.locator('#diagnostics-endpoints');
  await endpoints.locator('.endpoint-row').filter({ hasText: 'Gateway version' }).waitFor({ state: 'visible' });
  const localEndpoints = await endpoints.innerText();
  assert.match(localEndpoints, /Gateway version\s+3\.1\.4/);
  assert.match(localEndpoints, /Wincontainer version\s+WinContainers WSLC/);
  assert.match(localEndpoints, /WSLC version\s+wslc 2\.9\.4\.0/);

  await switcher.click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  const remoteDiagnostics = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/diagnostics' && response.status() === 200 && response.request().headers()['x-wincontainer-device'] === remoteId);
  await page.locator('.nav-item[data-view="overview"]').click();
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await remoteDiagnostics;
  await endpoints.locator('.endpoint-row').filter({ hasText: 'Gateway version' }).waitFor({ state: 'visible' });
  const remoteEndpoints = await endpoints.innerText();
  assert.match(remoteEndpoints, /Gateway version\s+3\.1\.4/);
  assert.match(remoteEndpoints, /Wincontainer version\s+WinContainers WSLC/);
  assert.match(remoteEndpoints, /WSLC version\s+wslc 2\.9\.4\.0/);

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
  const manage = page.getByRole('dialog', { name: 'Manage Devices' });
  await manage.waitFor({ state: 'visible' });
  const row = manage.locator(`[data-device-row="${remoteId}"]`);
  await row.getByRole('button', { name: 'Test Connection' }).click();
  await row.getByText(/Gateway version 3\.1\.4/).waitFor({ state: 'visible' });
  const rowText = await row.innerText();
  assert.match(rowText, /Gateway version 3\.1\.4/);
  assert.match(rowText, /Wincontainer version 1\.0\.0/);
  assert.match(rowText, /WSLC version wslc 2\.9\.4\.0/);
});

test('Missing Gateway version and legacy probe shapes display Unknown with explicit labels', { timeout: 90000 }, async (t) => {
  const remoteId = '11111111-1111-4111-8111-111111111111';
  const stack = await startStack(t, {
    remoteOptions: { appVersion: '' },
    gatewayOptions: {
      gatewayVersion: null,
      probes: { [remoteId]: { legacyProbe: true } },
    },
  });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });
  const diagnosticsResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/diagnostics' && response.status() === 200);
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await diagnosticsResponse;
  const endpoints = page.locator('#diagnostics-endpoints');
  await endpoints.locator('.endpoint-row').filter({ hasText: 'Gateway version' }).waitFor({ state: 'visible' });
  const localEndpoints = await endpoints.innerText();
  assert.match(localEndpoints, /Gateway version\s+Unknown/);
  assert.match(localEndpoints, /Wincontainer version\s+WinContainers WSLC/);
  assert.match(localEndpoints, /WSLC version\s+wslc 2\.9\.4\.0/);

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitemradio', { name: /Office PC/ }).click();
  await page.getByRole('button', { name: /Active Device.*Office PC/ }).waitFor({ state: 'visible' });
  const remoteDiagnostics = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/diagnostics' && response.status() === 200 && response.request().headers()['x-wincontainer-device'] === remoteId);
  await page.locator('.nav-item[data-view="overview"]').click();
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await remoteDiagnostics;
  await endpoints.locator('.endpoint-row').filter({ hasText: 'Gateway version' }).waitFor({ state: 'visible' });
  const remoteEndpoints = await endpoints.innerText();
  assert.match(remoteEndpoints, /Gateway version\s+Unknown/);
  assert.match(remoteEndpoints, /Wincontainer version\s+Unknown/);
  assert.match(remoteEndpoints, /WSLC version\s+wslc 2\.9\.4\.0/);

  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
  const manage = page.getByRole('dialog', { name: 'Manage Devices' });
  await manage.waitFor({ state: 'visible' });
  const row = manage.locator(`[data-device-row="${remoteId}"]`);
  await row.getByRole('button', { name: 'Test Connection' }).click();
  await row.getByText(/WSLC version 1\.0\.0/).waitFor({ state: 'visible' });
  const rowText = await row.innerText();
  assert.match(rowText, /Gateway version Unknown/);
  assert.match(rowText, /Wincontainer version Unknown/);
  assert.match(rowText, /WSLC version 1\.0\.0/);
  assert.doesNotMatch(rowText, /Wincontainer version 1\.0\.0/, 'legacy WSLC value must not be relabeled as Wincontainer version');
});

test('Manage Devices lists remote states and Test Connection explains each failure state', { timeout: 60000 }, async (t) => {
  const remoteId = '11111111-1111-4111-8111-111111111111';
  const stack = await startStack(t, { gatewayOptions: { probes: { [remoteId]: { state: 'pairing-revoked', omitVersion: true } } } });
  const launched = await launchPage(stack.consoleServer.baseUrl);
  stack.setBrowser(launched.browser);
  const { page } = launched;
  const testRequests = () => stack.gateway.requests.filter((request) => request.method === 'POST' && request.path === `/api/devices/${remoteId}/test`);

  await page.goto(stack.consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByText('api-web').first().waitFor({ state: 'visible' });
  await page.locator('#device-switcher-button').click();
  await page.getByRole('menuitem', { name: 'Manage Devices' }).click();
  const manage = page.getByRole('dialog', { name: 'Manage Devices' });
  await manage.waitFor({ state: 'visible' });
  const localRow = manage.locator('[data-device-row="local"]');
  assert.match(await localRow.innerText(), /Local Device · Connected · Wincontainer version WinContainers WSLC · WSLC version wslc 2\.9\.4\.0 · 2 containers · Active Device/);
  assert.equal(await localRow.getByRole('button').count(), 0, 'Local Device has no edit, test, or remove actions');
  const row = manage.locator(`[data-device-row="${remoteId}"]`);
  await row.getByText('Pairing revoked').waitFor({ state: 'visible' });
  assert.match(await row.innerText(), /pairing is no longer valid/i);

  const scenarios = [
    { state: 'wincontainer-not-running', label: 'Wincontainer not running', explanation: /Wincontainer is not running/i },
    { state: 'identity-changed', label: 'Identity changed', explanation: /certificate key does not match the pinned key/i },
    { state: 'incompatible-companion', label: 'Incompatible companion', explanation: /Companion Agent version is not compatible/i },
    { state: 'device-offline', label: 'Offline', explanation: /Remote Device could not be reached/i },
    { state: 'pairing-revoked', label: 'Pairing revoked', explanation: /pairing is no longer valid/i },
  ];
  const before = testRequests().length;
  for (const scenario of scenarios) {
    stack.gateway.setProbe(remoteId, { state: scenario.state, omitVersion: true });
    await row.getByRole('button', { name: 'Test Connection' }).click();
    await row.getByText(scenario.label).waitFor({ state: 'visible' });
    const rowText = await row.innerText();
    assert.match(rowText, scenario.explanation, `Test Connection for ${scenario.state} includes an explanation`);
    assert.doesNotMatch(rowText, /Wincontainer \d+\.\d+|\d+ containers?/, `failure state ${scenario.state} shows no version or count`);
  }
  assert.equal(testRequests().length, before + scenarios.length, 'Test Connection probes once per click');
});
