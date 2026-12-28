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

after(() => {});
