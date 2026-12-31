import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { buildConsole, startConsole, getFreePort, apiRequest } from './support.mjs';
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
      requests.push({ method: request.method(), path: url.pathname, headers: request.headers(), postData: request.postData() });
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

async function openTemplatesView(page) {
  const catalogResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates');
  await page.locator('.nav-item[data-view="templates"]').click();
  assert.equal((await catalogResponse).status(), 200);
  await page.locator('#template-grid .template-card').first().waitFor({ state: 'visible' });
}

async function selectTemplate(page, templateId) {
  const detailResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/detail' && new URL(response.url()).searchParams.get('id') === templateId);
  await page.locator(`[data-tpl-select="${templateId}"]`).first().click();
  assert.equal((await detailResponse).status(), 200);
}

function trackPageErrors(page) {
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !/fonts\.googleapis|fonts\.gstatic|ERR_FAILED|favicon/i.test(message.text())) consoleErrors.push(message.text());
  });
  return { pageErrors, consoleErrors };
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

test('Output log displays, pops out, reattaches, and clears live Wincontainer output', { timeout: 60000 }, async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${await getFreePort()}`,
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

  const outputResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/output' && response.request().method() === 'GET');
  await page.locator('.nav-item[data-view="output"]').click();
  assert.equal((await outputResponse).status(), 200);
  await page.locator('#output-log').getByText('Runtime log entry').waitFor({ state: 'visible' });
  await page.locator('#output-log').getByText('Warning', { exact: true }).waitFor({ state: 'visible' });
  assert.equal((await page.locator('#output-device').innerText()).trim(), 'This PC');

  const popupPromise = page.waitForEvent('popup');
  await page.locator('#output-popout').click();
  const popup = await popupPromise;
  await popup.locator('#output-popout-log').getByText('Runtime log entry').waitFor({ state: 'visible' });
  await page.locator('#output-reattach').waitFor({ state: 'visible' });
  const popupClosePromise = popup.waitForEvent('close');
  await page.locator('#output-reattach').click();
  await popupClosePromise;
  await page.locator('#output-reattach').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#output-log').getByText('Runtime log entry').isVisible(), true);

  const clearResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/output' && response.request().method() === 'DELETE');
  await page.locator('#output-clear').click();
  assert.equal((await clearResponse).status(), 200);
  assert.equal(await page.locator('#output-log').getByText('No output yet.').isVisible(), true);
  assertDeviceHeaders(requests.filter((request) => request.path === '/api/output'));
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

  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await page.locator('#view-diagnostics.active').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#startup-task-state')?.textContent.trim() === 'Unknown');
  assert.ok(await page.locator('#startup-task-install').isDisabled(), 'Fixture Mode must keep Gateway startup task installation disabled');
  assert.match(await page.locator('#startup-task-message').innerText(), /Fixture Mode/i);
  assert.match(await page.locator('#remote-update-devices').innerText(), /Fixture Mode does not run remote Agent updates/i);
  assert.equal(await page.locator('#remote-update-devices button, #remote-update-devices input').count(), 0, 'Fixture Mode must not render remote update controls');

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

test('Templates view renders live summaries, searches, and loads normalized template detail and install metadata', { timeout: 60000 }, async (t) => {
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
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !/fonts\.googleapis|fonts\.gstatic|ERR_FAILED|favicon/i.test(message.text())) consoleErrors.push(message.text());
  });

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });

  const catalogResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates');
  await page.locator('.nav-item[data-view="templates"]').click();
  assert.equal((await catalogResponse).status(), 200);
  await page.locator('#template-grid .template-card').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#template-grid .template-card').count(), 3);
  assert.equal((await page.locator('#template-count').innerText()).trim(), '3 of 3 templates');

  const initialGridText = await page.locator('#template-grid').innerText();
  assert.doesNotMatch(initialGridText, /No versioned installable definition was found/);
  const mysqlCard = page.locator('[data-tpl-select="mysql"]');
  await mysqlCard.getByText('Compose-only', { exact: true }).waitFor({ state: 'visible' });
  const gridText = await page.locator('#template-grid').innerText();
  assert.match(gridText, /Demo/);
  assert.match(gridText, /Postgres/);
  assert.match(gridText, /MySQL/);
  assert.match(gridText, /Guided setup/);
  assert.match(gridText, /Compose-only/);
  assert.doesNotMatch(gridText, /Not installable/);
  assert.match(gridText, /Unknown/);

  await page.locator('#template-search').fill('postgres');
  assert.equal(await page.locator('#template-grid .template-card').count(), 1);
  assert.equal((await page.locator('#template-count').innerText()).trim(), '1 of 3 templates');
  await page.locator('#template-search').fill('');
  await page.locator('#template-category').selectOption('database');
  assert.equal(await page.locator('#template-grid .template-card').count(), 2);
  await page.locator('#template-category').selectOption('All');
  assert.equal(await page.locator('#template-grid .template-card').count(), 3);

  const refreshResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates');
  await page.locator('#templates-refresh').click();
  assert.equal((await refreshResponse).status(), 200);
  await page.locator('#template-grid .template-card').first().waitFor({ state: 'visible' });

  const demoDetailResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/detail' && new URL(response.url()).searchParams.get('id') === 'demo');
  await page.locator('[data-tpl-select="demo"]').first().click();
  assert.equal((await demoDetailResponse).status(), 200);
  await page.locator('#template-detail').getByRole('heading', { name: 'Install definition', exact: true }).waitFor({ state: 'visible' });
  const demoDetail = await page.locator('#template-detail').innerText();
  assert.match(demoDetail, /Demo/);
  assert.match(demoDetail, /Pinned image/);
  assert.match(demoDetail, /nginx:latest@sha256:a{64}/);
  assert.match(demoDetail, /Service web/);
  assert.match(demoDetail, /container demo-web/);
  assert.match(demoDetail, /80\/tcp/);
  assert.match(demoDetail, /container_name/);
  assert.match(demoDetail, /default demo-web/);
  assert.match(demoDetail, /18080/);
  assert.match(demoDetail, /Readiness http/);
  assert.match(demoDetail, /port 80/);
  assert.match(demoDetail, /path \//);
  assert.match(demoDetail, /expected 200/);
  assert.match(demoDetail, /http:\/\/localhost:18080/);
  assert.match(demoDetail, /Review the install parameters before starting/);
  assert.match(demoDetail, /https:\/\/example\.test\/demo\/docs/);
  assert.equal(await page.locator('#template-detail [data-tpl-create], #template-detail [data-tpl-pull], #template-detail [data-tpl-create-all]').count(), 0);
  assert.equal(await page.locator('#template-detail #tpl-compose-deploy-button, #template-detail [data-tpl-compose-deploy]').count(), 0, 'installable templates keep the guided deploy flow and must not offer the Compose bridge');
  const demoDeploy = page.locator('#template-deploy');
  await demoDeploy.getByRole('heading', { name: 'Deploy template', exact: true }).waitFor({ state: 'visible' });
  assert.doesNotMatch(await demoDeploy.innerText(), /Fixture mode is read-only/);
  const demoNameInput = demoDeploy.locator('[data-tpl-param="container_name"]');
  assert.equal(await demoNameInput.inputValue(), 'demo-web');
  assert.equal(await demoNameInput.evaluate((el) => { new RegExp(el.pattern, 'v'); return el.checkValidity(); }), true);
  await demoNameInput.fill('-invalid');
  assert.equal(await demoNameInput.evaluate((el) => el.validity.patternMismatch), true, 'browser pattern validation must reject an invalid container name');
  await demoNameInput.fill('demo-web');
  assert.equal(await demoDeploy.locator('[data-tpl-param="port"]').inputValue(), '18080');
  const demoPreviewButton = demoDeploy.locator('[data-tpl-preview-submit]');
  assert.equal((await demoPreviewButton.innerText()).trim(), 'Preview installation');
  assert.equal(await demoPreviewButton.isEnabled(), true);
  assert.equal(await demoDeploy.locator('#tpl-preview-result').count(), 0);
  assert.equal(await demoDeploy.locator('[data-tpl-secret]').count(), 0);

  await page.locator('#template-show-all').click();
  await page.locator('[data-tpl-select="postgres"]').waitFor({ state: 'visible' });
  const postgresDetailResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/detail' && new URL(response.url()).searchParams.get('id') === 'postgres');
  await page.locator('[data-tpl-select="postgres"]').first().click();
  assert.equal((await postgresDetailResponse).status(), 200);
  await page.locator('#template-detail').getByText('POSTGRES_PASSWORD', { exact: true }).waitFor({ state: 'visible' });
  const postgresDetail = await page.locator('#template-detail').innerText();
  assert.match(postgresDetail, /postgres:17@sha256:b{64}/);
  assert.match(postgresDetail, /postgres-data → \/var\/lib\/postgresql\/data/);
  assert.match(postgresDetail, /Required secrets/);
  assert.match(postgresDetail, /POSTGRES_PASSWORD/);
  assert.match(postgresDetail, /Readiness tcp/);
  assert.match(postgresDetail, /port 5432/);
  assert.match(postgresDetail, /Set POSTGRES_PASSWORD before starting/);
  const postgresDeploy = page.locator('#template-deploy');
  await postgresDeploy.getByRole('heading', { name: 'Deploy template', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await postgresDeploy.locator('#tpl-preview-form').count(), 1);
  assert.equal(await postgresDeploy.locator('[data-tpl-secret]').count(), 0, 'secret fields are only requested after a preview');
  assert.match(await postgresDeploy.innerText(), /Nothing is installed until you explicitly approve/);
  assert.equal(await page.locator('#template-detail #tpl-compose-deploy-button, #template-detail [data-tpl-compose-deploy]').count(), 0, 'installable templates must not offer the Compose bridge');

  await page.locator('#template-show-all').click();
  await page.locator('[data-tpl-select="mysql"]').waitFor({ state: 'visible' });
  const mysqlDetailResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/detail' && new URL(response.url()).searchParams.get('id') === 'mysql');
  await page.locator('[data-tpl-select="mysql"]').first().click();
  assert.equal((await mysqlDetailResponse).status(), 200);
  await page.locator('#template-detail').getByText('Not installable').first().waitFor({ state: 'visible' });
  const mysqlDetail = await page.locator('#template-detail').innerText();
  assert.match(mysqlDetail, /Installability/i);
  assert.match(mysqlDetail, /No versioned installable definition was found for this template/);
  assert.equal(await page.locator('#template-detail').getByRole('heading', { name: 'Install definition', exact: true }).count(), 0);
  assert.doesNotMatch(mysqlDetail, /Pinned image/i);
  assert.equal(await page.locator('#template-deploy').count(), 0, 'templates without an install definition must not render deploy controls');
  const composeBridgeButton = page.locator('#tpl-compose-deploy-button');
  await composeBridgeButton.waitFor({ state: 'visible' });
  assert.equal(await composeBridgeButton.getAttribute('data-tpl-compose-deploy'), 'mysql');
  assert.match(mysqlDetail, /Compose deployment/i);
  assert.equal(await page.locator('#tpl-compose-status').count(), 1);

  const detailCalls = stub.mcpCalls.filter((call) => call.name === 'get_template').map((call) => call.args?.templateId);
  assert.deepEqual(detailCalls, ['demo', 'postgres', 'mysql']);
  assert.ok(requests.some((request) => request.path === '/api/templates/detail'));
  assert.ok(requests.some((request) => request.path === '/api/templates'));
  assertDeviceHeaders(requests.filter((request) => !request.path.startsWith('/api/devices')));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

test('template details distinguish verified missing Compose from an unverified catalog', { timeout: 90000 }, async (t) => {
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

  let catalogMode = 'verified-empty';
  const launched = await launchPage(consoleServer.baseUrl, []);
  browser = launched.browser;
  const { page } = launched;
  const { pageErrors, consoleErrors } = trackPageErrors(page);
  await page.route('**/api/templates/compose/catalog', async (route) => {
    if (catalogMode === 'unverified') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ catalog: { verified: false }, templateIds: [] }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ catalog: { verified: true }, templateIds: [] }),
    });
  });

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await openTemplatesView(page);
  await page.locator('[data-tpl-select="mysql"]').getByText('No deployment method', { exact: true }).waitFor({ state: 'visible' });
  await selectTemplate(page, 'mysql');
  const detail = page.locator('#template-detail');
  await detail.getByText('No versioned installable definition was found for this template').waitFor({ state: 'visible' });
  assert.match(await detail.innerText(), /pinned catalog is verified/);
  assert.equal(await page.locator('#tpl-compose-deploy-button').count(), 0);

  catalogMode = 'unverified';
  await page.locator('#templates-refresh').click();
  await detail.getByText('Compose availability is unknown', { exact: false }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('#tpl-compose-deploy-button').count(), 0);
  assert.match(await detail.innerText(), /No versioned installable definition was found for this template/);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

test('Compose bridge imports a not-installable template into Stacks review without applying until the user approves', { timeout: 90000 }, async (t) => {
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
  const { pageErrors, consoleErrors } = trackPageErrors(page);

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await openTemplatesView(page);
  await selectTemplate(page, 'mysql');
  await page.locator('#template-detail').getByText('Not installable').first().waitFor({ state: 'visible' });

  const bridgeButton = page.locator('#tpl-compose-deploy-button');
  await bridgeButton.waitFor({ state: 'visible' });
  assert.equal(await bridgeButton.getAttribute('data-tpl-compose-deploy'), 'mysql');
  assert.match(await page.locator('#template-detail').innerText(), /Compose deployment/i);
  assert.equal(await page.locator('#template-deploy').count(), 0);
  assert.equal(await page.locator('#tpl-compose-status').count(), 1);

  const composeResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/compose' && new URL(response.url()).searchParams.get('id') === 'mysql');
  const importResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/stacks/import' && response.request().method() === 'POST');
  const reviewResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/stacks/review' && response.request().method() === 'POST');
  await bridgeButton.click();
  assert.equal((await composeResponsePromise).status(), 200);
  assert.equal((await importResponsePromise).status(), 200);
  assert.equal((await reviewResponsePromise).status(), 200);

  await page.locator('#view-stacks.active').waitFor({ state: 'visible' });
  const reviewPanel = page.locator('#stack-review-panel');
  await reviewPanel.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const panel = document.querySelector('#stack-review-panel');
    return Boolean(panel && !panel.hidden && /COMPATIBILITY REVIEW \/ UP/i.test(panel.innerText || '') && /mysql/i.test(panel.innerText || ''));
  });
  const reviewText = await reviewPanel.innerText();
  assert.match(reviewText, /COMPATIBILITY REVIEW \/ UP/i);
  assert.match(reviewText, /mysql/);
  assert.match(reviewText, /Apply reviewed Up/);
  const applyButton = page.locator('#stack-apply-button');
  await applyButton.waitFor({ state: 'visible' });
  assert.equal(await applyButton.isEnabled(), true);

  assert.equal(requests.filter((request) => request.path === '/api/stacks/apply').length, 0, 'the bridge must never auto-apply the reviewed stack');
  assert.equal(stub.composeOps.length, 0, 'no compose up operation may be recorded before the user applies');
  const importedProject = stub.composeProjects.find((project) => project.name === 'mysql');
  assert.ok(importedProject, 'the bridge must import the compose project through the stub upstream');
  assert.match(importedProject.yaml, /^services:/m);
  assert.match(importedProject.yaml, /mysql:8/);
  assert.match(importedProject.yaml, /mysql_data:\/var\/lib\/mysql/);

  // The pointer left over from the bridge button can sit on the apply button's 1px hover-transform
  // boundary, which makes Playwright's stability check oscillate; park it away before clicking.
  await page.mouse.move(0, 0);
  const applyResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/stacks/apply' && response.request().method() === 'POST');
  await applyButton.click();
  assert.equal((await applyResponsePromise).status(), 200);
  const outcome = page.locator('.stack-outcome-panel');
  await outcome.waitFor({ state: 'visible' });
  const outcomeText = await outcome.innerText();
  assert.match(outcomeText, /Operation completed/);
  assert.match(outcomeText, /mysql/);
  assert.equal(stub.composeOps.length, 1);
  assert.deepEqual(stub.composeOps[0], { name: 'mysql', operation: 'up', reviewToken: 'review-token-mysql', profiles: [] });
  assert.ok(requests.some((request) => request.path === '/api/templates/compose'));
  assertDeviceHeaders(requests.filter((request) => request.path !== '/api/templates/compose' && !request.path.startsWith('/api/devices')));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

test('Compose bridge picks a collision-free project name when the suggested stack already exists', { timeout: 90000 }, async (t) => {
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

  const seeded = await apiRequest(consoleServer.baseUrl, '/api/stacks/import', {
    method: 'POST',
    body: { name: 'mysql', yaml: 'services:\n  other:\n    image: alpine:latest\n' },
  });
  assert.equal(seeded.status, 200, seeded.text);
  assert.equal(seeded.json?.name, 'mysql');
  const seededProject = stub.composeProjects.find((project) => project.name === 'mysql');
  assert.ok(seededProject);
  assert.match(seededProject.yaml, /alpine:latest/);

  const requests = [];
  const launched = await launchPage(consoleServer.baseUrl, requests);
  browser = launched.browser;
  const { page } = launched;
  const { pageErrors, consoleErrors } = trackPageErrors(page);

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await openTemplatesView(page);
  await selectTemplate(page, 'mysql');
  await page.locator('#template-detail').getByText('Not installable').first().waitFor({ state: 'visible' });

  const bridgeButton = page.locator('#tpl-compose-deploy-button');
  await bridgeButton.waitFor({ state: 'visible' });
  const composeResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/compose');
  const importResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/stacks/import' && response.request().method() === 'POST');
  const reviewResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/stacks/review' && response.request().method() === 'POST');
  await bridgeButton.click();
  assert.equal((await composeResponsePromise).status(), 200);
  const importResponse = await importResponsePromise;
  assert.equal(importResponse.status(), 200);
  const importRequest = JSON.parse(importResponse.request().postData() || '{}');
  assert.equal(importRequest.name, 'mysql-2', 'the bridge must pick a collision-free project name');
  assert.equal((await reviewResponsePromise).status(), 200);

  await page.locator('#view-stacks.active').waitFor({ state: 'visible' });
  const reviewPanel = page.locator('#stack-review-panel');
  await reviewPanel.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const panel = document.querySelector('#stack-review-panel');
    return Boolean(panel && !panel.hidden && /mysql-2/.test(panel.innerText || ''));
  });
  assert.match(await reviewPanel.innerText(), /COMPATIBILITY REVIEW \/ UP/i);
  assert.match(await reviewPanel.innerText(), /mysql-2/);

  const originalProject = stub.composeProjects.find((project) => project.name === 'mysql');
  assert.ok(originalProject, 'the pre-existing project must be preserved');
  assert.match(originalProject.yaml, /alpine:latest/);
  assert.doesNotMatch(originalProject.yaml, /mysql:8/);
  const bridgedProject = stub.composeProjects.find((project) => project.name === 'mysql-2');
  assert.ok(bridgedProject, 'the bridged stack must be imported as mysql-2');
  assert.match(bridgedProject.yaml, /mysql:8/);
  assert.equal(requests.filter((request) => request.path === '/api/stacks/apply').length, 0);
  assert.equal(stub.composeOps.length, 0);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

test('template deployment previews pinned metadata, denies without installing, then installs only after approval', { timeout: 60000 }, async (t) => {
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
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !/fonts\.googleapis|fonts\.gstatic|ERR_FAILED|favicon/i.test(message.text())) consoleErrors.push(message.text());
  });

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  const catalogResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates');
  await page.locator('.nav-item[data-view="templates"]').click();
  assert.equal((await catalogResponse).status(), 200);
  await page.locator('#template-grid .template-card').first().waitFor({ state: 'visible' });

  const detailResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/detail' && new URL(response.url()).searchParams.get('id') === 'demo');
  await page.locator('[data-tpl-select="demo"]').first().click();
  assert.equal((await detailResponse).status(), 200);
  const deploy = page.locator('#template-deploy');
  await deploy.getByRole('heading', { name: 'Deploy template', exact: true }).waitFor({ state: 'visible' });

  const previewResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/preview' && response.request().method() === 'POST');
  await deploy.locator('[data-tpl-preview-submit]').click();
  const previewResponse = await previewResponsePromise;
  assert.equal(previewResponse.status(), 200);
  const previewBody = await previewResponse.json();
  assert.equal(previewBody.previewId, 'stub-preview-1');
  const preview = deploy.locator('#tpl-preview-result');
  await preview.waitFor({ state: 'visible' });
  const previewText = await preview.innerText();
  assert.match(previewText, /Review preview/);
  assert.match(previewText, /nginx:latest/);
  assert.match(previewText, new RegExp(`sha256:a{64}`));
  assert.match(previewText, /demo-web/);
  assert.match(previewText, /service web/);
  assert.match(previewText, /18080 → 80\/tcp/);
  assert.match(previewText, /http · port 80 · path \/ · expected HTTP 200/);
  assert.match(previewText, /Catalog: wincontainer\.first-party revision fake-revision-1/);
  assert.match(previewText, /Nothing has been installed yet/);
  assert.equal(await deploy.locator('[data-tpl-secret]').count(), 0);
  assert.equal(stub.templateState.approvals.length, 0);
  assert.equal(stub.containers.some((container) => container.Names === 'demo-web'), false);
  const previewRequests = requests.filter((request) => request.method === 'POST' && request.path === '/api/templates/preview');
  assert.equal(previewRequests.length, 1);
  assert.deepEqual(JSON.parse(previewRequests[0].postData), {
    templateId: 'demo',
    parameters: { container_name: 'demo-web', port: '18080' },
  });

  const denyResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/install' && response.request().method() === 'POST');
  await deploy.locator('[data-tpl-deny]').click();
  const denyResponse = await denyResponsePromise;
  assert.equal(denyResponse.status(), 200);
  const denied = await denyResponse.json();
  assert.equal(denied.cancelled, true);
  assert.equal(denied.installed, false);
  const deniedNotice = deploy.locator('#tpl-deploy-denied');
  await deniedNotice.waitFor({ state: 'visible' });
  assert.match(await deniedNotice.innerText(), /Cancelled/);
  assert.match(await deniedNotice.innerText(), /Nothing was installed/);
  assert.equal(await preview.count(), 1, 'denial leaves the preview available for a later approval');
  assert.ok(await deploy.locator('[data-tpl-approve]').isEnabled());
  assert.equal(stub.templateState.approvals.length, 0, 'denial must not send an approval to Wincontainer');
  assert.equal(stub.containers.some((container) => container.Names === 'demo-web'), false);
  const deniedInstall = requests.filter((request) => request.method === 'POST' && request.path === '/api/templates/install').at(-1);
  assert.deepEqual(JSON.parse(deniedInstall.postData), { previewId: 'stub-preview-1', allow: false, secrets: {} });

  const approveResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/install' && response.request().method() === 'POST');
  await deploy.locator('[data-tpl-approve]').click();
  const approveResponse = await approveResponsePromise;
  assert.equal(approveResponse.status(), 200);
  const installed = await approveResponse.json();
  assert.equal(installed.installed, true);
  const result = page.locator('#tpl-deploy-result');
  await result.waitFor({ state: 'visible' });
  const resultText = await result.innerText();
  assert.match(resultText, /Installation complete/i);
  assert.match(resultText, /demo-web/);
  assert.match(resultText, /nginx:latest/);
  assert.match(resultText, /Provenance recorded: Yes/);
  assert.match(resultText, /http · port 80 · path \/ · expected HTTP 200 · observed HTTP 200 · outcome passed · ready/);
  assert.match(resultText, new RegExp(`/demo-web — sha256:${'c'.repeat(64)} · running`));
  assert.equal(resultText.includes('[object Object]'), false, 'nested runtime state objects must render readable text');
  assert.equal(await deploy.locator('#tpl-preview-result').count(), 0, 'the consumed preview is cleared after installation');
  assert.equal(stub.templateState.approvals.length, 1);
  const approval = stub.templateState.approvals[0];
  assert.equal(approval.previewId, 'stub-preview-1');
  assert.equal(approval.result.action, 'accept');
  assert.deepEqual(approval.result.content, { Allow: 'allow' });
  const container = stub.containers.find((item) => item.Names === 'demo-web');
  assert.ok(container, 'approval installs the container in Wincontainer');
  assert.equal(container.Image, 'nginx:latest');
  assert.equal(container.State, 'running');
  assert.equal(stub.templateState.previews.size, 0);
  const approvedInstall = requests.filter((request) => request.method === 'POST' && request.path === '/api/templates/install').at(-1);
  assert.deepEqual(JSON.parse(approvedInstall.postData), { previewId: 'stub-preview-1', allow: true, secrets: {} });

  assertDeviceHeaders(requests.filter((request) => !request.path.startsWith('/api/devices')));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

test('template deployment validates required secrets, invalidates stale previews, and reports structured install failures', { timeout: 90000 }, async (t) => {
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
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !/fonts\.googleapis|fonts\.gstatic|ERR_FAILED|favicon/i.test(message.text())) consoleErrors.push(message.text());
  });

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  const catalogResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates');
  await page.locator('.nav-item[data-view="templates"]').click();
  assert.equal((await catalogResponse).status(), 200);
  await page.locator('#template-grid .template-card').first().waitFor({ state: 'visible' });
  const detailResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/detail' && new URL(response.url()).searchParams.get('id') === 'postgres');
  await page.locator('[data-tpl-select="postgres"]').first().click();
  assert.equal((await detailResponse).status(), 200);
  const deploy = page.locator('#template-deploy');
  await deploy.getByRole('heading', { name: 'Deploy template', exact: true }).waitFor({ state: 'visible' });

  const nameInput = deploy.locator('[data-tpl-param="container_name"]');
  await nameInput.fill('pg-e2e');
  const firstPreviewResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/preview' && response.request().method() === 'POST');
  await deploy.locator('[data-tpl-preview-submit]').click();
  assert.equal((await firstPreviewResponse).status(), 200);
  const preview = deploy.locator('#tpl-preview-result');
  await preview.waitFor({ state: 'visible' });
  let previewText = await preview.innerText();
  assert.match(previewText, /postgres:17/);
  assert.match(previewText, new RegExp(`sha256:b{64}`));
  assert.match(previewText, /pg-e2e/);
  assert.match(previewText, /15432 → 5432\/tcp/);
  assert.match(previewText, /postgres-data → \/var\/lib\/postgresql\/data/);
  assert.match(previewText, /Secrets required/);
  assert.match(previewText, /POSTGRES_PASSWORD/);
  assert.match(previewText, /tcp · port 5432/);
  assert.match(previewText, /Values are requested only below, after you approve\. They are never shown in the preview\./);
  assert.equal(await deploy.locator('#tpl-install-secrets [data-tpl-secret="POSTGRES_PASSWORD"]').count(), 1);
  const firstPreviewRequests = requests.filter((request) => request.method === 'POST' && request.path === '/api/templates/preview');
  assert.equal(firstPreviewRequests.length, 1);
  assert.deepEqual(JSON.parse(firstPreviewRequests[0].postData), {
    templateId: 'postgres',
    parameters: { container_name: 'pg-e2e', port: '15432' },
  });

  await nameInput.fill('pg-changed');
  const staleNotice = deploy.locator('#tpl-preview-stale');
  await staleNotice.waitFor({ state: 'visible' });
  assert.equal((await staleNotice.innerText()).trim(), 'Parameters changed. Generate a new preview before installing.');
  assert.equal(await deploy.locator('#tpl-preview-result').count(), 0, 'editing parameters invalidates the preview');
  assert.equal(await deploy.locator('[data-tpl-approve], [data-tpl-deny]').count(), 0);
  assert.equal(stub.templateState.approvals.length, 0);
  await nameInput.fill('pg-e2e');
  assert.equal((await staleNotice.innerText()).trim(), 'Parameters changed. Generate a new preview before installing.');

  const secondPreviewResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/preview' && response.request().method() === 'POST');
  await deploy.locator('[data-tpl-preview-submit]').click();
  const secondPreview = await secondPreviewResponse;
  assert.equal(secondPreview.status(), 200);
  assert.equal((await secondPreview.json()).previewId, 'stub-preview-2');
  await preview.waitFor({ state: 'visible' });
  previewText = await preview.innerText();
  assert.match(previewText, /pg-e2e/);
  assert.equal(await deploy.locator('#tpl-preview-stale').count(), 0, 'a fresh preview clears the stale notice');

  const installPostCount = () => requests.filter((request) => request.method === 'POST' && request.path === '/api/templates/install').length;
  await deploy.locator('[data-tpl-approve]').click();
  const missingError = deploy.locator('#tpl-deploy-error');
  await missingError.waitFor({ state: 'visible' });
  const missingText = await missingError.innerText();
  assert.match(missingText, /Secrets required/);
  assert.match(missingText, /Enter a value for every required secret before approving: POSTGRES_PASSWORD\./);
  assert.match(missingText, /Missing secrets POSTGRES_PASSWORD/);
  assert.equal(installPostCount(), 0, 'required secrets are validated before sending an approval');
  assert.equal(stub.templateState.approvals.length, 0);
  assert.equal(await preview.count(), 1, 'a local validation error keeps the preview for correction');

  stub.templateState.failNextInstall = {
    failure: {
      reason: 'install_conflict',
      message: 'Container name "pg-e2e" is already in use.',
      lastCompletedStep: 'conflict_check',
      conflicts: [{ kind: 'container', name: 'pg-e2e', message: 'A container with this name already exists.' }],
      state: [{ Name: 'pg-existing', Image: 'postgres:17', State: { Status: 'running', Running: true, ExitCode: 0 } }],
      createdResources: [],
    },
    guidance: 'Choose another name or remove the existing container, then generate a new preview.',
  };
  await deploy.locator('[data-tpl-secret="POSTGRES_PASSWORD"]').fill('first-secret');
  const failureResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/install' && response.request().method() === 'POST');
  await deploy.locator('[data-tpl-approve]').click();
  const failureResponse = await failureResponsePromise;
  assert.equal(failureResponse.status(), 409);
  const failure = await failureResponse.json();
  assert.equal(failure.installed, false);
  assert.equal(failure.reason, 'install_conflict');
  const installError = deploy.locator('#tpl-deploy-error');
  await installError.waitFor({ state: 'visible' });
  const installErrorText = await installError.innerText();
  assert.match(installErrorText, /Installation failed/);
  assert.match(installErrorText, /Container name "pg-e2e" is already in use\./);
  assert.match(installErrorText, /reason install_conflict/);
  assert.match(installErrorText, /Last completed step: conflict_check/);
  assert.match(installErrorText, /Conflicts/);
  assert.match(installErrorText, /A container with this name already exists\./);
  assert.match(installErrorText, /Runtime state/);
  assert.match(installErrorText, /pg-existing — postgres:17 · running/);
  assert.equal(installErrorText.includes('[object Object]'), false, 'nested runtime state objects must render readable text');
  assert.match(installErrorText, /Choose another name or remove the existing container, then generate a new preview\./);
  assert.equal(await deploy.locator('#tpl-preview-result').count(), 0, 'a failed approval consumed its preview');
  assert.equal(await deploy.locator('#tpl-deploy-result').count(), 0, 'a failed install must not claim success');
  assert.equal(stub.templateState.approvals.length, 1);
  assert.deepEqual(stub.templateState.approvals[0].result, { action: 'accept', content: { Allow: 'allow', POSTGRES_PASSWORD: 'first-secret' } });
  assert.equal(stub.containers.some((container) => container.Names === 'pg-e2e'), false);
  assert.equal(stub.volumes.some((volume) => volume.Name === 'postgres-data'), false);
  assert.equal((await page.content()).includes('first-secret'), false, 'secret values must not be persisted into the page');
  const failedInstall = requests.filter((request) => request.method === 'POST' && request.path === '/api/templates/install').at(-1);
  assert.deepEqual(JSON.parse(failedInstall.postData), {
    previewId: 'stub-preview-2',
    allow: true,
    secrets: { POSTGRES_PASSWORD: 'first-secret' },
  });

  const retryPreviewResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/preview' && response.request().method() === 'POST');
  await deploy.locator('[data-tpl-preview-submit]').click();
  const retryPreview = await retryPreviewResponse;
  assert.equal(retryPreview.status(), 200);
  assert.equal((await retryPreview.json()).previewId, 'stub-preview-3');
  await preview.waitFor({ state: 'visible' });
  await deploy.locator('[data-tpl-secret="POSTGRES_PASSWORD"]').fill('second-secret');
  const retryResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/templates/install' && response.request().method() === 'POST');
  await deploy.locator('[data-tpl-approve]').click();
  const retryResponse = await retryResponsePromise;
  assert.equal(retryResponse.status(), 200);
  assert.equal((await retryResponse.json()).installed, true);
  const result = page.locator('#tpl-deploy-result');
  await result.waitFor({ state: 'visible' });
  const resultText = await result.innerText();
  assert.match(resultText, /Installation complete/i);
  assert.match(resultText, /pg-e2e/);
  assert.match(resultText, /postgres:17/);
  assert.match(resultText, new RegExp(`sha256:b{64}`));
  assert.match(resultText, /Provenance recorded: Yes/);
  assert.match(resultText, /tcp · port 5432 · outcome passed · ready/);
  assert.match(resultText, new RegExp(`/pg-e2e — sha256:${'c'.repeat(64)} · running`));
  assert.equal(resultText.includes('[object Object]'), false, 'nested runtime state objects must render readable text');
  assert.equal(await deploy.locator('#tpl-preview-result').count(), 0);
  assert.equal(await deploy.locator('#tpl-deploy-error').count(), 0);
  assert.equal((await page.content()).includes('second-secret'), false, 'secret values must not be persisted after a successful install');
  assert.equal(stub.templateState.approvals.length, 2);
  assert.deepEqual(stub.templateState.approvals[1].result, { action: 'accept', content: { Allow: 'allow', POSTGRES_PASSWORD: 'second-secret' } });
  assert.equal(stub.containers.some((container) => container.Names === 'pg-e2e'), true);
  assert.equal(stub.volumes.some((volume) => volume.Name === 'postgres-data'), true);

  assertDeviceHeaders(requests.filter((request) => !request.path.startsWith('/api/devices')));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(
    consoleErrors.filter((message) => message !== 'Failed to load resource: the server responded with a status of 409 (Conflict)'),
    [],
    'only the injected conflict 409 may appear as a browser console error',
  );
});

test('Diagnostics reports the Gateway startup task, installs it in one click, and surfaces failures without losing status', { timeout: 90000 }, async (t) => {
  const stub = await startFakeWincontainer();
  const gateway = await startFakeGateway({ startupTaskState: 'not-installed' });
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
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !/fonts\.googleapis|fonts\.gstatic|ERR_FAILED|favicon/i.test(message.text())) consoleErrors.push(message.text());
  });

  const waitForState = async (expected) => {
    await page.waitForFunction((value) => document.querySelector('#startup-task-state')?.textContent.trim() === value, expected);
  };
  const waitForButton = async (expected) => {
    await page.waitForFunction((value) => {
      const button = document.querySelector('#startup-task-install');
      return !!button && button.textContent.trim() === value && !button.disabled;
    }, expected);
  };

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });

  const initialStatusResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/gateway/startup-task' && response.request().method() === 'GET');
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await page.locator('#view-diagnostics.active').waitFor({ state: 'visible' });
  const initialStatus = await initialStatusResponse;
  assert.equal(initialStatus.status(), 200);
  assert.equal((await initialStatus.json()).state, 'not-installed');
  await waitForState('Not installed');
  await waitForButton('Install Gateway startup task');
  assert.equal(await page.locator('#startup-task-name').innerText(), 'Wincontainer Console Gateway');
  const initialStatusText = await page.locator('#startup-task-message').innerText();
  assert.match(initialStatusText, /not installed/i);
  assert.equal(gateway.startupTaskInstallCount, 0, 'loading status must not install the startup task');
  const panelText = await page.locator('#gateway-startup-task').innerText();
  assert.match(panelText, /starts automatically when you sign in/i);
  assert.match(panelText, /does not restart the Gateway that is running now/i);
  assert.match(panelText, /second Gateway/i);
  assert.ok(requests.some((request) => request.path === '/api/gateway/startup-task' && request.method === 'GET'));

  const installPostPromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/gateway/startup-task' && response.request().method() === 'POST');
  const refreshedStatusPromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/gateway/startup-task' && response.request().method() === 'GET');
  await page.locator('#startup-task-install').click();
  const installPost = await installPostPromise;
  assert.equal(installPost.status(), 200);
  const installBody = await installPost.json();
  assert.equal(installBody.installed, true);
  assert.equal(installBody.state, 'installed');
  const refreshedStatus = await refreshedStatusPromise;
  assert.equal(refreshedStatus.status(), 200);
  assert.equal((await refreshedStatus.json()).installed, true);
  await waitForState('Installed');
  await waitForButton('Repair Gateway startup task');
  assert.equal(gateway.startupTaskInstalled, true);
  assert.equal(gateway.startupTaskInstallCount, 1);
  const installedMessage = await page.locator('#startup-task-message').innerText();
  assert.match(installedMessage, /installed/i);
  assert.equal(await page.locator('#startup-task-message').evaluate((element) => element.classList.contains('error')), false);

  gateway.failNext('POST', '/api/gateway/startup-task', 500, {
    error: 'The Gateway startup task could not be registered: Access is denied.',
    code: 'startup-task-install-failed',
  });
  const repairPostPromise = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/gateway/startup-task' && response.request().method() === 'POST');
  const repairClickedAt = requests.length;
  await page.locator('#startup-task-install').click();
  const repairPost = await repairPostPromise;
  assert.equal(repairPost.status(), 500);
  assert.equal((await repairPost.json()).code, 'startup-task-install-failed');
  await page.waitForFunction(() => {
    const message = document.querySelector('#startup-task-message');
    const button = document.querySelector('#startup-task-install');
    return !!message && message.classList.contains('error') && /Access is denied/.test(message.textContent)
      && !!button && !button.disabled && button.textContent.trim() === 'Repair Gateway startup task';
  });
  assert.equal(await page.locator('#startup-task-state').innerText(), 'Installed');
  assert.match(await page.locator('#startup-task-message').innerText(), /Access is denied/);
  assert.equal(gateway.startupTaskInstallCount, 1, 'a failed repair must not change the installed state');
  const afterRepairRequests = requests.slice(repairClickedAt);
  assert.deepEqual(
    afterRepairRequests.filter((request) => request.path === '/api/gateway/startup-task').map((request) => request.method),
    ['POST'],
    'a failed install must not trigger a follow-up status refresh',
  );

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  const reloadedStatusResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/gateway/startup-task' && response.request().method() === 'GET');
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  const reloadedStatus = await reloadedStatusResponse;
  assert.equal(reloadedStatus.status(), 200);
  assert.equal((await reloadedStatus.json()).installed, true);
  await waitForState('Installed');
  await waitForButton('Repair Gateway startup task');

  assertDeviceHeaders(requests.filter((request) => !request.path.startsWith('/api/devices')));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(
    consoleErrors.filter((message) => message !== 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)'),
    [],
    'the injected upstream install failure is the only expected browser console error',
  );
});

test('Diagnostics updates a Remote Agent, validates explicit tags, polls progress, and displays failures safely', { timeout: 90000 }, async (t) => {
  const remoteId = '11111111-1111-4111-8111-111111111111';
  const stub = await startFakeWincontainer();
  const gateway = await startFakeGateway({
    devices: [{ id: remoteId, displayName: 'Office PC', host: '10.0.0.12', port: 5443, agentVersion: '3.1.4' }],
  });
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
  await page.addInitScript(() => { window.WINCONTAINER_UPDATE_POLL_MS = 25; });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !/fonts\.googleapis|fonts\.gstatic|ERR_FAILED|favicon/i.test(message.text())) consoleErrors.push(message.text());
  });

  const updatePath = `/api/devices/${remoteId}/update`;
  const statusLocator = page.locator(`[data-update-status="${remoteId}"]`);
  const latestButton = page.locator(`[data-update-latest="${remoteId}"]`);
  const tagInput = page.locator(`[data-update-tag-input="${remoteId}"]`);
  const tagButton = page.locator(`[data-update-tag="${remoteId}"]`);
  const waitForStatus = async (pattern) => {
    await page.waitForFunction(({ selector, source }) => {
      const node = document.querySelector(selector);
      return !!node && new RegExp(source).test(node.textContent || '');
    }, { selector: `[data-update-status="${remoteId}"]`, source: pattern.source });
  };
  const waitForButtonEnabled = async () => {
    await page.waitForFunction((selector) => {
      const node = document.querySelector(selector);
      return !!node && !node.disabled;
    }, `[data-update-latest="${remoteId}"]`);
  };

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  const initialUpdateResponse = page.waitForResponse((response) => new URL(response.url()).pathname === updatePath && response.request().method() === 'GET');
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await page.locator('#view-diagnostics.active').waitFor({ state: 'visible' });
  const initialUpdate = await initialUpdateResponse;
  assert.equal(initialUpdate.status(), 200);
  assert.equal((await initialUpdate.json()).status, 'idle');

  await page.locator(`[data-update-card="${remoteId}"]`).waitFor({ state: 'visible' });
  assert.equal((await page.locator(`[data-update-version="${remoteId}"]`).innerText()).trim(), '3.1.4');
  assert.ok(await latestButton.isEnabled(), 'Remote Devices must offer an enabled update button');
  assert.equal((await latestButton.innerText()).trim(), 'Update remote Agent');
  const panelText = await page.locator('#remote-agent-update').innerText();
  assert.match(panelText, /GitHub authentication/i);
  assert.match(panelText, /gh auth login/);
  assert.match(panelText, /SHA-256/i);
  assert.match(panelText, /pinned TLS/i);
  assert.match(panelText, /no manual setup rerun/i);
  assert.match(panelText, /Gateway and Console are updated separately/i);

  const localCard = page.locator('[data-update-card="local"]');
  await localCard.waitFor({ state: 'visible' });
  assert.match(await localCard.innerText(), /Local Device is updated separately/);
  assert.equal(await localCard.locator('button, input').count(), 0, 'Local Device must not offer remote Agent update controls');

  gateway.setUpdateScenario(remoteId, { autoAdvance: false });
  const latestPostPromise = page.waitForResponse((response) => new URL(response.url()).pathname === updatePath && response.request().method() === 'POST');
  await latestButton.click();
  const latestPost = await latestPostPromise;
  assert.equal(latestPost.status(), 202);
  assert.equal((await latestPost.json()).status, 'queued');
  await waitForStatus(/Update accepted — queued/);
  assert.ok(await latestButton.isDisabled(), 'controls must be disabled while the update is active');
  assert.ok(await tagInput.isDisabled(), 'tag input must be disabled while the update is active');
  assert.ok(await tagButton.isDisabled(), 'tag button must be disabled while the update is active');
  assert.equal((await latestButton.innerText()).trim(), 'Updating remote Agent…');
  const latestRequest = gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).at(-1);
  assert.deepEqual(JSON.parse(latestRequest.body), { releaseTag: 'latest' });
  assert.equal(latestRequest.releaseTag, 'latest');

  const getRequestsBeforeResume = gateway.requests.filter((request) => request.method === 'GET' && request.path === updatePath).length;
  gateway.setUpdateScenario(remoteId, { autoAdvance: true });
  await waitForStatus(/Remote Agent updated to 3\.2\.0/);
  await waitForButtonEnabled();
  assert.ok(await tagInput.isEnabled(), 'tag input must re-enable after completion');
  assert.ok(await tagButton.isEnabled(), 'tag button must re-enable after completion');
  assert.equal((await latestButton.innerText()).trim(), 'Update remote Agent');
  assert.equal(await statusLocator.evaluate((node) => node.classList.contains('ok')), true);
  assert.ok(gateway.requests.filter((request) => request.method === 'GET' && request.path === updatePath).length >= getRequestsBeforeResume + 2, 'active updates must be polled until completion');

  await page.locator(`[data-update-card="${remoteId}"] summary`).click();
  await tagInput.fill('1.2.3');
  const postCountBeforeInvalid = gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).length;
  await tagButton.click();
  await waitForStatus(/Enter a release tag such as v1\.2\.3/);
  assert.equal(gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).length, postCountBeforeInvalid, 'invalid tags must be rejected before calling the Gateway');
  assert.equal(await statusLocator.evaluate((node) => node.classList.contains('error')), true);

  await tagInput.fill('v1.2.3');
  const tagPostPromise = page.waitForResponse((response) => new URL(response.url()).pathname === updatePath && response.request().method() === 'POST');
  await tagButton.click();
  const tagPost = await tagPostPromise;
  assert.equal(tagPost.status(), 202);
  assert.equal((await tagPost.json()).requestedTag, 'v1.2.3');
  const tagRequest = gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).at(-1);
  assert.deepEqual(JSON.parse(tagRequest.body), { releaseTag: 'v1.2.3' });
  assert.equal(tagRequest.releaseTag, 'v1.2.3');
  await waitForStatus(/Remote Agent updated to 1\.2\.3/);
  await waitForButtonEnabled();

  gateway.setUpdateScenario(remoteId, {
    steps: ['queued', 'failed'],
    failCode: 'update-not-supported',
    failError: '<img src=x onerror="window.__xss=1"> This Agent does not support remote updates.',
  });
  await latestButton.click();
  await waitForStatus(/update-not-supported/);
  await page.waitForFunction((selector) => {
    const node = document.querySelector(selector);
    return !!node && node.classList.contains('error');
  }, `[data-update-status="${remoteId}"]`);
  const unsupportedText = await statusLocator.innerText();
  assert.match(unsupportedText, /Upgrade this older Agent once/);
  assert.match(unsupportedText, /<img src=x/);
  assert.equal(await page.locator(`[data-update-card="${remoteId}"] img`).count(), 0, 'upstream error text must never be rendered as HTML');
  assert.equal(await statusLocator.evaluate((node) => node.querySelector('img') === null), true);
  assert.match(await statusLocator.evaluate((node) => node.innerHTML), /&lt;img/);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  await waitForButtonEnabled();

  gateway.setUpdateScenario(remoteId, {
    steps: ['queued', 'failed'],
    failCode: 'github-auth-failed',
    failError: 'GitHub authentication failed on the Gateway PC.',
  });
  await latestButton.click();
  await waitForStatus(/github-auth-failed/);
  const authText = await statusLocator.innerText();
  assert.match(authText, /GitHub authentication failed/);
  assert.match(authText, /gh auth login/);
  assert.match(authText, /GITHUB_TOKEN/);
  await waitForButtonEnabled();

  const postCountBeforeReload = gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).length;
  const reloadUpdatePromise = page.waitForResponse((response) => new URL(response.url()).pathname === updatePath && response.request().method() === 'GET');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await page.locator('#view-diagnostics.active').waitFor({ state: 'visible' });
  const reloadUpdate = await reloadUpdatePromise;
  assert.equal(reloadUpdate.status(), 200);
  assert.equal((await reloadUpdate.json()).status, 'failed');
  await waitForStatus(/github-auth-failed/);
  assert.equal(await statusLocator.evaluate((node) => node.classList.contains('error')), true);
  assert.equal(gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).length, postCountBeforeReload, 'reloading must only read the latest job, not start an update');

  assert.ok(requests.some((request) => request.path === updatePath && request.method === 'GET'));
  assert.ok(requests.some((request) => request.path === updatePath && request.method === 'POST'));
  assertDeviceHeaders(requests.filter((request) => !request.path.startsWith('/api/devices')));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

test('Diagnostics surfaces update conflicts and Gateway unavailability and restores a completed job after reload', { timeout: 90000 }, async (t) => {
  const remoteId = '11111111-1111-4111-8111-111111111111';
  const stub = await startFakeWincontainer();
  const gateway = await startFakeGateway({
    devices: [{ id: remoteId, displayName: 'Office PC', host: '10.0.0.12', port: 5443, agentVersion: '3.1.4' }],
  });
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
  await page.addInitScript(() => { window.WINCONTAINER_UPDATE_POLL_MS = 25; });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !/fonts\.googleapis|fonts\.gstatic|ERR_FAILED|favicon/i.test(message.text())) consoleErrors.push(message.text());
  });

  const updatePath = `/api/devices/${remoteId}/update`;
  const latestButton = page.locator(`[data-update-latest="${remoteId}"]`);
  const statusLocator = page.locator(`[data-update-status="${remoteId}"]`);
  const waitForStatus = async (pattern) => {
    await page.waitForFunction(({ selector, source }) => {
      const node = document.querySelector(selector);
      return !!node && new RegExp(source).test(node.textContent || '');
    }, { selector: `[data-update-status="${remoteId}"]`, source: pattern.source });
  };
  const waitForButtonEnabled = async () => {
    await page.waitForFunction((selector) => {
      const node = document.querySelector(selector);
      return !!node && !node.disabled;
    }, `[data-update-latest="${remoteId}"]`);
  };

  await page.goto(consoleServer.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  const initialUpdateResponse = page.waitForResponse((response) => new URL(response.url()).pathname === updatePath && response.request().method() === 'GET');
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await page.locator('#view-diagnostics.active').waitFor({ state: 'visible' });
  assert.equal((await initialUpdateResponse).status(), 200);
  await page.locator(`[data-update-card="${remoteId}"]`).waitFor({ state: 'visible' });

  gateway.failNext('POST', updatePath, 409, {
    error: 'An update is already in progress for this device.',
    code: 'update-in-progress',
  });
  const conflictPromise = page.waitForResponse((response) => new URL(response.url()).pathname === updatePath && response.request().method() === 'POST');
  await latestButton.click();
  const conflict = await conflictPromise;
  assert.equal(conflict.status(), 409);
  await waitForStatus(/An update is already in progress/);
  const conflictText = await statusLocator.innerText();
  assert.match(conflictText, /update-in-progress/);
  assert.equal(await statusLocator.evaluate((node) => node.classList.contains('error')), true);
  await waitForButtonEnabled();

  gateway.setDown(true);
  const unavailablePromise = page.waitForResponse((response) => new URL(response.url()).pathname === updatePath && response.request().method() === 'POST');
  await latestButton.click();
  const unavailable = await unavailablePromise;
  assert.equal(unavailable.status(), 503);
  await waitForStatus(/Console Gateway unavailable/);
  const unavailableText = await statusLocator.innerText();
  assert.match(unavailableText, /Local Device remains available/);
  assert.equal(await statusLocator.evaluate((node) => node.classList.contains('error')), true);
  await waitForButtonEnabled();
  gateway.setDown(false);

  const completedAt = new Date().toISOString();
  gateway.setUpdateJob(remoteId, {
    jobId: 'job-completed',
    deviceId: remoteId,
    status: 'completed',
    requestedTag: 'v1.2.3',
    releaseTag: 'v1.2.3',
    version: '1.2.3',
    currentVersion: '1.2.3',
    createdAt: completedAt,
    updatedAt: completedAt,
    completedAt,
  });
  const postCountBeforeReload = gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).length;
  const reloadUpdatePromise = page.waitForResponse((response) => new URL(response.url()).pathname === updatePath && response.request().method() === 'GET');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ state: 'visible' });
  await page.locator('.nav-item[data-view="diagnostics"]').click();
  await page.locator('#view-diagnostics.active').waitFor({ state: 'visible' });
  const reloadUpdate = await reloadUpdatePromise;
  assert.equal(reloadUpdate.status(), 200);
  assert.equal((await reloadUpdate.json()).jobId, 'job-completed');
  await waitForStatus(/Remote Agent updated to 1\.2\.3/);
  assert.equal(await statusLocator.evaluate((node) => node.classList.contains('ok')), true);
  assert.ok(await latestButton.isEnabled(), 'a completed job must leave the update controls enabled');
  assert.equal(gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).length, postCountBeforeReload, 'reloading must only fetch the latest job');

  assertDeviceHeaders(requests.filter((request) => !request.path.startsWith('/api/devices')));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(
    consoleErrors.filter((message) => message !== 'Failed to load resource: the server responded with a status of 409 (Conflict)'
      && message !== 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)'),
    [],
    'only the injected 409 and 503 responses may appear as browser console errors',
  );
});
