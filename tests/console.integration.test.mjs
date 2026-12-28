import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildConsole, startConsole, apiRequest, getFreePort, repoRoot } from './support.mjs';
import { startFakeWincontainer } from './fake-wincontainer.mjs';

before(() => buildConsole());

test('device-independent routes stay available and device-scoped routes require an explicit known device', async (t) => {
  const consoleServer = await startConsole();
  t.after(() => consoleServer.stop());

  await t.test('liveness and static assets do not require a device header', async () => {
    for (const route of ['/healthz', '/', '/index.html', '/app.css', '/workspace.css', '/app.js', '/stacks.js', '/containers.js', '/images.js']) {
      const response = await apiRequest(consoleServer.baseUrl, route, { device: null });
      assert.equal(response.status, 200, `${route} should be device-independent`);
    }
    const health = await apiRequest(consoleServer.baseUrl, '/healthz', { device: null });
    assert.equal(health.json?.ok, true);
  });

  await t.test('missing device header returns structured 400 on every device-scoped API route', async () => {
    const routes = [
      ['GET', '/api/snapshot'],
      ['GET', '/api/inspect?id=c-running&type=container'],
      ['GET', '/api/logs?id=c-running'],
      ['POST', '/api/exec'],
      ['POST', '/api/action'],
      ['GET', '/api/templates'],
      ['GET', '/api/diagnostics'],
      ['GET', '/api/stacks'],
      ['POST', '/api/stacks/review'],
      ['POST', '/api/stacks/apply'],
      ['POST', '/api/stacks/import'],
      ['GET', '/api/containers/list'],
      ['POST', '/api/containers/c-running/start'],
      ['POST', '/api/containers/c-running/stop'],
      ['DELETE', '/api/containers/c-running'],
      ['POST', '/api/containers/c-running/exec'],
      ['GET', '/api/containers/c-running/logs'],
      ['GET', '/api/containers/c-running/inspect'],
      ['POST', '/api/containers/c-running/access'],
      ['GET', '/api/containers/c-running/access-info'],
      ['DELETE', '/api/volumes/console-data'],
      ['GET', '/api/runtime-stats'],
      ['GET', '/api/images/list'],
      ['GET', '/api/images/sha256%3Anginx/inspect'],
      ['DELETE', '/api/images/sha256%3Anginx'],
      ['POST', '/api/images/pull'],
      ['POST', '/api/images/build/start'],
      ['GET', '/api/images/build/status'],
      ['POST', '/api/images/build/cancel'],
      ['POST', '/api/images/recreate'],
      ['GET', '/api/fs/dirs'],
    ];
    for (const [method, route] of routes) {
      const response = await apiRequest(consoleServer.baseUrl, route, { method, device: null, body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      assert.equal(response.status, 400, `${method} ${route}`);
      assert.equal(typeof response.json?.error, 'string', `${method} ${route} error message`);
      assert.equal(response.json?.code, 'device-required', `${method} ${route} code`);
    }
  });

  await t.test('unknown device id returns structured 404', async () => {
    const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: 'missing-device' });
    assert.equal(snapshot.status, 404);
    assert.equal(snapshot.json?.code, 'device-unknown');
    assert.match(snapshot.json?.error ?? '', /missing-device/);
    const action = await apiRequest(consoleServer.baseUrl, '/api/action', { method: 'POST', device: 'remote-xyz', body: { tool: 'wincontainer_start_container', arguments: {} } });
    assert.equal(action.status, 404);
    assert.equal(action.json?.code, 'device-unknown');
    const routes = [
      ['GET', '/api/snapshot'], ['GET', '/api/inspect?id=c-running&type=container'], ['GET', '/api/logs?id=c-running'],
      ['POST', '/api/exec'], ['POST', '/api/action'], ['GET', '/api/templates'], ['GET', '/api/diagnostics'],
      ['GET', '/api/stacks'], ['POST', '/api/stacks/review'], ['POST', '/api/stacks/apply'], ['POST', '/api/stacks/import'],
      ['GET', '/api/containers/list'], ['POST', '/api/containers/c-running/start'], ['POST', '/api/containers/c-running/stop'],
      ['DELETE', '/api/containers/c-running'], ['POST', '/api/containers/c-running/exec'],
      ['GET', '/api/containers/c-running/logs'], ['GET', '/api/containers/c-running/inspect'],
      ['POST', '/api/containers/c-running/access'], ['GET', '/api/containers/c-running/access-info'],
      ['DELETE', '/api/volumes/console-data'], ['GET', '/api/runtime-stats'], ['GET', '/api/images/list'],
      ['GET', '/api/images/sha256%3Anginx/inspect'], ['DELETE', '/api/images/sha256%3Anginx'], ['POST', '/api/images/pull'],
      ['POST', '/api/images/build/start'], ['GET', '/api/images/build/status'], ['POST', '/api/images/build/cancel'],
      ['POST', '/api/images/recreate'], ['GET', '/api/fs/dirs'],
    ];
    for (const [method, route] of routes) {
      const response = await apiRequest(consoleServer.baseUrl, route, { method, device: 'missing-device', body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      assert.equal(response.status, 404, `${method} ${route}`);
      assert.equal(response.json?.code, 'device-unknown', `${method} ${route}`);
      assert.match(response.json?.error ?? '', /missing-device/, `${method} ${route}`);
    }
  });

  await t.test('device registry placeholders and active-device selection do not require the header', async () => {
    const list = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
    assert.equal(list.status, 200);
    assert.equal(list.json?.activeDeviceId, 'local');
    assert.ok(list.json?.devices?.some((device) => device.id === 'local' && device.displayName === 'This PC' && device.kind === 'local'));

    const active = await apiRequest(consoleServer.baseUrl, '/api/devices/active', { method: 'PUT', device: null, body: { activeDeviceId: 'local' } });
    assert.equal(active.status, 200);
    assert.equal(active.json?.activeDeviceId, 'local');

    const unknown = await apiRequest(consoleServer.baseUrl, '/api/devices/active', { method: 'PUT', device: null, body: { activeDeviceId: 'not-a-device' } });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json?.code, 'device-unknown');

    for (const [method, route] of [['POST', '/api/devices'], ['PUT', '/api/devices/local'], ['DELETE', '/api/devices/local'], ['POST', '/api/devices/local/test']]) {
      const response = await apiRequest(consoleServer.baseUrl, route, { method, device: null, body: method === 'DELETE' ? undefined : {} });
      assert.equal(response.status, 503, `${method} ${route}`);
      assert.equal(response.json?.code, 'console-gateway-unavailable', `${method} ${route}`);
    }
  });

  await t.test('CORS preflight allows the device header and methods', async () => {
    const response = await fetch(`${consoleServer.baseUrl}/api/snapshot`, { method: 'OPTIONS', headers: { Origin: 'http://localhost', 'Access-Control-Request-Headers': 'X-Wincontainer-Device' } });
    assert.ok([200, 204].includes(response.status));
    assert.match(response.headers.get('access-control-allow-headers') ?? '', /X-Wincontainer-Device/i);
  });
});

test('unreachable Wincontainer returns structured connection errors and never fixture data', async (t) => {
  const closedPort = await getFreePort();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: `http://127.0.0.1:${closedPort}`,
    WINCONTAINER_MCP_URL: `http://127.0.0.1:${closedPort}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(() => consoleServer.stop());

  for (const route of ['/api/snapshot', '/api/containers/list', '/api/images/list', '/api/templates', '/api/stacks', '/api/containers/c-running/inspect']) {
    const response = await apiRequest(consoleServer.baseUrl, route);
    assert.equal(response.status, 502, route);
    assert.equal(response.json?.code, 'wincontainer-not-running', route);
    assert.equal(typeof response.json?.error, 'string', route);
    const text = JSON.stringify(response.json);
    assert.doesNotMatch(text, /demo-7f3a|worker-preview|fixture|nginx:latest/i, route);
  }

  const action = await apiRequest(consoleServer.baseUrl, '/api/containers/c-running/start', { method: 'POST', body: '{}' });
  assert.equal(action.status, 502);
  assert.equal(action.json?.code, 'wincontainer-not-running');

  const diagnostics = await apiRequest(consoleServer.baseUrl, '/api/diagnostics');
  assert.equal(diagnostics.status, 200);
  const text = JSON.stringify(diagnostics.json);
  assert.doesNotMatch(text, /fixture/i);
  assert.notEqual(diagnostics.json?.rest?.status?.health, 200);
});

test('Local Device resolves live MCP lazily and forwards token and Host header', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
    WINCONTAINER_HOST_HEADER: 'wincontainer.internal',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  await apiRequest(consoleServer.baseUrl, '/healthz', { device: null });
  await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: 'unknown' });
  assert.equal(stub.requests.length, 0, 'device-independent and unknown-device routes must not contact Wincontainer');

  const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json?.adapter, 'mcp relay');
  assert.ok(snapshot.json?.containers?.some((container) => container.Name === 'api-web'));
  assert.equal(stub.mcpCalls.filter((call) => call.method === 'initialize').length, 1);
  const initSession = stub.mcpCalls.find((call) => call.method === 'initialize').session;
  assert.ok(initSession);

  const second = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(second.status, 200);
  assert.equal(stub.mcpCalls.filter((call) => call.method === 'initialize').length, 1, 'MCP session must be reused');

  const toolCalls = stub.mcpCalls.filter((call) => call.method === 'tools/call');
  assert.ok(toolCalls.length >= 2);
  for (const call of toolCalls) {
    assert.equal(call.session, initSession);
    assert.equal(call.headers.authorization, 'Bearer secret-token');
    assert.equal(call.headers.host, 'wincontainer.internal');
  }

  const start = await apiRequest(consoleServer.baseUrl, '/api/containers/c-running/start', { method: 'POST', body: '{}' });
  assert.equal(start.status, 200);
  const restRequests = stub.requests.filter((request) => request.path.startsWith('/api/'));
  assert.ok(restRequests.length >= 1);
  for (const request of restRequests) {
    assert.equal(request.headers.authorization, 'Bearer secret-token');
    assert.equal(request.headers.host, 'wincontainer.internal');
  }
});

test('Local Device derives REST base from WINCONTAINER_MCP_URL and uses derived base live', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const images = await apiRequest(consoleServer.baseUrl, '/api/images/list');
  assert.equal(images.status, 200);
  assert.ok(images.json?.images?.some((image) => image.Repository === 'nginx'));
  assert.ok(stub.requests.some((request) => request.path === '/api/images' || request.path === '/api/containers'));
  assert.equal(stub.mcpCalls.length, 0, 'REST routes must not initialize MCP');
});

test('WINCONTAINER_API_URL wins over MCP-derived REST base while MCP uses WINCONTAINER_MCP_URL', async (t) => {
  const restStub = await startFakeWincontainer();
  const mcpStub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: restStub.baseUrl,
    WINCONTAINER_MCP_URL: `${mcpStub.baseUrl}/mcp`,
  });
  t.after(async () => { await consoleServer.stop(); await restStub.stop(); await mcpStub.stop(); });

  const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json?.adapter, 'mcp relay');
  assert.ok(mcpStub.mcpCalls.some((call) => call.method === 'tools/call'));
  assert.equal(restStub.requests.length, 0);

  const images = await apiRequest(consoleServer.baseUrl, '/api/images/list');
  assert.equal(images.status, 200);
  assert.ok(images.json?.images?.some((image) => image.Repository === 'nginx'));
  assert.ok(restStub.requests.some((request) => request.path === '/api/images'));
  assert.ok(restStub.requests.some((request) => request.path === '/api/containers'));
  assert.equal(mcpStub.requests.some((request) => request.path === '/api/images' || request.path === '/api/containers'), false, 'REST calls must not use the MCP host');
});

test('live MCP workflows remain available on the Local Device', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json?.healthy, true);
  assert.equal(snapshot.json?.version, 'wslc 2.9.4.0');
  assert.deepEqual(snapshot.json?.containers?.map((row) => row.Name), ['api-web', 'worker']);
  assert.ok(snapshot.json?.images?.some((row) => row.Repository === 'nginx'));
  assert.ok(snapshot.json?.networks?.some((row) => row.Name === 'bridge'));
  assert.ok(snapshot.json?.volumes?.some((row) => row.Name === 'console-data'));

  const templates = await apiRequest(consoleServer.baseUrl, '/api/templates');
  assert.equal(templates.status, 200);
  assert.equal(templates.json?.source, 'mcp');
  assert.equal(templates.json?.templates?.[0]?.id, 'demo');

  for (const [type, expectedId] of [['container', 'c-running'], ['image', 'sha256:nginx'], ['volume', 'console-data']]) {
    const inspected = await apiRequest(consoleServer.baseUrl, `/api/inspect?id=${encodeURIComponent(expectedId)}&type=${type}`);
    assert.equal(inspected.status, 200, type);
    assert.equal(inspected.json?.Id ?? inspected.json?.Name, type === 'volume' ? 'console-data' : expectedId, type);
  }

  const logs = await apiRequest(consoleServer.baseUrl, '/api/logs?id=c-running&tail=25');
  assert.equal(logs.status, 200);
  assert.match(logs.json?.logs ?? '', /line one/);

  const exec = await apiRequest(consoleServer.baseUrl, '/api/exec', { method: 'POST', body: { id: 'c-running', command: 'echo hello' } });
  assert.equal(exec.status, 200);
  assert.equal(exec.json?.stdout, 'hello from exec');
  assert.equal(exec.json?.exitCode, 0);

  const action = await apiRequest(consoleServer.baseUrl, '/api/action', { method: 'POST', body: { tool: 'wincontainer_start_container', arguments: { id: 'c-running' } } });
  assert.equal(action.status, 200);
  assert.equal(action.json?.tool, 'wincontainer_start_container');
  assert.equal(action.json?.ok, true);
  assert.ok(stub.mcpCalls.some((call) => call.name === 'start_container'));

  const containers = await apiRequest(consoleServer.baseUrl, '/api/containers/list');
  assert.equal(containers.status, 200);
  assert.ok(containers.json?.containers?.some((row) => row.Name === 'api-web'));

  const diagnostics = await apiRequest(consoleServer.baseUrl, '/api/diagnostics');
  assert.equal(diagnostics.status, 200);
  assert.equal(diagnostics.json?.deviceId, 'local');
  assert.equal(diagnostics.json?.deviceName, 'This PC');
  assert.equal(diagnostics.json?.adapter, 'mcp relay');
  assert.equal(diagnostics.json?.rest?.status?.health, 200);
  assert.equal(diagnostics.json?.rest?.status?.info, 200);
  assert.equal(diagnostics.json?.rest?.status?.version, 200);
});

test('REST workflows remain available on the Local Device without fixture data', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
    WINCONTAINER_HOST_HEADER: 'wincontainer.local.test',
  });
  // Use the actual repository path for the build context so no temporary files are created.
  const contextPath = repoRoot;
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json?.adapter, 'rest');
  assert.equal(snapshot.json?.healthy, true);
  assert.equal(snapshot.json?.version, 'wslc 2.9.4.0');
  assert.ok(snapshot.json?.containers?.some((row) => row.Name === 'api-web'));

  const containers = await apiRequest(consoleServer.baseUrl, '/api/containers/list');
  assert.equal(containers.status, 200);
  assert.deepEqual(containers.json?.containers?.map((row) => row.Name), ['api-web', 'worker']);

  for (const [method, route, body] of [
    ['POST', '/api/containers/c-running/start', {}],
    ['POST', '/api/containers/c-running/stop', {}],
    ['POST', '/api/containers/c-running/exec', { command: 'echo hi' }],
    ['GET', '/api/containers/c-running/logs?tail=10', undefined],
    ['GET', '/api/containers/c-running/inspect', undefined],
    ['POST', '/api/containers/c-running/access', { port: 8096 }],
    ['GET', '/api/containers/c-running/access-info', undefined],
    ['DELETE', '/api/containers/c-running', undefined],
    ['DELETE', '/api/volumes/console-data', undefined],
    ['GET', '/api/images/list', undefined],
    ['GET', '/api/images/sha256%3Anginx/inspect', undefined],
    ['DELETE', '/api/images/sha256%3Anginx', undefined],
    ['POST', '/api/images/pull', { image: 'nginx:latest' }],
    ['GET', '/api/runtime-stats', undefined],
  ]) {
    const response = await apiRequest(consoleServer.baseUrl, route, { method, body });
    assert.equal(response.status, 200, `${method} ${route}: ${response.text}`);
    assert.doesNotMatch(response.text, /demo-7f3a|worker-preview|fixture/i, `${method} ${route}`);
  }

  const images = await apiRequest(consoleServer.baseUrl, '/api/images/list');
  assert.equal(images.status, 200);
  assert.equal(images.json?.count, 2);
  assert.ok(images.json?.images?.some((row) => row.Repository === 'nginx' && row.FullTag === 'nginx:latest'));

  const stacks = await apiRequest(consoleServer.baseUrl, '/api/stacks');
  assert.equal(stacks.status, 200);
  const review = await apiRequest(consoleServer.baseUrl, '/api/stacks/review', { method: 'POST', body: { name: 'demo', operation: 'Up' } });
  assert.equal(review.status, 200);
  assert.equal(review.json?.reviewToken, 'review-token-1');
  const apply = await apiRequest(consoleServer.baseUrl, '/api/stacks/apply', { method: 'POST', body: { name: 'demo', operation: 'up', reviewToken: 'review-token-1' } });
  assert.equal(apply.status, 200);
  assert.equal(apply.json?.status, 'up');
  const imported = await apiRequest(consoleServer.baseUrl, '/api/stacks/import', { method: 'POST', body: { yaml: 'services:\n  demo:\n    image: nginx:latest\n' } });
  assert.equal(imported.status, 200);
  assert.equal(imported.json?.name, 'imported');

  const dirs = await apiRequest(consoleServer.baseUrl, '/api/fs/dirs');
  assert.equal(dirs.status, 200);
  assert.ok(Array.isArray(dirs.json?.dirs));

  const recreate = await apiRequest(consoleServer.baseUrl, '/api/images/recreate', { method: 'POST', body: { fullTag: 'nginx:latest' } });
  assert.equal(recreate.status, 200, recreate.text);
  assert.equal(recreate.json?.total, 1);
  assert.equal(recreate.json?.recreated, 1);

  const buildStart = await apiRequest(consoleServer.baseUrl, '/api/images/build/start', { method: 'POST', body: { tag: 'demo:test', contextPath } });
  assert.equal(buildStart.status, 200, buildStart.text);
  assert.equal(buildStart.json?.started, true);
  let status;
  const deadline = Date.now() + 15000;
  do {
    status = await apiRequest(consoleServer.baseUrl, '/api/images/build/status');
    if (status.json?.running === false && status.json?.statusCode !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  assert.equal(status.json?.running, false, JSON.stringify(status.json));
  assert.equal(status.json?.statusCode, 200, JSON.stringify(status.json));
  const cancel = await apiRequest(consoleServer.baseUrl, '/api/images/build/cancel', { method: 'POST', body: {} });
  assert.equal(cancel.status, 200, cancel.text);

  const restRequests = stub.requests.filter((request) => request.path.startsWith('/api/'));
  assert.ok(restRequests.length >= 10);
  for (const request of restRequests) {
    assert.equal(request.headers.authorization, 'Bearer secret-token');
    assert.equal(request.headers.host, 'wincontainer.local.test');
  }
});

const FIXTURE_HEADER = 'x-wincontainer-fixture';
const DEMO_DEVICE_ID = 'demo';

function assertFixtureResponse(response, label) {
  assert.equal(response.headers.get(FIXTURE_HEADER), 'true', `${label} fixture provenance header`);
  if (response.json !== undefined) {
    assert.equal(response.json?.fixture, true, `${label} fixture body marker`);
    assert.equal(response.json?.source, 'fixture', `${label} source marker`);
  }
}

test('Fixture Mode is explicit opt-in and exposes one read-only Demo Device without external calls', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_CONSOLE_FIXTURES: '1',
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'fixture-test-token',
    WINCONTAINER_HOST_HEADER: 'fixture.internal',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const health = await apiRequest(consoleServer.baseUrl, '/healthz', { device: null });
  assert.equal(health.status, 200);
  assertFixtureResponse(health, 'health');
  assert.equal(health.json?.ok, true);

  const registry = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
  assert.equal(registry.status, 200);
  assertFixtureResponse(registry, 'registry');
  assert.equal(registry.json?.activeDeviceId, DEMO_DEVICE_ID);
  assert.equal(registry.json?.fixtureMode, true);
  assert.equal(registry.json?.devices?.length, 1);
  assert.deepEqual(registry.json?.devices?.[0], {
    id: DEMO_DEVICE_ID,
    displayName: 'Demo Device',
    kind: 'fixture',
    state: 'ready',
    readOnly: true,
    fixture: true,
  });

  for (const route of ['/', '/index.html', '/app.js', '/containers.js', '/images.js', '/stacks.js', '/app.css']) {
    const asset = await apiRequest(consoleServer.baseUrl, route, { device: null });
    assert.equal(asset.status, 200, route);
    assert.equal(asset.headers.get(FIXTURE_HEADER), 'true', `${route} provenance header`);
  }

  const reads = [
    ['/api/snapshot', (json) => {
      assert.equal(json.healthy, true);
      assert.match(json.version, /fixture/i);
      assert.deepEqual(json.containers?.map((row) => row.Name), ['wincontainer-console', 'worker-preview']);
      assert.deepEqual(json.containers?.map((row) => row.Id), ['demo-7f3a', 'demo-44c1']);
      assert.equal(json.containers?.[0]?.State, 2);
      assert.equal(json.containers?.[1]?.State, 3);
      assert.deepEqual(json.images?.map((row) => row.Repository), ['nginx', 'alpine']);
      assert.deepEqual(json.networks?.map((row) => row.Name), ['bridge', 'devnet']);
      assert.deepEqual(json.volumes?.map((row) => row.Name), ['console-data', 'cache-volume']);
      assert.equal(json.adapter, 'fixture');
      assert.equal(typeof json.lastActivity, 'string');
    }],
    ['/api/inspect?type=container&id=demo-7f3a', (json) => {
      assert.equal(json.id ?? json.Id, 'demo-7f3a');
      assert.equal(json.adapter, 'fixture');
    }],
    ['/api/inspect?type=image&id=sha256%3Anginx', (json) => {
      assert.equal(json.id ?? json.Id, 'sha256:nginx');
    }],
    ['/api/inspect?type=volume&id=console-data', (json) => {
      assert.equal(json.name ?? json.Name, 'console-data');
    }],
    ['/api/logs?id=demo-7f3a&tail=25', (json) => {
      assert.match(json.logs, /fixture/i);
    }],
    ['/api/templates', (json) => {
      assert.ok(Array.isArray(json.templates));
      assert.equal(typeof json.fetchedAt, 'string');
    }],
    ['/api/diagnostics', (json) => {
      assert.equal(json.adapter, 'fixture');
      assert.equal(typeof json.restBaseUrl, 'string');
      assert.equal(typeof json.toolCount, 'number');
    }],
    ['/api/stacks', (json) => {
      assert.ok(Array.isArray(json.projects));
    }],
    ['/api/containers/list', (json) => {
      assert.deepEqual(json.containers?.map((row) => row.Name), ['wincontainer-console', 'worker-preview']);
    }],
    ['/api/containers/demo-7f3a/logs?tail=10', (json) => {
      assert.match(json.logs, /fixture/i);
    }],
    ['/api/containers/demo-7f3a/inspect', (json) => {
      assert.equal(json.Id ?? json.id, 'demo-7f3a');
    }],
    ['/api/containers/demo-7f3a/access-info', (json) => {
      assert.equal(json.available, false);
    }],
    ['/api/runtime-stats', (json) => {
      assert.equal(json.ok, true);
      assert.match(json.stats, /fixture/i);
    }],
    ['/api/images/list', (json) => {
      assert.equal(json.count, 2);
      assert.equal(json.images?.[0]?.Repository, 'nginx');
      assert.equal(json.images?.[0]?.ID, 'sha256:nginx');
      assert.equal(json.images?.[0]?.InUse, true);
      assert.equal(json.images?.[1]?.InUse, false);
    }],
    ['/api/images/sha256%3Anginx/inspect', (json) => {
      assert.equal(json.Id ?? json.id, 'sha256:nginx');
    }],
    ['/api/images/build/status', (json) => {
      assert.equal(json.running, false);
    }],
    ['/api/fs/dirs', (json) => {
      assert.ok(Array.isArray(json.dirs));
    }],
  ];
  for (const [route, check] of reads) {
    const response = await apiRequest(consoleServer.baseUrl, route, { device: DEMO_DEVICE_ID });
    assert.equal(response.status, 200, `${route}: ${response.text}`);
    assertFixtureResponse(response, route);
    check(response.json ?? {});
  }

  for (const route of [
    '/api/inspect?type=container&id=missing',
    '/api/containers/missing/inspect',
    '/api/containers/missing/logs',
    '/api/images/sha256%3Amissing/inspect',
  ]) {
    const missing = await apiRequest(consoleServer.baseUrl, route, { device: DEMO_DEVICE_ID });
    assert.equal(missing.status, 404, route);
    assert.equal(missing.json?.code, 'fixture-resource-not-found', route);
    assertFixtureResponse(missing, route);
  }

  const mutations = [
    ['POST', '/api/exec', { id: 'demo-7f3a', command: 'echo hi' }, DEMO_DEVICE_ID],
    ['POST', '/api/action', { tool: 'wincontainer_start_container', arguments: { id: 'demo-44c1' } }, DEMO_DEVICE_ID],
    ['POST', '/api/stacks/review', { name: 'demo', operation: 'Up' }, DEMO_DEVICE_ID],
    ['POST', '/api/stacks/apply', { name: 'demo', operation: 'Up', reviewToken: 'x' }, DEMO_DEVICE_ID],
    ['POST', '/api/stacks/import', { name: 'demo', yaml: 'services: {}' }, DEMO_DEVICE_ID],
    ['POST', '/api/containers/demo-7f3a/start', {}, DEMO_DEVICE_ID],
    ['POST', '/api/containers/demo-7f3a/stop', {}, DEMO_DEVICE_ID],
    ['DELETE', '/api/containers/demo-7f3a', undefined, DEMO_DEVICE_ID],
    ['POST', '/api/containers/demo-7f3a/exec', { command: 'echo hi' }, DEMO_DEVICE_ID],
    ['POST', '/api/containers/demo-7f3a/access', { port: 8096 }, DEMO_DEVICE_ID],
    ['DELETE', '/api/volumes/console-data', undefined, DEMO_DEVICE_ID],
    ['DELETE', '/api/images/sha256%3Anginx', undefined, DEMO_DEVICE_ID],
    ['POST', '/api/images/pull', { image: 'nginx:latest' }, DEMO_DEVICE_ID],
    ['POST', '/api/images/build/start', { tag: 'demo:test', contextPath: repoRoot }, DEMO_DEVICE_ID],
    ['POST', '/api/images/build/cancel', {}, DEMO_DEVICE_ID],
    ['POST', '/api/images/recreate', { fullTag: 'nginx:latest' }, DEMO_DEVICE_ID],
    ['PUT', '/api/devices/active', { activeDeviceId: DEMO_DEVICE_ID }, null],
    ['POST', '/api/devices', { displayName: 'New Device' }, null],
    ['PUT', `/api/devices/${DEMO_DEVICE_ID}`, { displayName: 'Renamed' }, null],
    ['DELETE', `/api/devices/${DEMO_DEVICE_ID}`, undefined, null],
    ['POST', `/api/devices/${DEMO_DEVICE_ID}/test`, {}, null],
  ];
  for (const [method, route, body, device] of mutations) {
    const response = await apiRequest(consoleServer.baseUrl, route, { method, body, device });
    assert.equal(response.status, 403, `${method} ${route}: ${response.text}`);
    assert.equal(response.json?.code, 'fixture-read-only', `${method} ${route}`);
    assert.match(response.json?.error ?? '', /read-only/i, `${method} ${route}`);
    assertFixtureResponse(response, `${method} ${route}`);
  }

  const after = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: DEMO_DEVICE_ID });
  assert.equal(after.status, 200);
  assert.deepEqual(after.json?.containers?.map((row) => [row.Id, row.State]), [['demo-7f3a', 2], ['demo-44c1', 3]]);
  assert.deepEqual(after.json?.images?.map((row) => row.Id), ['sha256:nginx', 'sha256:alpine']);

  for (const device of ['local', 'missing-device']) {
    const response = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device });
    assert.equal(response.status, 404, `device ${device}`);
    assert.equal(response.json?.code, 'device-unknown', `device ${device}`);
    assert.doesNotMatch(response.text, /demo-7f3a|wincontainer-console|console-data/i, `device ${device} must not fall back`);
  }
  const missingHeader = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: null });
  assert.equal(missingHeader.status, 400);
  assert.equal(missingHeader.json?.code, 'device-required');
  assertFixtureResponse(missingHeader, 'missing header');
  const unknownMutation = await apiRequest(consoleServer.baseUrl, '/api/containers/demo-7f3a/start', { method: 'POST', device: 'local', body: {} });
  assert.equal(unknownMutation.status, 404);
  assert.equal(unknownMutation.json?.code, 'device-unknown');

  const preflight = await fetch(`${consoleServer.baseUrl}/api/snapshot`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost', 'Access-Control-Request-Headers': 'X-Wincontainer-Device' },
  });
  assert.ok([200, 204].includes(preflight.status));
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /X-Wincontainer-Device/i);
  assert.match(preflight.headers.get('access-control-expose-headers') ?? '', /X-Wincontainer-Fixture/i);
  assert.equal(preflight.headers.get(FIXTURE_HEADER), 'true');

  assert.equal(stub.requests.length, 0, 'Fixture Mode must not contact Wincontainer REST');
  assert.equal(stub.mcpCalls.length, 0, 'Fixture Mode must not contact Wincontainer MCP');
});

test('Fixture Mode stays off unless WINCONTAINER_CONSOLE_FIXTURES is exactly 1', async (t) => {
  for (const value of ['0', 'true', '1 ', '']) {
    const stub = await startFakeWincontainer();
    const consoleServer = await startConsole({
      WINCONTAINER_CONSOLE_FIXTURES: value,
      WINCONTAINER_API_URL: stub.baseUrl,
      WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    });
    try {
      const registry = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
      assert.equal(registry.status, 200, `value ${JSON.stringify(value)}`);
      assert.equal(registry.headers.get(FIXTURE_HEADER), null, `value ${JSON.stringify(value)}`);
      assert.equal(registry.json?.activeDeviceId, 'local');
      assert.ok(registry.json?.devices?.some((device) => device.id === 'local'));

      const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: 'local' });
      assert.equal(snapshot.status, 200);
      assert.ok(snapshot.json?.containers?.some((row) => row.Name === 'api-web'));
      assert.doesNotMatch(snapshot.text, /demo-7f3a|worker-preview|fixture/i);
      assert.ok(stub.mcpCalls.some((call) => call.method === 'initialize'));
    } finally {
      await consoleServer.stop();
      await stub.stop();
    }
  }
});

after(() => {});
