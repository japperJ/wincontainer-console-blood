import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildConsole, startConsole, apiRequest, getFreePort, repoRoot, templatesFixturePath, templatesCatalogSha256 } from './support.mjs';
import { startFakeWincontainer } from './fake-wincontainer.mjs';
import { startFakeGateway } from './fake-gateway.mjs';

before(() => buildConsole());

test('device-independent routes stay available and device-scoped routes require an explicit known device', async (t) => {
  const gateway = await startFakeGateway();
  const consoleServer = await startConsole({
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
    WINCONTAINERS_SERVICE_TOKEN: 'local-secret-only',
  });
  t.after(async () => { await consoleServer.stop(); await gateway.stop(); });

  await t.test('liveness and static assets do not require a device header', async () => {
    for (const route of ['/healthz', '/', '/index.html', '/app.css', '/workspace.css', '/app.js', '/stacks.js', '/containers.js', '/images.js', '/output.js', '/output-popout.html', '/output-popout.js']) {
      const response = await apiRequest(consoleServer.baseUrl, route, { device: null });
      assert.equal(response.status, 200, `${route} should be device-independent`);
    }
    const index = await apiRequest(consoleServer.baseUrl, '/index.html', { device: null });
    assert.match(index.text, /data-view="output"/);
    assert.match(index.text, /id="view-output"/);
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
      ['GET', '/api/templates/detail?id=demo'],
      ['POST', '/api/templates/preview'],
      ['POST', '/api/templates/install'],
      ['GET', '/api/diagnostics'],
      ['GET', '/api/output'],
      ['DELETE', '/api/output'],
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

  await t.test('unregistered device ids return structured Gateway errors and local-only routes stay local', async () => {
    const missingId = '22222222-2222-4222-8222-222222222222';
    const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: missingId });
    assert.equal(snapshot.status, 404);
    assert.equal(snapshot.json?.code, 'device-not-found');
    assert.doesNotMatch(snapshot.json?.error ?? '', new RegExp(missingId));

    const action = await apiRequest(consoleServer.baseUrl, '/api/action', { method: 'POST', device: missingId, body: { tool: 'wincontainer_start_container', arguments: {} } });
    assert.equal(action.status, 404);
    assert.equal(action.json?.code, 'device-not-found');

    const localOnly = new Set([
      'GET /api/containers/c-running/access-info',
      'GET /api/runtime-stats',
      'POST /api/images/build/start',
      'GET /api/images/build/status',
      'POST /api/images/build/cancel',
      'POST /api/images/recreate',
      'GET /api/fs/dirs',
    ]);
    const routes = [
      ['GET', '/api/snapshot'], ['GET', '/api/inspect?id=c-running&type=container'], ['GET', '/api/logs?id=c-running'],
      ['POST', '/api/exec'], ['POST', '/api/action'], ['GET', '/api/templates'], ['GET', '/api/templates/detail?id=demo'],
      ['POST', '/api/templates/preview'], ['POST', '/api/templates/install'],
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
    const bodies = {
      'POST /api/exec': { id: 'c-running', command: 'echo hi' },
      'POST /api/action': { tool: 'wincontainer_start_container', arguments: { id: 'c-running' } },
      'POST /api/stacks/review': { name: 'demo', operation: 'Up' },
      'POST /api/stacks/apply': { name: 'demo', operation: 'up', reviewToken: 'review-token-1' },
      'POST /api/stacks/import': { yaml: 'services:\n  demo:\n    image: nginx:latest\n' },
      'POST /api/templates/preview': { templateId: 'demo', parameters: {} },
      'POST /api/templates/install': { previewId: 'stub-preview-1', allow: true, secrets: {} },
      'POST /api/containers/c-running/exec': { command: 'echo hi' },
      'POST /api/containers/c-running/access': { port: 8096 },
      'POST /api/images/pull': { image: 'nginx:latest' },
      'POST /api/images/build/start': { tag: 'demo:test', contextPath: 'C:\\REP\\wincontainer-console' },
      'POST /api/images/recreate': { fullTag: 'nginx:latest' },
    };
    for (const [method, route] of routes) {
      const body = bodies[`${method} ${route}`] ?? (method === 'GET' || method === 'DELETE' ? undefined : {});
      const response = await apiRequest(consoleServer.baseUrl, route, { method, device: missingId, body });
      assert.equal(response.status, 404, `${method} ${route}: ${response.text}`);
      assert.equal(response.json?.code, 'device-not-found', `${method} ${route}`);
      assert.equal(typeof response.json?.error, 'string', `${method} ${route}`);
      assert.doesNotMatch(response.json?.error ?? '', new RegExp(missingId), `${method} ${route}`);
    }

    const registered = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
    assert.equal(registered.status, 200);
    for (const entry of localOnly) {
      const [method, route] = entry.split(' ');
      const response = await apiRequest(consoleServer.baseUrl, route, {
        method,
        device: gateway.defaultRemoteId,
        body: method === 'GET' ? undefined : { tag: 'demo:test', contextPath: 'C:\\REP\\wincontainer-console', fullTag: 'nginx:latest' },
      });
      assert.equal(response.status, 403, `${method} ${route}`);
      assert.equal(response.json?.code, 'device-local-only', `${method} ${route}`);
      assert.equal(response.json?.error, 'Not available on a Remote Device in this version', `${method} ${route}`);
    }

    const diagnostics = await apiRequest(consoleServer.baseUrl, '/api/diagnostics', { device: missingId });
    assert.equal(diagnostics.status, 200);
    assert.equal(diagnostics.json?.deviceId, missingId);
    assert.equal(diagnostics.json?.requestedDeviceId, missingId);
    assert.equal(diagnostics.json?.isLocal, false);
    assert.equal(diagnostics.json?.deviceKind, 'remote');
    assert.equal(diagnostics.json?.connectionState, 'device-not-found');
  });

  await t.test('device management and active-device operations forward to the Gateway with structured responses', async () => {
    const remoteId = gateway.defaultRemoteId;
    gateway.clear();

    const list = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
    assert.equal(list.status, 200);
    assert.equal(list.json?.activeDeviceId, 'local');
    assert.deepEqual(list.json?.devices?.map((device) => device.id), ['local', remoteId]);

    const active = await apiRequest(consoleServer.baseUrl, '/api/devices/active', { method: 'PUT', device: null, body: { deviceId: remoteId } });
    assert.equal(active.status, 200);
    assert.equal(active.json?.activeDeviceId, remoteId);
    assert.equal(gateway.activeDeviceId, remoteId);

    const legacyBody = await apiRequest(consoleServer.baseUrl, '/api/devices/active', { method: 'PUT', device: null, body: { activeDeviceId: remoteId } });
    assert.equal(legacyBody.status, 400);
    assert.equal(legacyBody.json?.code, 'invalid-request');

    for (const body of [{}, { deviceId: '' }, { deviceId: '   ' }, { deviceId: 42 }, null]) {
      const malformed = await apiRequest(consoleServer.baseUrl, '/api/devices/active', { method: 'PUT', device: null, body });
      assert.equal(malformed.status, 400, JSON.stringify(body));
      assert.equal(malformed.json?.code, 'invalid-request', JSON.stringify(body));
      assert.equal(typeof malformed.json?.error, 'string', JSON.stringify(body));
    }

    const invalidShape = await apiRequest(consoleServer.baseUrl, '/api/devices/active', { method: 'PUT', device: null, body: { deviceId: 'not-a-device' } });
    assert.equal(invalidShape.status, 400);
    assert.equal(invalidShape.json?.code, 'invalid-request');

    const unknownActive = await apiRequest(consoleServer.baseUrl, '/api/devices/active', { method: 'PUT', device: null, body: { deviceId: '33333333-3333-4333-8333-333333333333' } });
    assert.equal(unknownActive.status, 404);
    assert.equal(unknownActive.json?.code, 'device-not-found');

    const backToLocal = await apiRequest(consoleServer.baseUrl, '/api/devices/active', { method: 'PUT', device: null, body: { deviceId: 'local' } });
    assert.equal(backToLocal.status, 200);
    assert.equal(backToLocal.json?.activeDeviceId, 'local');

    const localUpdate = await apiRequest(consoleServer.baseUrl, '/api/devices/local', { method: 'PUT', device: null, body: { displayName: 'Renamed' } });
    assert.equal(localUpdate.status, 403);
    assert.equal(localUpdate.json?.code, 'local-device-immutable');
    const localDelete = await apiRequest(consoleServer.baseUrl, '/api/devices/local', { method: 'DELETE', device: null });
    assert.equal(localDelete.status, 403);
    assert.equal(localDelete.json?.code, 'local-device-immutable');
    const localTest = await apiRequest(consoleServer.baseUrl, '/api/devices/local/test', { method: 'POST', device: null, body: {} });
    assert.equal(localTest.status, 400);
    assert.equal(localTest.json?.code, 'invalid-request');

    const add = await apiRequest(consoleServer.baseUrl, '/api/devices', {
      method: 'POST',
      device: null,
      body: { displayName: 'New Remote', host: '10.0.0.20', port: 5443, pairingCode: '123456', fingerprint: 'SHA256:abc' },
    });
    assert.equal(add.status, 201);
    const addedId = add.json?.device?.id;
    assert.match(addedId ?? '', /^[0-9a-f-]{36}$/i);
    assert.equal(add.json?.device?.kind, 'remote');
    assert.equal(add.json?.test?.state, 'ready');

    gateway.failNext('PUT', `/api/devices/${addedId}`, 409, { error: 'Companion identity changed.', code: 'identity-changed', detail: { field: 'fingerprint' } });
    const conflict = await apiRequest(consoleServer.baseUrl, `/api/devices/${addedId}`, { method: 'PUT', device: null, body: { displayName: 'Renamed Remote' } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json?.code, 'identity-changed');
    assert.equal(conflict.json?.error, 'Companion identity changed.');
    assert.deepEqual(conflict.json?.detail, { field: 'fingerprint' });

    const update = await apiRequest(consoleServer.baseUrl, `/api/devices/${addedId}`, { method: 'PUT', device: null, body: { displayName: 'Renamed Remote' } });
    assert.equal(update.status, 200);
    assert.equal(update.json?.device?.displayName, 'Renamed Remote');
    assert.equal(update.json?.test, undefined, 'display-name-only edit returns no probe result');

    gateway.failNext('POST', `/api/devices/${addedId}/test`, 502, { error: 'Remote device offline.', code: 'device-offline' });
    const offlineTest = await apiRequest(consoleServer.baseUrl, `/api/devices/${addedId}/test`, { method: 'POST', device: null, body: {} });
    assert.equal(offlineTest.status, 502);
    assert.equal(offlineTest.json?.code, 'device-offline');
    assert.equal(offlineTest.json?.error, 'Remote device offline.');

    const connectionTest = await apiRequest(consoleServer.baseUrl, `/api/devices/${addedId}/test`, { method: 'POST', device: null, body: {} });
    assert.equal(connectionTest.status, 200);
    assert.equal(connectionTest.json?.deviceId, addedId);
    assert.equal(connectionTest.json?.state, 'ready');

    const remove = await apiRequest(consoleServer.baseUrl, `/api/devices/${addedId}`, { method: 'DELETE', device: null });
    assert.equal(remove.status, 200);
    assert.equal(remove.json?.removedDeviceId, addedId);
    assert.equal(remove.json?.activeDeviceId, 'local');

    const paths = gateway.requests.map((request) => `${request.method} ${request.path}`);
    assert.ok(paths.includes('GET /api/devices'));
    assert.ok(paths.includes('PUT /api/devices/active'));
    assert.ok(paths.includes('POST /api/devices'));
    assert.ok(paths.includes(`PUT /api/devices/${addedId}`));
    assert.ok(paths.includes(`POST /api/devices/${addedId}/test`));
    assert.ok(paths.includes(`DELETE /api/devices/${addedId}`));

    for (const request of gateway.requests) {
      assert.equal(request.headers.authorization, undefined, 'Console must not send credentials to the Gateway');
      assert.equal(request.headers.cookie, undefined);
      assert.equal(request.headers['x-wincontainer-device'], undefined);
      assert.doesNotMatch(request.body ?? '', /local-secret-only/);
    }
    const addRequest = gateway.requests.find((request) => request.method === 'POST' && request.path === '/api/devices');
    assert.deepEqual(JSON.parse(addRequest.body), { displayName: 'New Remote', host: '10.0.0.20', port: 5443, pairingCode: '123456', fingerprint: 'SHA256:abc' });
  });

  await t.test('CORS preflight allows the device header and methods', async () => {
    const response = await fetch(`${consoleServer.baseUrl}/api/snapshot`, { method: 'OPTIONS', headers: { Origin: 'http://localhost', 'Access-Control-Request-Headers': 'X-Wincontainer-Device' } });
    assert.ok([200, 204].includes(response.status));
    assert.match(response.headers.get('access-control-allow-headers') ?? '', /X-Wincontainer-Device/i);
  });
});

test('Gateway startup task routes proxy local task status and install without a device header', async (t) => {
  const gateway = await startFakeGateway({ startupTaskState: 'not-installed' });
  const consoleServer = await startConsole({
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
    WINCONTAINERS_SERVICE_TOKEN: 'local-secret-only',
  });
  t.after(async () => { await consoleServer.stop(); await gateway.stop(); });

  const initial = await apiRequest(consoleServer.baseUrl, '/api/gateway/startup-task', { device: null });
  assert.equal(initial.status, 200, initial.text);
  assert.equal(initial.json?.installed, false);
  assert.equal(initial.json?.state, 'not-installed');
  assert.equal(initial.json?.taskName, 'Wincontainer Console Gateway');
  assert.match(initial.json?.message ?? '', /not installed/i);
  assert.equal(initial.json?.runnerExists, false);
  assert.equal(initial.headers.get(FIXTURE_HEADER), null);

  const remoteHeader = await apiRequest(consoleServer.baseUrl, '/api/gateway/startup-task', { device: gateway.defaultRemoteId });
  assert.equal(remoteHeader.status, 200, remoteHeader.text);
  assert.equal(remoteHeader.json?.state, 'not-installed');

  const install = await apiRequest(consoleServer.baseUrl, '/api/gateway/startup-task', { method: 'POST', device: null });
  assert.equal(install.status, 200, install.text);
  assert.equal(install.json?.installed, true);
  assert.equal(install.json?.state, 'installed');
  assert.equal(install.json?.runnerExists, true);
  assert.equal(gateway.startupTaskInstallCount, 1);

  const refreshed = await apiRequest(consoleServer.baseUrl, '/api/gateway/startup-task', { device: null });
  assert.equal(refreshed.status, 200, refreshed.text);
  assert.equal(refreshed.json?.installed, true);
  assert.equal(refreshed.json?.state, 'installed');

  const repeatInstall = await apiRequest(consoleServer.baseUrl, '/api/gateway/startup-task', { method: 'POST', device: null });
  assert.equal(repeatInstall.status, 200, repeatInstall.text);
  assert.equal(repeatInstall.json?.installed, true);
  assert.equal(gateway.startupTaskInstallCount, 2, 'Console must forward repeated installs so the Gateway can repair idempotently');

  gateway.failNext('POST', '/api/gateway/startup-task', 500, {
    error: 'The Gateway startup task could not be registered: Access is denied.',
    code: 'startup-task-install-failed',
  });
  const failed = await apiRequest(consoleServer.baseUrl, '/api/gateway/startup-task', { method: 'POST', device: null });
  assert.equal(failed.status, 500, failed.text);
  assert.equal(failed.json?.code, 'startup-task-install-failed');
  assert.equal(failed.json?.error, 'The Gateway startup task could not be registered: Access is denied.');
  assert.equal(gateway.startupTaskInstalled, true, 'Failed repair must not invent an installed state in the Gateway');

  gateway.setStartupTaskState('unknown');
  const unknown = await apiRequest(consoleServer.baseUrl, '/api/gateway/startup-task', { device: null });
  assert.equal(unknown.status, 200, unknown.text);
  assert.equal(unknown.json?.installed, null);
  assert.equal(unknown.json?.state, 'unknown');
  assert.equal(unknown.json?.taskName, 'Wincontainer Console Gateway');
  assert.equal(typeof unknown.json?.message, 'string');

  const paths = gateway.requests.map((request) => `${request.method} ${request.path}`);
  assert.equal(paths.filter((entry) => entry === 'GET /api/gateway/startup-task').length, 4);
  assert.equal(paths.filter((entry) => entry === 'POST /api/gateway/startup-task').length, 3);
  for (const request of gateway.requests) {
    assert.equal(request.headers.authorization, undefined, 'Console must not send credentials to the Gateway');
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers['x-wincontainer-device'], undefined, 'Device header must stay between the browser and Console');
    assert.doesNotMatch(request.body ?? '', /local-secret-only/);
  }
});

test('Remote Agent update routes proxy to the Gateway, validate request bodies, and never leak credentials or raw upstream HTML', async (t) => {
  const gateway = await startFakeGateway();
  const consoleServer = await startConsole({
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
    WINCONTAINERS_SERVICE_TOKEN: 'local-secret-only',
  });
  t.after(async () => { await consoleServer.stop(); await gateway.stop(); });
  const remoteId = gateway.defaultRemoteId;
  const updatePath = `/api/devices/${remoteId}/update`;
  gateway.clear();

  const initial = await apiRequest(consoleServer.baseUrl, updatePath, { device: null });
  assert.equal(initial.status, 200, initial.text);
  assert.equal(initial.headers.get(FIXTURE_HEADER), null);
  assert.equal(initial.json?.deviceId, remoteId);
  assert.equal(initial.json?.status, 'idle');

  const localStatus = await apiRequest(consoleServer.baseUrl, '/api/devices/local/update', { device: null });
  assert.equal(localStatus.status, 400, localStatus.text);
  assert.equal(localStatus.json?.code, 'local-device-unsupported');

  const localStart = await apiRequest(consoleServer.baseUrl, '/api/devices/local/update', { method: 'POST', device: null, body: { releaseTag: 'latest' } });
  assert.equal(localStart.status, 400, localStart.text);
  assert.equal(localStart.json?.code, 'local-device-unsupported');

  const unknownId = '33333333-3333-4333-8333-333333333333';
  const unknownStatus = await apiRequest(consoleServer.baseUrl, `/api/devices/${unknownId}/update`, { device: null });
  assert.equal(unknownStatus.status, 404, unknownStatus.text);
  assert.equal(unknownStatus.json?.code, 'device-not-found');

  const accepted = await apiRequest(consoleServer.baseUrl, updatePath, { method: 'POST', device: null, body: { releaseTag: 'latest' } });
  assert.equal(accepted.status, 202, accepted.text);
  assert.equal(accepted.json?.deviceId, remoteId);
  assert.equal(accepted.json?.status, 'queued');
  assert.equal(accepted.json?.requestedTag, 'latest');
  assert.equal(accepted.json?.releaseTag, 'v3.2.0');
  assert.equal(accepted.json?.version, '3.2.0');
  assert.equal(typeof accepted.json?.jobId, 'string');
  const acceptedJobId = accepted.json.jobId;

  const postRequest = gateway.requests.find((request) => request.method === 'POST' && request.path === updatePath);
  assert.ok(postRequest, 'POST must be forwarded to the Gateway');
  assert.deepEqual(JSON.parse(postRequest.body), { releaseTag: 'latest' });
  assert.equal(postRequest.releaseTag, 'latest');

  const busy = await apiRequest(consoleServer.baseUrl, updatePath, { method: 'POST', device: null, body: { releaseTag: 'latest' } });
  assert.equal(busy.status, 409, busy.text);
  assert.equal(busy.json?.code, 'update-in-progress');

  const invalidTag = await apiRequest(consoleServer.baseUrl, updatePath, { method: 'POST', device: null, body: { releaseTag: 'v1.2' } });
  assert.equal(invalidTag.status, 400, invalidTag.text);
  assert.equal(invalidTag.json?.code, 'invalid-release-tag');

  const upstreamBeforeBadBodies = gateway.requests.length;
  for (const rawBody of ['{not-json', '[]', '"latest"', '{"releaseTag":42}', JSON.stringify({ releaseTag: 'x'.repeat(70000) })]) {
    const response = await fetch(`${consoleServer.baseUrl}${updatePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    const body = await response.text();
    assert.equal(response.status, 400, rawBody.slice(0, 80));
    assert.match(body, /"code":"invalid-request"/, rawBody.slice(0, 80));
    assert.match(body, /"error":"A valid JSON request body is required\."/, rawBody.slice(0, 80));
  }
  assert.equal(gateway.requests.length, upstreamBeforeBadBodies, 'invalid Console request bodies must not reach the Gateway');

  const progress = await apiRequest(consoleServer.baseUrl, updatePath, { device: remoteId });
  assert.equal(progress.status, 200, progress.text);
  assert.equal(progress.json?.jobId, acceptedJobId);
  assert.equal(progress.json?.status, 'downloading');

  let job = progress.json;
  while (job.status !== 'completed') {
    gateway.advanceUpdate(remoteId);
    job = gateway.getUpdateJob(remoteId);
  }
  const completed = await apiRequest(consoleServer.baseUrl, updatePath, { device: null });
  assert.equal(completed.status, 200, completed.text);
  assert.equal(completed.json?.status, 'completed');
  assert.equal(completed.json?.version, '3.2.0');
  assert.equal(typeof completed.json?.completedAt, 'string');

  const explicit = await apiRequest(consoleServer.baseUrl, updatePath, { method: 'POST', device: null, body: { releaseTag: 'v1.2.3' } });
  assert.equal(explicit.status, 202, explicit.text);
  assert.equal(explicit.json?.requestedTag, 'v1.2.3');
  assert.equal(explicit.json?.releaseTag, 'v1.2.3');
  assert.equal(explicit.json?.version, '1.2.3');
  const explicitRequest = gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).at(-1);
  assert.deepEqual(JSON.parse(explicitRequest.body), { releaseTag: 'v1.2.3' });
  assert.equal(explicitRequest.releaseTag, 'v1.2.3');

  gateway.setUpdateJob(remoteId, { status: 'completed' });
  const emptyBodyPost = await apiRequest(consoleServer.baseUrl, updatePath, { method: 'POST', device: null });
  assert.equal(emptyBodyPost.status, 202, emptyBodyPost.text);
  assert.equal(emptyBodyPost.json?.requestedTag, 'latest');
  const emptyRequest = gateway.requests.filter((request) => request.method === 'POST' && request.path === updatePath).at(-1);
  assert.equal(emptyRequest.body, '{}', 'an empty Console request forwards no releaseTag and lets the Gateway default to latest');

  gateway.failNextRaw('GET', updatePath, 500, '<html><body>secret-upstream-html<script>alert(1)</script></body></html>');
  const invalidUpstream = await apiRequest(consoleServer.baseUrl, updatePath, { device: null });
  assert.equal(invalidUpstream.status, 502, invalidUpstream.text);
  assert.equal(invalidUpstream.json?.error, 'The Console Gateway returned an invalid response');
  assert.doesNotMatch(invalidUpstream.text, /secret-upstream-html|script|alert/i);
  assert.match(invalidUpstream.headers.get('content-type') ?? '', /application\/json/i);

  for (const request of gateway.requests) {
    assert.equal(request.headers.authorization, undefined, 'Console must not send credentials to the Gateway');
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers['x-wincontainer-device'], undefined, 'Device header must stay between the browser and Console');
    assert.doesNotMatch(request.body ?? '', /local-secret-only/);
  }
});

test('unreachable Wincontainer returns structured connection errors and never fixture data', async (t) => {
  const closedPort = await getFreePort();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: `http://127.0.0.1:${closedPort}`,
    WINCONTAINER_MCP_URL: `http://127.0.0.1:${closedPort}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${closedPort}`,
  });
  t.after(() => consoleServer.stop());

  const registry = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
  assert.equal(registry.status, 503);
  assert.equal(registry.json?.code, 'console-gateway-unavailable');
  const remoteSnapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: '11111111-1111-4111-8111-111111111111' });
  assert.equal(remoteSnapshot.status, 404);
  assert.equal(remoteSnapshot.json?.code, 'device-not-found');

  for (const route of ['/api/snapshot', '/api/containers/list', '/api/images/list', '/api/templates', '/api/templates/detail?id=demo', '/api/stacks', '/api/containers/c-running/inspect']) {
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
  assert.doesNotMatch(text, /secret-token/);
  assert.notEqual(diagnostics.json?.rest?.status?.health, 200);
  assert.equal(diagnostics.json?.deviceId, 'local');
  assert.equal(diagnostics.json?.requestedDeviceId, 'local');
  assert.equal(diagnostics.json?.activeDeviceId, 'local');
  assert.equal(diagnostics.json?.deviceKind, 'local');
  assert.equal(diagnostics.json?.isLocal, true);
  assert.equal(diagnostics.json?.connectionState, 'wincontainer-not-running');
  assert.equal(diagnostics.json?.gatewayVersion, null);
  assert.equal(diagnostics.json?.wincontainerVersion, null);
  assert.equal(diagnostics.json?.wslcVersion, null);
});

test('Local Device resolves live MCP lazily and forwards token and Host header', async (t) => {
  const stub = await startFakeWincontainer();
  const closedGatewayPort = await getFreePort();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
    WINCONTAINER_HOST_HEADER: 'wincontainer.internal',
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${closedGatewayPort}`,
  });

  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  await apiRequest(consoleServer.baseUrl, '/healthz', { device: null });
  const unavailableRemote = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: 'unknown' });
  assert.equal(unavailableRemote.status, 404);
  assert.equal(unavailableRemote.json?.code, 'device-not-found');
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

  const diagnostics = await apiRequest(consoleServer.baseUrl, '/api/diagnostics');
  assert.equal(diagnostics.status, 200);
  assert.equal(diagnostics.json?.connectionState, 'ready');
  assert.equal(diagnostics.json?.deviceId, 'local');
  assert.equal(diagnostics.json?.requestedDeviceId, 'local');
  assert.equal(diagnostics.json?.activeDeviceId, 'local');
  assert.equal(diagnostics.json?.deviceName, 'This PC');
  assert.equal(diagnostics.json?.deviceKind, 'local');
  assert.equal(diagnostics.json?.isLocal, true);
  assert.equal(diagnostics.json?.gatewayVersion, null, 'Gateway version is unknown when the Gateway is unreachable');
  assert.equal(diagnostics.json?.wincontainerVersion, 'WinContainers WSLC');
  assert.equal(diagnostics.json?.wslcVersion, 'wslc 2.9.4.0');
  assert.doesNotMatch(diagnostics.text, /secret-token|Bearer|wincontainer\.internal|authorization|tls/i);
});

test('Remote Device recovers when Wincontainer MCP expires the cached session', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${await getFreePort()}`,
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const first = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(first.status, 200);
  assert.ok(first.json?.containers?.some((container) => container.Name === 'api-web'));
  const firstInitCalls = stub.mcpCalls.filter((call) => call.method === 'initialize');
  assert.equal(firstInitCalls.length, 1);
  const firstSession = firstInitCalls[0].session;

  stub.expireSessions();
  const second = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(second.status, 200);
  assert.equal(second.json?.adapter, 'mcp relay');
  assert.ok(second.json?.containers?.some((container) => container.Name === 'api-web'));
  const initCalls = stub.mcpCalls.filter((call) => call.method === 'initialize');
  assert.equal(initCalls.length, 2);
  assert.notEqual(initCalls[1].session, firstSession);
  assert.ok(stub.mcpCalls.some((call) => call.invalidSession && call.session === firstSession));
});

test('Output log is available in the Console and can be cleared on the Active Device', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${await getFreePort()}`,
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const output = await apiRequest(consoleServer.baseUrl, '/api/output');
  assert.equal(output.status, 200);
  assert.deepEqual(output.json?.entries, [{ level: 'Warning', message: 'Runtime log entry' }]);
  const clear = await apiRequest(consoleServer.baseUrl, '/api/output', { method: 'DELETE' });
  assert.equal(clear.status, 200);
  assert.equal(clear.json?.ok, true);
  const emptyOutput = await apiRequest(consoleServer.baseUrl, '/api/output');
  assert.deepEqual(emptyOutput.json?.entries, []);
  assert.ok(stub.requests.some((request) => request.path === '/api/output' && request.method === 'GET'));
  assert.ok(stub.requests.some((request) => request.path === '/api/output' && request.method === 'DELETE'));
});

test('Local Device derives REST base from WINCONTAINER_MCP_URL and uses derived base live', async (t) => {
  const stub = await startFakeWincontainer();
  const closedGatewayPort = await getFreePort();
  const consoleServer = await startConsole({
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${closedGatewayPort}`,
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
  const closedGatewayPort = await getFreePort();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: restStub.baseUrl,
    WINCONTAINER_MCP_URL: `${mcpStub.baseUrl}/mcp`,
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${closedGatewayPort}`,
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
  const closedGatewayPort = await getFreePort();
  const consoleServer = await startConsole({
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${closedGatewayPort}`,
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json?.healthy, true);
  assert.equal(snapshot.json?.version, 'wslc 2.9.4.0');
  assert.equal(snapshot.json?.wincontainerVersion, 'WinContainers WSLC');
  assert.equal(snapshot.json?.wslcVersion, 'wslc 2.9.4.0');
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
  assert.equal(diagnostics.json?.requestedDeviceId, 'local');
  assert.equal(diagnostics.json?.activeDeviceId, 'local');
  assert.equal(diagnostics.json?.deviceKind, 'local');
  assert.equal(diagnostics.json?.isLocal, true);
  assert.equal(diagnostics.json?.connectionState, 'ready');
  assert.equal(diagnostics.json?.adapter, 'mcp relay');
  assert.equal(diagnostics.json?.rest?.status?.health, 200);
  assert.equal(diagnostics.json?.rest?.status?.info, 200);
  assert.equal(diagnostics.json?.rest?.status?.version, 200);
  assert.equal(diagnostics.json?.gatewayVersion, null);
  assert.equal(diagnostics.json?.wincontainerVersion, 'WinContainers WSLC');
  assert.equal(diagnostics.json?.wslcVersion, 'wslc 2.9.4.0');
  assert.equal(diagnostics.json?.token, undefined);
  assert.equal(diagnostics.json?.host, undefined);
  assert.equal(diagnostics.json?.tls, undefined);
  assert.doesNotMatch(diagnostics.text, /secret-token|Bearer|authorization/i);
});

test('live template catalog unwraps Wincontainer envelopes and returns normalized summaries and detail metadata', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const catalog = await apiRequest(consoleServer.baseUrl, '/api/templates');
  assert.equal(catalog.status, 200, catalog.text);
  assert.equal(catalog.json?.source, 'mcp');
  assert.equal(typeof catalog.json?.fetchedAt, 'string');
  assert.deepEqual(catalog.json?.templates?.map((row) => row.id), ['demo', 'postgres', 'mysql']);
  const demoSummary = catalog.json.templates[0];
  assert.equal(demoSummary.name, 'Demo');
  assert.equal(demoSummary.description, 'Demo template');
  assert.equal(demoSummary.category, 'web');
  assert.deepEqual(demoSummary.services, []);
  assert.equal(demoSummary.verification?.status, 'unknown');
  assert.equal(demoSummary.installability?.status, 'installable');
  const mysqlSummary = catalog.json.templates[2];
  assert.equal(mysqlSummary.installability?.status, 'not_installable');
  assert.match(mysqlSummary.installability?.reason ?? '', /No versioned installable definition/);
  assert.ok(stub.mcpCalls.some((call) => call.name === 'search_templates'));

  const demoDetail = await apiRequest(consoleServer.baseUrl, '/api/templates/detail?id=demo');
  assert.equal(demoDetail.status, 200, demoDetail.text);
  assert.equal(demoDetail.json?.id, 'demo');
  assert.equal(demoDetail.json?.name, 'Demo');
  assert.equal(demoDetail.json?.description, 'Demo template');
  assert.equal(demoDetail.json?.category, 'web');
  assert.equal(demoDetail.json?.website, 'https://example.test/demo');
  assert.deepEqual(demoDetail.json?.documentationUrls, ['https://example.test/demo/docs']);
  assert.deepEqual(demoDetail.json?.setupNotes, ['Review the install parameters before starting.']);
  assert.deepEqual(demoDetail.json?.access?.urls, ['http://localhost:18080']);
  assert.equal(demoDetail.json?.access?.ports?.[0]?.container, 80);
  assert.equal(demoDetail.json?.verification?.status, 'unknown');
  assert.equal(demoDetail.json?.installability?.status, 'installable');
  assert.deepEqual(demoDetail.json?.services, []);
  assert.equal(demoDetail.json?.install?.schemaVersion, 1);
  assert.match(demoDetail.json?.install?.image ?? '', /^nginx:latest@sha256:a{64}$/);
  assert.equal(demoDetail.json?.install?.service?.name, 'web');
  assert.equal(demoDetail.json?.install?.service?.containerName, 'demo-web');
  assert.deepEqual(demoDetail.json?.install?.service?.ports, [{ container: 80, protocol: 'tcp' }]);
  assert.deepEqual(demoDetail.json?.install?.service?.volumes, []);
  assert.equal(demoDetail.json?.install?.parameters?.length, 2);
  assert.equal(demoDetail.json?.install?.parameters?.[0]?.name, 'container_name');
  assert.equal(demoDetail.json?.install?.parameters?.[0]?.default, 'demo-web');
  assert.equal(demoDetail.json?.install?.parameters?.[1]?.default, '18080');
  assert.deepEqual(demoDetail.json?.install?.requiredSecrets, []);
  assert.deepEqual(demoDetail.json?.install?.readiness, { kind: 'http', port: 80, path: '/', expectedStatus: 200 });
  const demoCall = stub.mcpCalls.find((call) => call.name === 'get_template' && call.args?.templateId === 'demo');
  assert.ok(demoCall, 'get_template should be called with templateId');
  assert.deepEqual(demoCall.args, { templateId: 'demo' });

  const postgresDetail = await apiRequest(consoleServer.baseUrl, '/api/templates/detail?id=postgres');
  assert.equal(postgresDetail.status, 200, postgresDetail.text);
  assert.deepEqual(postgresDetail.json?.install?.service?.volumes, [{ name: 'postgres-data', containerPath: '/var/lib/postgresql/data' }]);
  assert.deepEqual(postgresDetail.json?.install?.requiredSecrets, ['POSTGRES_PASSWORD']);
  assert.deepEqual(postgresDetail.json?.install?.readiness, { kind: 'tcp', port: 5432 });

  const mysqlDetail = await apiRequest(consoleServer.baseUrl, '/api/templates/detail?id=mysql');
  assert.equal(mysqlDetail.status, 200, mysqlDetail.text);
  assert.equal(mysqlDetail.json?.install, undefined);
  assert.equal(mysqlDetail.json?.installability?.status, 'not_installable');
  assert.match(mysqlDetail.json?.installability?.reason ?? '', /No versioned installable definition/);

  const missingId = await apiRequest(consoleServer.baseUrl, '/api/templates/detail');
  assert.equal(missingId.status, 400, missingId.text);
  assert.equal(typeof missingId.json?.error, 'string');

  const unknown = await apiRequest(consoleServer.baseUrl, '/api/templates/detail?id=does-not-exist');
  assert.equal(unknown.status, 404, unknown.text);
  assert.equal(unknown.json?.code, 'template-not-found');
  assert.match(unknown.json?.error ?? '', /not found/i);

  stub.setTool('search_templates', {
    json: { tool: 'search_templates', success: false, result: null, failure: { reason: 'catalog_unavailable' }, guidance: 'Try again later.' },
  });
  const failedCatalog = await apiRequest(consoleServer.baseUrl, '/api/templates');
  assert.equal(failedCatalog.status, 502, failedCatalog.text);
  assert.equal(failedCatalog.json?.code, 'template-upstream-error');
  assert.match(failedCatalog.json?.error ?? '', /catalog_unavailable/);

  stub.setTool('search_templates', { json: { tool: 'search_templates', success: true, result: '{not valid json' } });
  const invalidCatalog = await apiRequest(consoleServer.baseUrl, '/api/templates');
  assert.equal(invalidCatalog.status, 502, invalidCatalog.text);
  assert.equal(invalidCatalog.json?.code, 'template-response-invalid');
});

test('template preview validates input and returns normalized, pinned install metadata', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const missingDeviceHeader = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', device: null, body: { templateId: 'demo', parameters: {} },
  });
  assert.equal(missingDeviceHeader.status, 400, missingDeviceHeader.text);
  assert.equal(missingDeviceHeader.json?.code, 'device-required');

  for (const body of [{}, { templateId: '  ' }, { templateId: 'demo', parameters: [] }, { templateId: 'demo', parameters: { port: 18081 } }]) {
    const invalid = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', { method: 'POST', body });
    assert.equal(invalid.status, 400, `${JSON.stringify(body)}: ${invalid.text}`);
    assert.equal(invalid.json?.code, 'invalid-request');
  }

  const preview = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST',
    body: { templateId: 'demo', parameters: { container_name: 'wc-demo', port: '18081' } },
  });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json?.previewed, true);
  assert.equal(preview.json?.previewId, 'stub-preview-1');
  assert.equal(preview.json?.templateId, 'demo');
  assert.equal(preview.json?.image, 'nginx:latest');
  assert.equal(preview.json?.imageDigest, `sha256:${'a'.repeat(64)}`);
  assert.equal(preview.json?.service?.containerName, 'wc-demo');
  assert.deepEqual(preview.json?.service?.ports, [{ container: 80, host: 18081, protocol: 'tcp' }]);
  assert.deepEqual(preview.json?.parameters?.map((row) => [row.name, row.type, row.value]), [['container_name', 'string', 'wc-demo'], ['port', 'port', '18081']]);
  assert.deepEqual(preview.json?.secrets, []);
  assert.deepEqual(preview.json?.readiness, { kind: 'http', port: 80, path: '/', expectedStatus: 200 });
  assert.deepEqual(preview.json?.catalog, { identity: 'wincontainer.first-party', revision: 'fake-revision-1' });
  assert.equal(typeof preview.json?.expiresAt, 'string');
  assert.ok(stub.templateState.previews.has('stub-preview-1'));
  assert.equal(stub.templateState.approvals.length, 0);

  const postgres = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'postgres', parameters: {} },
  });
  assert.equal(postgres.status, 200, postgres.text);
  assert.deepEqual(postgres.json?.secrets, [{ name: 'POSTGRES_PASSWORD', label: 'Postgres password' }]);
  assert.deepEqual(postgres.json?.service?.ports, [{ container: 5432, host: 15432, protocol: 'tcp' }]);
  assert.deepEqual(postgres.json?.service?.volumes, [{ name: 'postgres-data', containerPath: '/var/lib/postgresql/data' }]);
  assert.deepEqual(postgres.json?.readiness, { kind: 'tcp', port: 5432 });
  assert.equal(postgres.json?.secrets?.[0]?.value, undefined, 'secret values must never appear in a preview');

  const invalidPort = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: { port: '70000' } },
  });
  assert.equal(invalidPort.status, 400, invalidPort.text);
  assert.equal(invalidPort.json?.code, 'template-preview-failed');
  assert.equal(invalidPort.json?.previewed, false);
  assert.equal(invalidPort.json?.reason, 'invalid_ports');
  assert.equal(invalidPort.json?.failure?.parameterFailures?.[0]?.name, 'port');

  const badName = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: { container_name: 'bad name' } },
  });
  assert.equal(badName.status, 400, badName.text);
  assert.equal(badName.json?.reason, 'invalid_parameters');
  assert.equal(badName.json?.failure?.parameterFailures?.[0]?.name, 'container_name');

  const unknownParam = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: { surprise: 'x' } },
  });
  assert.equal(unknownParam.status, 400, unknownParam.text);
  assert.equal(unknownParam.json?.failure?.parameterFailures?.[0]?.reason, 'unknown_parameter');

  const notInstallable = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'mysql', parameters: {} },
  });
  assert.equal(notInstallable.status, 400, notInstallable.text);
  assert.equal(notInstallable.json?.reason, 'not_installable');
  assert.match(notInstallable.json?.error ?? '', /no installable definition/i);

  const unknownTemplate = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'missing-template', parameters: {} },
  });
  assert.equal(unknownTemplate.status, 404, unknownTemplate.text);
  assert.equal(unknownTemplate.json?.reason, 'template_not_found');
});

test('template installation requires approval, streams the MCP elicitation, and consumes previews exactly once', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  for (const body of [{}, { previewId: '', allow: true }, { previewId: 'stub-preview-1', allow: 'yes' }, { previewId: 'stub-preview-1', allow: true, secrets: [] }]) {
    const invalid = await apiRequest(consoleServer.baseUrl, '/api/templates/install', { method: 'POST', body });
    assert.equal(invalid.status, 400, `${JSON.stringify(body)}: ${invalid.text}`);
    assert.equal(invalid.json?.code, 'invalid-request');
  }

  const denied = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: 'stub-preview-1', allow: false, secrets: {} },
  });
  assert.equal(denied.status, 200, denied.text);
  assert.deepEqual(denied.json, {
    installed: false,
    cancelled: true,
    reason: 'human_approval_denied',
    message: 'Installation was cancelled. Nothing was installed.',
    guidance: 'The preview was not used. You can approve it before it expires.',
  });
  assert.equal(stub.templateState.approvals.length, 0, 'denial must not start an upstream install or elicitation');

  const preview = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: { container_name: 'wc-install', port: '18082' } },
  });
  assert.equal(preview.status, 200, preview.text);
  const previewId = preview.json?.previewId;

  const missingSecrets = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'postgres', parameters: {} },
  });
  assert.equal(missingSecrets.status, 200, missingSecrets.text);
  const missingSecretInstall = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: missingSecrets.json?.previewId, allow: true, secrets: {} },
  });
  assert.equal(missingSecretInstall.status, 400, missingSecretInstall.text);
  assert.equal(missingSecretInstall.json?.installed, false);
  assert.equal(missingSecretInstall.json?.code, 'template-install-failed');
  assert.equal(missingSecretInstall.json?.reason, 'missing_secret');
  assert.deepEqual(missingSecretInstall.json?.failure?.missingSecrets, ['POSTGRES_PASSWORD']);
  assert.equal(missingSecretInstall.json?.failure?.lastCompletedStep, 'approval_received');
  const postgresApproval = stub.templateState.approvals.at(-1);
  assert.equal(postgresApproval?.result?.action, 'accept');
  assert.equal(postgresApproval?.result?.content?.Allow, 'allow');

  const forbiddenSecrets = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'postgres', parameters: {} },
  });
  assert.equal(forbiddenSecrets.status, 200, forbiddenSecrets.text);
  const postgresInstall = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: forbiddenSecrets.json?.previewId, allow: true, secrets: { POSTGRES_PASSWORD: 'correct horse battery staple' } },
  });
  assert.equal(postgresInstall.status, 200, postgresInstall.text);
  assert.equal(postgresInstall.json?.installed, true);
  assert.equal(postgresInstall.json?.templateId, 'postgres');
  assert.equal(postgresInstall.json?.containerName, 'postgres-db');
  assert.equal(postgresInstall.json?.lastCompletedStep, 'readiness_checked');
  assert.equal(postgresInstall.json?.readiness?.kind, 'tcp');
  assert.equal(postgresInstall.json?.readiness?.outcome, 'passed');
  assert.equal(postgresInstall.json?.readiness?.ready, true);
  assert.equal(postgresInstall.json?.provenanceRecorded, true);
  assert.equal(postgresInstall.json?.provenance?.templateId, 'postgres');
  assert.equal(postgresInstall.json?.state?.[0]?.Name, '/postgres-db');
  assert.equal(postgresInstall.json?.state?.[0]?.State?.Status, 'running');
  assert.match(JSON.stringify(postgresInstall.json?.logs), /Readiness check passed/);
  assert.doesNotMatch(postgresInstall.text, /correct horse battery staple/, 'secret values must never be echoed back');
  const upstreamApproval = stub.templateState.approvals.at(-1);
  assert.equal(upstreamApproval?.result?.content?.POSTGRES_PASSWORD, 'correct horse battery staple');
  assert.ok(stub.volumes.some((volume) => volume.Name === 'postgres-data'));
  assert.ok(stub.containers.some((container) => container.Names === 'postgres-db'));

  const installed = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId, allow: true, secrets: {} },
  });
  assert.equal(installed.status, 200, installed.text);
  assert.equal(installed.json?.installed, true);
  assert.equal(installed.json?.templateId, 'demo');
  assert.equal(installed.json?.containerName, 'wc-install');
  assert.equal(installed.json?.image, 'nginx:latest');
  assert.equal(installed.json?.imageDigest, `sha256:${'a'.repeat(64)}`);
  assert.deepEqual(installed.json?.readiness, {
    kind: 'http', port: 80, path: '/', expectedStatus: 200, outcome: 'passed', ready: true, observedStatus: 200,
  });
  assert.equal(installed.json?.state?.[0]?.State?.Status, 'running');
  assert.equal(stub.templateState.approvals.length, 3);
  const demoApproval = stub.templateState.approvals.at(-1);
  assert.equal(demoApproval?.previewId, previewId);
  assert.equal(demoApproval?.result?.action, 'accept');
  assert.deepEqual(demoApproval?.result?.content, { Allow: 'allow' });
  assert.ok(stub.containers.some((container) => container.Names === 'wc-install'));

  const replay = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId, allow: true, secrets: {} },
  });
  assert.equal(replay.status, 400, replay.text);
  assert.equal(replay.json?.installed, false);
  assert.equal(replay.json?.reason, 'invalid_preview');
  assert.match(replay.json?.error ?? '', /already used|unknown/i);
  assert.equal(stub.templateState.approvals.length, 3, 'a consumed preview must not reach a second elicitation');
});

test('template installation recovers when Wincontainer MCP expires the cached session', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const preview = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: { container_name: 'wc-reconnect' } },
  });
  assert.equal(preview.status, 200, preview.text);
  const firstSession = stub.mcpCalls.find((call) => call.method === 'initialize')?.session;
  assert.ok(firstSession);

  stub.expireSessions();
  const install = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: preview.json?.previewId, allow: true, secrets: {} },
  });
  assert.equal(install.status, 200, install.text);
  assert.equal(install.json?.installed, true);
  assert.equal(install.json?.containerName, 'wc-reconnect');
  const initCalls = stub.mcpCalls.filter((call) => call.method === 'initialize');
  assert.equal(initCalls.length, 2);
  assert.notEqual(initCalls[1].session, firstSession);
  assert.ok(stub.mcpCalls.some((call) => call.invalidSession && call.session === firstSession));
});

test('template installation surfaces conflicts, injected failures, and expired previews as structured failures', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const conflicting = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: { container_name: 'api-web' } },
  });
  assert.equal(conflicting.status, 200, conflicting.text);
  const conflictInstall = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: conflicting.json?.previewId, allow: true, secrets: {} },
  });
  assert.equal(conflictInstall.status, 409, conflictInstall.text);
  assert.equal(conflictInstall.json?.installed, false);
  assert.equal(conflictInstall.json?.code, 'template-install-failed');
  assert.equal(conflictInstall.json?.reason, 'install_conflict');
  assert.match(conflictInstall.json?.error ?? '', /api-web/);
  assert.deepEqual(conflictInstall.json?.failure?.conflicts, [
    { kind: 'container', name: 'api-web', message: 'A container with this name already exists.' },
  ]);
  assert.equal(conflictInstall.json?.failure?.lastCompletedStep, 'conflict_check');
  assert.deepEqual(conflictInstall.json?.failure?.createdResources, []);
  assert.equal(conflictInstall.json?.failure?.containerName, 'api-web');

  const conflictReplay = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: conflicting.json?.previewId, allow: true, secrets: {} },
  });
  assert.equal(conflictReplay.status, 400, conflictReplay.text);
  assert.equal(conflictReplay.json?.reason, 'invalid_preview', 'an allow attempt consumes the preview even when installation fails');

  stub.templateState.failNextInstall = ({ approval }) => ({
    failure: {
      reason: 'runtime_unavailable',
      message: 'Runtime is unavailable while creating the container.',
      lastCompletedStep: 'container_creation',
      createdResources: [`container:${approval.content?.Allow === 'allow' ? 'wc-injected' : 'unexpected'}`],
    },
    guidance: 'Review the created resources and try again with a new preview.',
  });
  const injectedPreview = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: { container_name: 'wc-injected' } },
  });
  assert.equal(injectedPreview.status, 200, injectedPreview.text);
  const injected = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: injectedPreview.json?.previewId, allow: true, secrets: {} },
  });
  assert.equal(injected.status, 503, injected.text);
  assert.equal(injected.json?.installed, false);
  assert.equal(injected.json?.reason, 'runtime_unavailable');
  assert.equal(injected.json?.failure?.lastCompletedStep, 'container_creation');
  assert.deepEqual(injected.json?.failure?.createdResources, ['container:wc-injected']);
  assert.equal(injected.json?.guidance, 'Review the created resources and try again with a new preview.');

  const expiredPreview = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: { container_name: 'wc-expired' } },
  });
  assert.equal(expiredPreview.status, 200, expiredPreview.text);
  const stored = stub.templateState.previews.get(expiredPreview.json?.previewId);
  stored.expiresAt = new Date(Date.now() - 1000).toISOString();
  const expired = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: expiredPreview.json?.previewId, allow: true, secrets: {} },
  });
  assert.equal(expired.status, 409, expired.text);
  assert.equal(expired.json?.installed, false);
  assert.equal(expired.json?.reason, 'preview_expired');
  assert.match(expired.json?.guidance ?? '', /Generate a new preview/i);
});

test('template deployment reports upstream transport failures without promising success', async (t) => {
  const stub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const preview = await apiRequest(consoleServer.baseUrl, '/api/templates/preview', {
    method: 'POST', body: { templateId: 'demo', parameters: {} },
  });
  assert.equal(preview.status, 200, preview.text);

  await stub.stop();
  const install = await apiRequest(consoleServer.baseUrl, '/api/templates/install', {
    method: 'POST', body: { previewId: preview.json?.previewId, allow: true, secrets: {} },
  });
  assert.ok(install.status >= 500, install.text);
  assert.notEqual(install.json?.installed, true);
  assert.equal(typeof install.json?.error, 'string');
  assert.equal(stub.templateState.approvals.length, 0);
});

test('legacy bare template responses remain compatible with catalog and detail endpoints', async (t) => {
  const stub = await startFakeWincontainer({ templateMode: 'legacy' });
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const catalog = await apiRequest(consoleServer.baseUrl, '/api/templates');
  assert.equal(catalog.status, 200, catalog.text);
  assert.equal(catalog.json?.templates?.[0]?.id, 'demo');
  assert.equal(catalog.json?.templates?.[0]?.services?.[0]?.image, 'nginx:latest');

  const detail = await apiRequest(consoleServer.baseUrl, '/api/templates/detail?id=demo');
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json?.id, 'demo');
  assert.equal(detail.json?.services?.[0]?.containerName, 'demo');
  assert.equal(detail.json?.services?.[0]?.image, 'nginx:latest');
  assert.deepEqual(detail.json?.services?.[0]?.ports, ['8080:80']);
  assert.equal(detail.json?.metadata?.verification, 'verified');
  assert.deepEqual(detail.json?.documentationUrls, ['https://example.test/docs']);
  assert.deepEqual(detail.json?.setupNotes, ['Legacy setup note']);
  assert.deepEqual(detail.json?.access?.urls, ['http://localhost:8080']);
  assert.equal(detail.json?.install, undefined);
});

test('verified pinned Compose catalog includes Nginx Proxy Manager and n8n PostgreSQL', {
  skip: process.env.WINCONTAINER_VALIDATE_PINNED_TEMPLATES !== '1',
}, async (t) => {
  const catalogSha256 = '55b3b17c5bcaaf187ce329868d29b5feb04ba10d80f59f31c81693f6c3d0d8ab';
  const consoleServer = await startConsole({
    WINCONTAINER_TEMPLATES_FILE: '',
    WINCONTAINER_TEMPLATES_SHA256: '',
  });
  t.after(async () => { await consoleServer.stop(); });

  const availability = await apiRequest(consoleServer.baseUrl, '/api/templates/compose/catalog', { device: null });
  assert.equal(availability.status, 200, availability.text);
  assert.equal(availability.json?.catalog?.verified, true);
  assert.equal(availability.json?.catalog?.sha256, catalogSha256);
  assert.ok(availability.json?.templateIds?.includes('nginx-proxy-manager'));
  assert.ok(availability.json?.templateIds?.includes('n8n-with-postgresql'));
  assert.ok(availability.json.templateIds.includes('n8n'));
  assert.equal(new Set(availability.json.templateIds).size, availability.json.templateIds.length);
  assert.deepEqual(
    availability.json?.composeTemplates?.find((template) => template.id === 'n8n-with-postgresql'),
    {
      id: 'n8n-with-postgresql',
      name: 'n8n with PostgreSQL',
      description: 'Workflow automation with PostgreSQL 18 storage',
      category: 'AI & Automation',
      image: 'n8nio/n8n:latest',
      website: 'https://docs.n8n.io/deploy/host-n8n/install-options/install-using-docker-compose/',
    },
  );

  const compose = await apiRequest(consoleServer.baseUrl, '/api/templates/compose?id=nginx-proxy-manager', { device: null });
  assert.equal(compose.status, 200, compose.text);
  assert.equal(compose.json?.templateId, 'nginx-proxy-manager');
  assert.equal(compose.json?.catalog?.verified, true);
  assert.equal(compose.json?.catalog?.sha256, catalogSha256);
  assert.match(compose.json?.composeYaml ?? '', /^services:/m);

  const n8nPostgres = await apiRequest(consoleServer.baseUrl, '/api/templates/compose?id=n8n-with-postgresql', { device: null });
  assert.equal(n8nPostgres.status, 200, n8nPostgres.text);
  assert.equal(n8nPostgres.json?.name, 'n8n with PostgreSQL');
  assert.equal(n8nPostgres.json?.catalog?.sha256, catalogSha256);
  assert.match(n8nPostgres.json?.composeYaml ?? '', /postgres:18/);
  assert.match(n8nPostgres.json?.composeYaml ?? '', /DB_TYPE:\s*postgresdb/);
  assert.equal(n8nPostgres.json.composeYaml.match(/restart:\s*always\b/g)?.length, 2);
  assert.doesNotMatch(n8nPostgres.json.composeYaml, /unless-stopped/);
});

test('template compose route serves pinned catalog YAML for not-installable templates without a device header', async (t) => {
  const consoleServer = await startConsole();
  t.after(async () => { await consoleServer.stop(); });

  const expectedHash = createHash('sha256').update(readFileSync(templatesFixturePath, 'utf8').replace(/\r\n/g, '\n'), 'utf8').digest('hex');
  assert.equal(templatesCatalogSha256(), expectedHash);

  const mysql = await apiRequest(consoleServer.baseUrl, '/api/templates/compose?id=mysql', { device: null });
  assert.equal(mysql.status, 200, mysql.text);
  assert.equal(mysql.json?.templateId, 'mysql');
  assert.equal(mysql.json?.name, 'MySQL');
  assert.equal(mysql.json?.suggestedStackName, 'mysql');
  assert.match(mysql.json?.composeYaml ?? '', /^services:/m);
  assert.match(mysql.json?.composeYaml ?? '', /^\s+mysql:/m);
  assert.match(mysql.json?.composeYaml ?? '', /mysql:8/);
  assert.match(mysql.json?.composeYaml ?? '', /mysql_data:\/var\/lib\/mysql/);
  assert.equal(mysql.json?.catalog?.source, 'file');
  assert.equal(mysql.json?.catalog?.verified, true);
  assert.equal(mysql.json?.catalog?.sha256, expectedHash);

  const withDevice = await apiRequest(consoleServer.baseUrl, '/api/templates/compose?id=mysql', { device: 'local' });
  assert.equal(withDevice.status, 200, withDevice.text);
  assert.equal(withDevice.json?.catalog?.sha256, expectedHash);

  const caddy = await apiRequest(consoleServer.baseUrl, '/api/templates/compose?id=caddy', { device: null });
  assert.equal(caddy.status, 200, caddy.text);
  assert.equal(caddy.json?.templateId, 'caddy');
  assert.equal(caddy.json?.name, 'Caddy');
  assert.equal(caddy.json?.suggestedStackName, 'caddy');
  assert.match(caddy.json?.composeYaml ?? '', /caddy:latest/);
  assert.match(caddy.json?.composeYaml ?? '', /18082:80/);
  assert.match(caddy.json?.composeYaml ?? '', /\.\/Caddyfile:\/etc\/caddy\/Caddyfile/);
  assert.equal(caddy.json?.catalog?.verified, true);
  assert.equal(caddy.json?.catalog?.sha256, expectedHash);
});

test('template compose route validates request shape and missing catalog entries', async (t) => {
  const consoleServer = await startConsole();
  t.after(async () => { await consoleServer.stop(); });

  for (const route of ['/api/templates/compose', '/api/templates/compose?id=', '/api/templates/compose?id=%20%20']) {
    const invalid = await apiRequest(consoleServer.baseUrl, route, { device: null });
    assert.equal(invalid.status, 400, `${route}: ${invalid.text}`);
    assert.equal(invalid.json?.code, 'invalid-request', route);
    assert.equal(typeof invalid.json?.error, 'string', route);
  }

  const unknown = await apiRequest(consoleServer.baseUrl, '/api/templates/compose?id=does-not-exist', { device: null });
  assert.equal(unknown.status, 404, unknown.text);
  assert.equal(unknown.json?.code, 'template-compose-not-found');
  assert.equal(typeof unknown.json?.error, 'string');

  const emptyCompose = await apiRequest(consoleServer.baseUrl, '/api/templates/compose?id=empty-compose', { device: null });
  assert.equal(emptyCompose.status, 404, emptyCompose.text);
  assert.equal(emptyCompose.json?.code, 'template-compose-not-found');
  assert.equal(typeof emptyCompose.json?.error, 'string');
});

test('template compose route normalizes CRLF catalog bytes and reports catalog failures', async (t) => {
  const crlfPath = path.join(repoRoot, 'tests', 'fixtures', `.templates-catalog-crlf-${process.pid}.yaml`);
  const lfContent = readFileSync(templatesFixturePath, 'utf8').replace(/\r\n/g, '\n');
  const crlfContent = lfContent.replace(/\n/g, '\r\n');
  writeFileSync(crlfPath, crlfContent, 'utf8');
  const expectedHash = createHash('sha256').update(crlfContent.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
  assert.equal(expectedHash, templatesCatalogSha256());
  const missingFixturePath = path.join(repoRoot, 'tests', 'fixtures', 'does-not-exist.yaml');

  const crlfConsole = await startConsole({
    WINCONTAINER_TEMPLATES_FILE: crlfPath,
    WINCONTAINER_TEMPLATES_SHA256: expectedHash,
  });
  const mismatchConsole = await startConsole({
    WINCONTAINER_TEMPLATES_SHA256: '0'.repeat(64),
  });
  const missingConsole = await startConsole({
    WINCONTAINER_TEMPLATES_FILE: missingFixturePath,
  });
  t.after(async () => {
    await crlfConsole.stop();
    await mismatchConsole.stop();
    await missingConsole.stop();
    rmSync(crlfPath, { force: true });
  });

  const crlf = await apiRequest(crlfConsole.baseUrl, '/api/templates/compose?id=mysql', { device: null });
  assert.equal(crlf.status, 200, crlf.text);
  assert.equal(crlf.json?.catalog?.sha256, expectedHash);
  assert.equal(crlf.json?.catalog?.verified, true);
  assert.equal(crlf.json?.catalog?.source, 'file');
  assert.equal(crlf.json?.suggestedStackName, 'mysql');

  const mismatch = await apiRequest(mismatchConsole.baseUrl, '/api/templates/compose?id=mysql', { device: null });
  assert.equal(mismatch.status, 502, mismatch.text);
  assert.equal(mismatch.json?.code, 'template-catalog-checksum-mismatch');
  assert.equal(typeof mismatch.json?.error, 'string');

  const missing = await apiRequest(missingConsole.baseUrl, '/api/templates/compose?id=mysql', { device: null });
  assert.equal(missing.status, 502, missing.text);
  assert.equal(missing.json?.code, 'template-catalog-unavailable');
  assert.equal(typeof missing.json?.error, 'string');
});

test('REST workflows remain available on the Local Device without fixture data', async (t) => {
  const stub = await startFakeWincontainer();
  const closedGatewayPort = await getFreePort();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINERS_SERVICE_TOKEN: 'secret-token',
    WINCONTAINER_HOST_HEADER: 'wincontainer.local.test',
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${closedGatewayPort}`,
  });
  // Use the actual repository path for the build context so no temporary files are created.
  const contextPath = repoRoot;
  t.after(async () => { await consoleServer.stop(); await stub.stop(); });

  const snapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json?.adapter, 'rest');
  assert.equal(snapshot.json?.healthy, true);
  assert.equal(snapshot.json?.version, 'wslc 2.9.4.0');
  assert.equal(snapshot.json?.wincontainerVersion, 'WinContainers WSLC');
  assert.equal(snapshot.json?.wslcVersion, 'wslc 2.9.4.0');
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

test('Local image build job stays keyed to the Local Device across device switches and Remote Device calls', async (t) => {
  const deviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const localStub = await startFakeWincontainer();
  const remoteStub = await startFakeWincontainer();
  const gateway = await startFakeGateway({
    devices: [{ id: deviceId, displayName: 'Office PC' }],
    backend: remoteStub,
  });
  const consoleServer = await startConsole({
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
    WINCONTAINER_API_URL: localStub.baseUrl,
    WINCONTAINER_MCP_URL: `${localStub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'local-only-secret',
    WINCONTAINER_HOST_HEADER: 'local.internal',
  });
  const hold = localStub.holdNext('POST', '/api/images/build');
  t.after(async () => {
    hold.release();
    await consoleServer.stop();
    await localStub.stop();
    await remoteStub.stop();
    await gateway.stop();
  });

  const remote = (route, options = {}) => apiRequest(consoleServer.baseUrl, route, { ...options, device: deviceId });

  const registry = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
  assert.equal(registry.status, 200, registry.text);

  const start = await apiRequest(consoleServer.baseUrl, '/api/images/build/start', {
    method: 'POST',
    body: { tag: 'persist:test', contextPath: repoRoot },
  });
  assert.equal(start.status, 200, start.text);
  assert.equal(start.json?.started, true);
  assert.equal(start.json?.tag, 'persist:test');
  const workerRequest = await hold.arrived;
  const commandLines = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }'], { encoding: 'utf8' });
  assert.ok(!commandLines.includes('local-only-secret'), 'Device Token must never be passed on the image build worker command line');

  const localStatus = await apiRequest(consoleServer.baseUrl, '/api/images/build/status');
  assert.equal(localStatus.status, 200, localStatus.text);
  assert.equal(localStatus.json?.running, true);
  assert.equal(localStatus.json?.tag, 'persist:test');
  assert.match(localStatus.json?.progress ?? '', /persist:test/);
  assert.ok(!localStatus.text.includes('local-only-secret'), 'Build status must not expose the Device Token');

  const duplicate = await apiRequest(consoleServer.baseUrl, '/api/images/build/start', {
    method: 'POST',
    body: { tag: 'other:test', contextPath: repoRoot },
  });
  assert.equal(duplicate.status, 409, duplicate.text);
  assert.equal(duplicate.json?.error, 'A build is already running.');

  const gatewayBeforeRemote = gateway.requests.length;
  for (const [method, route] of [
    ['GET', '/api/images/build/status'],
    ['POST', '/api/images/build/start'],
    ['POST', '/api/images/build/cancel'],
    ['GET', '/api/fs/dirs'],
    ['POST', '/api/images/recreate'],
    ['GET', '/api/containers/c-running/access-info'],
    ['GET', '/api/runtime-stats'],
  ]) {
    const response = await remote(route, { method, body: method === 'POST' ? { tag: 'remote:test', contextPath: repoRoot, fullTag: 'nginx:latest' } : undefined });
    assert.equal(response.status, 403, `${method} ${route}: ${response.text}`);
    assert.equal(response.json?.code, 'device-local-only', `${method} ${route}`);
    assert.equal(response.json?.error, 'Not available on a Remote Device in this version', `${method} ${route}`);
  }
  assert.equal(gateway.requests.length, gatewayBeforeRemote, 'Remote Device calls must not reach the Gateway');

  const remoteAccess = await remote('/api/containers/c-running/access', { method: 'POST', body: { allowLocalNetworkAccess: true } });
  assert.equal(remoteAccess.status, 200, remoteAccess.text);
  assert.ok(gateway.requests.some((request) => request.dataPlane && request.method === 'POST' && request.path === `/d/${deviceId}/api/containers/c-running/access`));
  assert.ok(remoteStub.requests.some((request) => request.method === 'POST' && request.path === '/api/containers/c-running/access'));

  const localStillRunning = await apiRequest(consoleServer.baseUrl, '/api/images/build/status');
  assert.equal(localStillRunning.status, 200, localStillRunning.text);
  assert.equal(localStillRunning.json?.running, true);
  assert.equal(localStillRunning.json?.tag, 'persist:test');

  const cancel = await apiRequest(consoleServer.baseUrl, '/api/images/build/cancel', { method: 'POST', body: {} });
  assert.equal(cancel.status, 200, cancel.text);
  assert.equal(cancel.json?.cancelled, true);
  assert.equal(cancel.json?.tag, 'persist:test');

  const idleStatus = await apiRequest(consoleServer.baseUrl, '/api/images/build/status');
  assert.equal(idleStatus.status, 200, idleStatus.text);
  assert.equal(idleStatus.json?.running, false);
  assert.equal(idleStatus.json?.idle, true);

  assert.ok(workerRequest.body.includes('persist:test'));
  const buildPaths = ['/api/images/build', '/api/images/build/start', '/api/images/build/status', '/api/images/build/cancel', '/api/fs/dirs', '/api/images/recreate', '/api/containers/c-running/access-info', '/api/runtime-stats'];
  for (const request of [...gateway.requests, ...remoteStub.requests]) {
    assert.ok(!buildPaths.includes(request.path) && !request.path?.endsWith('/api/images/build'), `${request.method} ${request.path} must not hit Remote Device routes`);
  }
  assert.equal(localStub.requests.some((request) => request.method === 'POST' && request.path === '/api/containers/c-running/access'), false, 'Remote access updates must not hit the local Wincontainer');
  const localBuildRequest = localStub.requests.find((request) => request.method === 'POST' && request.path === '/api/images/build');
  assert.ok(localBuildRequest, 'Local build must target the local Wincontainer');
  assert.equal(localBuildRequest.headers.authorization, 'Bearer local-only-secret');
  assert.equal(localBuildRequest.headers.host, 'local.internal');
});

test('Remote Device REST, MCP, diagnostics and structured upstream errors route through the Gateway', async (t) => {
  const deviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const localStub = await startFakeWincontainer();
  const remoteStub = await startFakeWincontainer();
  const gateway = await startFakeGateway({
    devices: [{ id: deviceId, displayName: 'Office PC' }],
    activeDeviceId: deviceId,
    backend: remoteStub,
  });
  const consoleServer = await startConsole({
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
    WINCONTAINER_API_URL: localStub.baseUrl,
    WINCONTAINER_MCP_URL: `${localStub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'local-only-secret',
    WINCONTAINER_HOST_HEADER: 'local.internal',
  });
  t.after(async () => { await consoleServer.stop(); await localStub.stop(); await remoteStub.stop(); await gateway.stop(); });

  const remote = (route, options = {}) => apiRequest(consoleServer.baseUrl, route, { ...options, device: deviceId });

  const stacks = await remote('/api/stacks');
  assert.equal(stacks.status, 200, stacks.text);
  assert.equal(stacks.json?.projects?.[0]?.name, 'demo');
  const review = await remote('/api/stacks/review', { method: 'POST', body: { name: 'demo', operation: 'Up' } });
  assert.equal(review.status, 200, review.text);
  assert.equal(review.json?.reviewToken, 'review-token-1');
  const apply = await remote('/api/stacks/apply', { method: 'POST', body: { name: 'demo', operation: 'up', reviewToken: 'review-token-1' } });
  assert.equal(apply.status, 200, apply.text);
  assert.equal(apply.json?.status, 'up');
  const imported = await remote('/api/stacks/import', { method: 'POST', body: { yaml: 'services:\n  demo:\n    image: nginx:latest\n' } });
  assert.equal(imported.status, 200, imported.text);
  assert.equal(imported.json?.name, 'imported');

  const containers = await remote('/api/containers/list');
  assert.equal(containers.status, 200, containers.text);
  assert.ok(containers.json?.containers?.some((row) => row.Name === 'api-web'));
  const remoteOutput = await remote('/api/output');
  assert.equal(remoteOutput.status, 200, remoteOutput.text);
  assert.deepEqual(remoteOutput.json?.entries, [{ level: 'Warning', message: 'Runtime log entry' }]);
  for (const [method, route, body] of [
    ['POST', '/api/containers/c-running/start', {}],
    ['POST', '/api/containers/c-running/stop', {}],
    ['POST', '/api/containers/c-running/access', { port: 8096 }],
    ['DELETE', '/api/containers/c-stopped', undefined],
    ['POST', '/api/containers/c-running/exec', { command: 'echo hi' }],
    ['GET', '/api/containers/c-running/logs?tail=10', undefined],
    ['GET', '/api/containers/c-running/inspect', undefined],
    ['DELETE', '/api/volumes/console-data', undefined],
    ['GET', '/api/images/list', undefined],
    ['GET', '/api/images/sha256%3Anginx/inspect', undefined],
    ['DELETE', '/api/images/sha256%3Anginx', undefined],
    ['POST', '/api/images/pull', { image: 'nginx:latest' }],
  ]) {
    const response = await remote(route, { method, body });
    assert.equal(response.status, 200, `${method} ${route}: ${response.text}`);
    assert.doesNotMatch(response.text, /demo-7f3a|worker-preview|fixture/i);
  }

  const snapshot = await remote('/api/snapshot');
  assert.equal(snapshot.status, 200, snapshot.text);
  assert.equal(snapshot.json?.adapter, 'mcp relay');
  assert.equal(snapshot.json?.healthy, true);
  assert.deepEqual(snapshot.json?.containers?.map((row) => row.Name), ['api-web', 'worker']);
  assert.ok(snapshot.json?.networks?.some((row) => row.Name === 'bridge'));
  assert.ok(snapshot.json?.volumes?.some((row) => row.Name === 'console-data'));

  const inspect = await remote('/api/inspect?id=c-running&type=container');
  assert.equal(inspect.status, 200, inspect.text);
  assert.equal(inspect.json?.Id, 'c-running');
  const logs = await remote('/api/logs?id=c-running&tail=25');
  assert.equal(logs.status, 200, logs.text);
  assert.match(logs.json?.logs ?? '', /line one/);
  const exec = await remote('/api/exec', { method: 'POST', body: { id: 'c-running', command: 'echo hello' } });
  assert.equal(exec.status, 200, exec.text);
  assert.equal(exec.json?.stdout, 'hello from exec');
  assert.equal(exec.json?.exitCode, 0);
  const action = await remote('/api/action', { method: 'POST', body: { tool: 'wincontainer_start_container', arguments: { id: 'c-running' } } });
  assert.equal(action.status, 200, action.text);
  assert.equal(action.json?.tool, 'wincontainer_start_container');
  assert.equal(action.json?.ok, true);
  const templates = await remote('/api/templates');
  assert.equal(templates.status, 200, templates.text);
  assert.equal(templates.json?.source, 'mcp');
  assert.equal(templates.json?.templates?.[0]?.id, 'demo');
  const templateDetail = await remote('/api/templates/detail?id=postgres');
  assert.equal(templateDetail.status, 200, templateDetail.text);
  assert.equal(templateDetail.json?.id, 'postgres');
  assert.deepEqual(templateDetail.json?.install?.requiredSecrets, ['POSTGRES_PASSWORD']);

  for (const [method, route] of [
    ['GET', '/api/containers/c-running/access-info'],
    ['GET', '/api/runtime-stats'],
    ['POST', '/api/images/build/start'],
    ['GET', '/api/images/build/status'],
    ['POST', '/api/images/build/cancel'],
    ['POST', '/api/images/recreate'],
    ['GET', '/api/fs/dirs'],
  ]) {
    const before = gateway.requests.length;
    const response = await remote(route, { method, body: method === 'POST' ? { tag: 'demo:test', contextPath: 'C:\\REP\\wincontainer-console', fullTag: 'nginx:latest' } : undefined });
    assert.equal(response.status, 403, `${method} ${route}`);
    assert.equal(response.json?.code, 'device-local-only', `${method} ${route}`);
    assert.equal(response.json?.error, 'Not available on a Remote Device in this version', `${method} ${route}`);
    assert.equal(gateway.requests.length, before, `${method} ${route} must not contact the Gateway`);
  }

  const diagnostics = await remote('/api/diagnostics');
  assert.equal(diagnostics.status, 200, diagnostics.text);
  assert.equal(diagnostics.json?.deviceId, deviceId);
  assert.equal(diagnostics.json?.requestedDeviceId, deviceId);
  assert.equal(diagnostics.json?.activeDeviceId, deviceId);
  assert.equal(diagnostics.json?.deviceName, 'Office PC');
  assert.equal(diagnostics.json?.deviceKind, 'remote');
  assert.equal(diagnostics.json?.isLocal, false);
  assert.equal(diagnostics.json?.connectionState, 'ready');
  assert.equal(diagnostics.json?.adapter, 'mcp relay');
  assert.equal(diagnostics.json?.mcpEndpoint, `${gateway.baseUrl}/d/${deviceId}/mcp`);
  assert.equal(diagnostics.json?.restBaseUrl, `${gateway.baseUrl}/d/${deviceId}`);
  assert.equal(diagnostics.json?.rest?.status?.health, 200);
  assert.equal(diagnostics.json?.rest?.status?.info, 200);
  assert.equal(diagnostics.json?.rest?.status?.version, 200);
  assert.equal(diagnostics.json?.gatewayVersion, '3.1.4');
  assert.equal(diagnostics.json?.wincontainerVersion, 'WinContainers WSLC');
  assert.equal(diagnostics.json?.wslcVersion, 'wslc 2.9.4.0');
  assert.equal(diagnostics.json?.token, undefined);
  assert.equal(diagnostics.json?.host, undefined);
  assert.equal(diagnostics.json?.tls, undefined);
  assert.doesNotMatch(diagnostics.text, /local-only-secret|local\.internal|gateway-managed-token|Bearer|authorization/i);

  gateway.setDeviceError(deviceId, { status: 502, body: { error: 'Remote device is offline.', code: 'device-offline', detail: { retryable: true } } });
  const offlineSnapshot = await remote('/api/snapshot');
  assert.equal(offlineSnapshot.status, 502);
  assert.equal(offlineSnapshot.json?.code, 'device-offline');
  assert.equal(offlineSnapshot.json?.error, 'Remote device is offline.');
  assert.deepEqual(offlineSnapshot.json?.detail, { retryable: true });
  const offlineStacks = await remote('/api/stacks');
  assert.equal(offlineStacks.status, 502);
  assert.equal(offlineStacks.json?.code, 'device-offline');
  assert.equal(offlineStacks.json?.error, 'Remote device is offline.');
  const offlineDiagnostics = await remote('/api/diagnostics');
  assert.equal(offlineDiagnostics.status, 200, offlineDiagnostics.text);
  assert.equal(offlineDiagnostics.json?.connectionState, 'device-offline');
  assert.equal(offlineDiagnostics.json?.deviceId, deviceId);
  assert.equal(offlineDiagnostics.json?.isLocal, false);
  assert.equal(offlineDiagnostics.json?.gatewayVersion, '3.1.4');
  assert.equal(offlineDiagnostics.json?.wincontainerVersion, null, 'Offline Remote Devices do not invent a Wincontainer version');
  assert.equal(offlineDiagnostics.json?.wslcVersion, null, 'Offline Remote Devices do not invent a WSLC version');

  gateway.setDeviceError(deviceId, { status: 403, body: { error: 'Pairing was revoked.', code: 'pairing-revoked' } });
  const revoked = await remote('/api/templates');
  assert.equal(revoked.status, 403);
  assert.equal(revoked.json?.code, 'pairing-revoked');
  assert.equal(revoked.json?.error, 'Pairing was revoked.');
  const revokedDiagnostics = await remote('/api/diagnostics');
  assert.equal(revokedDiagnostics.status, 200, revokedDiagnostics.text);
  assert.equal(revokedDiagnostics.json?.connectionState, 'pairing-revoked');
  assert.equal(revokedDiagnostics.json?.gatewayVersion, '3.1.4');
  assert.equal(revokedDiagnostics.json?.wincontainerVersion, null);
  assert.equal(revokedDiagnostics.json?.wslcVersion, null);

  gateway.setDeviceError(deviceId, { status: 409, body: { error: 'Companion identity changed.', code: 'identity-changed' } });
  const changed = await remote('/api/exec', { method: 'POST', body: { id: 'c-running', command: 'echo hi' } });
  assert.equal(changed.status, 409);
  assert.equal(changed.json?.code, 'identity-changed');
  gateway.clearDeviceError(deviceId);

  assert.equal(localStub.requests.length, 0, 'Remote requests must not contact the local Wincontainer');
  assert.equal(localStub.mcpCalls.length, 0, 'Remote requests must not contact the local Wincontainer MCP');

  const dataPlane = gateway.requests.filter((request) => request.dataPlane);
  assert.ok(dataPlane.length >= 15);
  for (const request of dataPlane) {
    assert.equal(request.deviceId, deviceId);
    assert.ok(request.path === `/d/${deviceId}/mcp` || request.path.startsWith(`/d/${deviceId}/api/`), request.path);
  }
  assert.ok(dataPlane.some((request) => request.path === `/d/${deviceId}/api/compose/projects`));
  assert.ok(dataPlane.some((request) => request.path === `/d/${deviceId}/mcp`));
  assert.ok(dataPlane.some((request) => request.path === `/d/${deviceId}/api/images/sha256%3Anginx/inspect`));
  const accessUpdate = dataPlane.find((request) => request.method === 'POST' && request.path === `/d/${deviceId}/api/containers/c-running/access`);
  assert.ok(accessUpdate, 'API-backed container access updates must be proxied for Remote Devices');
  assert.equal(accessUpdate.deviceId, deviceId);
  assert.equal(JSON.parse(accessUpdate.body ?? '{}').port, 8096);
  for (const request of gateway.requests) {
    assert.equal(request.headers.authorization, undefined, 'Console must not forward its credentials to the Gateway');
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers['x-wincontainer-device'], undefined);
    assert.doesNotMatch(request.body ?? '', /local-only-secret|local\.internal/);
  }

  assert.ok(remoteStub.requests.length + remoteStub.mcpCalls.length >= 15);
  const remoteAccessUpdate = remoteStub.requests.find((request) => request.method === 'POST' && request.path === '/api/containers/c-running/access');
  assert.ok(remoteAccessUpdate, 'Remote companion must receive container access update requests');
  for (const request of remoteStub.requests) {
    assert.equal(request.headers.authorization, `Bearer gateway-managed-token-${deviceId}`);
  }
  for (const call of remoteStub.mcpCalls) {
    assert.equal(call.headers.authorization, `Bearer gateway-managed-token-${deviceId}`);
  }

  const gatewayCountBeforeLocal = gateway.requests.length;
  const localSnapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: 'local' });
  assert.equal(localSnapshot.status, 200, localSnapshot.text);
  assert.equal(localSnapshot.json?.containers?.some((row) => row.Name === 'api-web'), true);
  assert.equal(gateway.requests.length, gatewayCountBeforeLocal, 'Local Device operations must stay direct to Wincontainer');
  assert.ok(localStub.mcpCalls.some((call) => call.method === 'initialize'));
  assert.ok(localStub.mcpCalls.every((call) => call.headers.authorization === 'Bearer local-only-secret'));
});

test('Remote MCP sessions and request ids are isolated per device and evicted when a device is removed', async (t) => {
  const deviceA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const deviceB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const stubA = await startFakeWincontainer();
  const stubB = await startFakeWincontainer();
  const closedGatewayPort = await getFreePort();
  const gateway = await startFakeGateway({
    devices: [{ id: deviceA, displayName: 'Studio PC' }, { id: deviceB, displayName: 'Lab PC' }],
    backends: { [deviceA]: stubA, [deviceB]: stubB },
  });
  const consoleServer = await startConsole({
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
    WINCONTAINER_API_URL: `http://127.0.0.1:${closedGatewayPort}`,
  });
  t.after(async () => { await consoleServer.stop(); await stubA.stop(); await stubB.stop(); await gateway.stop(); });

  const templatesFor = (deviceId) => apiRequest(consoleServer.baseUrl, '/api/templates', { device: deviceId });
  const callsOf = (stub) => stub.mcpCalls.filter((call) => call.method === 'tools/call');
  const initializationsOf = (stub) => stub.mcpCalls.filter((call) => call.method === 'initialize');

  assert.equal((await templatesFor(deviceA)).status, 200);
  assert.equal(initializationsOf(stubA).length, 1);
  assert.equal(initializationsOf(stubA)[0].id, 1);
  assert.deepEqual(callsOf(stubA).map((call) => call.id), [2]);
  assert.equal(initializationsOf(stubB).length, 0);

  assert.equal((await templatesFor(deviceB)).status, 200);
  assert.equal(initializationsOf(stubB).length, 1);
  assert.equal(initializationsOf(stubB)[0].id, 1);
  assert.deepEqual(callsOf(stubB).map((call) => call.id), [2]);
  assert.deepEqual(callsOf(stubA).map((call) => call.id), [2]);

  assert.equal((await templatesFor(deviceA)).status, 200);
  assert.equal(initializationsOf(stubA).length, 1, 'repeated device calls reuse the Gateway-managed MCP session');
  assert.deepEqual(callsOf(stubA).map((call) => call.id), [2, 3]);
  assert.ok(callsOf(stubA).every((call) => call.session === 'stub-session-1'));
  assert.deepEqual(callsOf(stubB).map((call) => call.id), [2]);

  assert.equal((await templatesFor(deviceB)).status, 200);
  assert.equal(initializationsOf(stubB).length, 1);
  assert.deepEqual(callsOf(stubB).map((call) => call.id), [2, 3]);
  assert.ok(callsOf(stubB).every((call) => call.session === 'stub-session-1'));
  assert.deepEqual(callsOf(stubA).map((call) => call.id), [2, 3]);

  const mcpRequests = gateway.requests.filter((request) => request.path.endsWith('/mcp'));
  const deviceARequests = mcpRequests.filter((request) => request.path === `/d/${deviceA}/mcp`);
  const deviceBRequests = mcpRequests.filter((request) => request.path === `/d/${deviceB}/mcp`);
  assert.equal(deviceARequests.length, 4);
  assert.equal(deviceBRequests.length, 4);
  assert.equal(deviceARequests[0].headers['mcp-session-id'], undefined);
  assert.equal(deviceARequests[1].headers['mcp-session-id'], 'stub-session-1');
  assert.match(deviceARequests[1].body, /notifications\/initialized/);
  assert.equal(deviceBRequests[0].headers['mcp-session-id'], undefined);
  assert.equal(deviceBRequests[1].headers['mcp-session-id'], 'stub-session-1');
  assert.match(deviceBRequests[1].body, /notifications\/initialized/);

  const removeA = await apiRequest(consoleServer.baseUrl, `/api/devices/${deviceA}`, { method: 'DELETE', device: null });
  assert.equal(removeA.status, 200, removeA.text);
  assert.equal(removeA.json?.removedDeviceId, deviceA);
  gateway.setNextPairDeviceId(deviceA);
  const reAddA = await apiRequest(consoleServer.baseUrl, '/api/devices', {
    method: 'POST',
    device: null,
    body: { displayName: 'Studio PC', host: '10.0.0.21', port: 5443, pairingCode: '246810', fingerprint: 'SHA256:studio' },
  });
  assert.equal(reAddA.status, 201, reAddA.text);
  assert.equal(reAddA.json?.device?.id, deviceA);

  assert.equal((await templatesFor(deviceA)).status, 200);
  assert.equal(initializationsOf(stubA).length, 2, 'removing a device must evict its Console MCP state so the next call re-initializes');
  assert.equal(initializationsOf(stubA)[0].id, 1);
  assert.equal(initializationsOf(stubA)[1].id, 1);
  assert.deepEqual(callsOf(stubA).map((call) => call.id), [2, 3, 2]);
  assert.equal(callsOf(stubA)[2].session, 'stub-session-2');
  assert.ok(callsOf(stubA)[0].session === 'stub-session-1' && callsOf(stubA)[1].session === 'stub-session-1');

  assert.equal((await templatesFor(deviceB)).status, 200);
  assert.equal(initializationsOf(stubB).length, 1, 'evicting one device must not disturb another device session');
  assert.deepEqual(callsOf(stubB).map((call) => call.id), [2, 3, 4]);
  assert.equal(callsOf(stubB)[2].session, 'stub-session-1');
});

test('Gateway unreachable returns structured console-gateway-unavailable while Local Device keeps working', async (t) => {
  const remoteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const closedGatewayPort = await getFreePort();
  const localStub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_GATEWAY_URL: `http://127.0.0.1:${closedGatewayPort}`,
    WINCONTAINER_API_URL: localStub.baseUrl,
    WINCONTAINER_MCP_URL: `${localStub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'local-only-secret',
    WINCONTAINER_HOST_HEADER: 'local.internal',
  });
  t.after(async () => { await consoleServer.stop(); await localStub.stop(); });

  const expectUnavailable = (response, label) => {
    assert.equal(response.status, 503, `${label}: ${response.text}`);
    assert.equal(response.json?.code, 'console-gateway-unavailable', label);
    assert.equal(typeof response.json?.error, 'string', label);
    assert.ok(response.json.error.length > 0, label);
    assert.doesNotMatch(response.text, /local-only-secret|local\.internal|ECONNREFUSED/i, label);
  };

  for (const [method, route, body] of [
    ['GET', '/api/devices', undefined],
    ['PUT', '/api/devices/active', { deviceId: remoteId }],
    ['POST', '/api/devices', { displayName: 'New Remote', host: '10.0.0.20', port: 5443, pairingCode: '123456', fingerprint: 'SHA256:abc' }],
    ['PUT', `/api/devices/${remoteId}`, { displayName: 'Renamed Remote' }],
    ['DELETE', `/api/devices/${remoteId}`, undefined],
    ['POST', `/api/devices/${remoteId}/test`, {}],
    ['GET', '/api/gateway/startup-task', undefined],
    ['POST', '/api/gateway/startup-task', {}],
    ['GET', `/api/devices/${remoteId}/update`, undefined],
    ['POST', `/api/devices/${remoteId}/update`, { releaseTag: 'latest' }],
  ]) {
    expectUnavailable(await apiRequest(consoleServer.baseUrl, route, { method, device: null, body }), `${method} ${route}`);
  }

  for (const [method, route, body] of [
    ['GET', '/api/snapshot', undefined],
    ['GET', '/api/inspect?id=c-running&type=container', undefined],
    ['GET', '/api/logs?id=c-running', undefined],
    ['POST', '/api/exec', { id: 'c-running', command: 'echo hi' }],
    ['POST', '/api/action', { tool: 'wincontainer_start_container', arguments: { id: 'c-running' } }],
    ['GET', '/api/templates', undefined],
    ['GET', '/api/templates/detail?id=demo', undefined],
    ['GET', '/api/stacks', undefined],
    ['GET', '/api/containers/list', undefined],
    ['POST', '/api/containers/c-running/start', {}],
    ['POST', '/api/containers/c-running/stop', {}],
    ['DELETE', '/api/containers/c-running', undefined],
    ['POST', '/api/containers/c-running/exec', { command: 'echo hi' }],
    ['GET', '/api/containers/c-running/logs', undefined],
    ['GET', '/api/containers/c-running/inspect', undefined],
    ['POST', '/api/containers/c-running/access', { port: 8096 }],
    ['DELETE', '/api/volumes/console-data', undefined],
    ['GET', '/api/images/list', undefined],
    ['GET', '/api/images/sha256%3Anginx/inspect', undefined],
    ['DELETE', '/api/images/sha256%3Anginx', undefined],
    ['POST', '/api/images/pull', { image: 'nginx:latest' }],
  ]) {
    const response = await apiRequest(consoleServer.baseUrl, route, { method, device: remoteId, body });
    assert.equal(response.status, 404, `${method} ${route}: ${response.text}`);
    assert.equal(response.json?.code, 'device-not-found', `${method} ${route}`);
    assert.doesNotMatch(response.json?.error ?? '', new RegExp(remoteId), `${method} ${route}`);
  }

  expectUnavailable(await apiRequest(consoleServer.baseUrl, '/api/diagnostics', { device: remoteId }), 'GET /api/diagnostics');

  const localSnapshot = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: 'local' });
  assert.equal(localSnapshot.status, 200, localSnapshot.text);
  assert.equal(localSnapshot.json?.healthy, true);
  assert.equal(localSnapshot.json?.containers?.some((row) => row.Name === 'api-web'), true);
  for (const route of ['/api/containers/list', '/api/templates', '/api/templates/detail?id=demo', '/api/stacks', '/api/images/list']) {
    const response = await apiRequest(consoleServer.baseUrl, route, { device: 'local' });
    assert.equal(response.status, 200, `${route}: ${response.text}`);
  }
  const localStart = await apiRequest(consoleServer.baseUrl, '/api/containers/c-running/start', { method: 'POST', device: 'local', body: {} });
  assert.equal(localStart.status, 200, localStart.text);
  const localDiagnostics = await apiRequest(consoleServer.baseUrl, '/api/diagnostics', { device: 'local' });
  assert.equal(localDiagnostics.status, 200, localDiagnostics.text);
  assert.equal(localDiagnostics.json?.deviceId, 'local');
  assert.equal(localDiagnostics.json?.isLocal, true);
  assert.equal(localDiagnostics.json?.connectionState, 'ready');
  assert.doesNotMatch(localDiagnostics.text, /local-only-secret|local\.internal|Bearer|authorization/i);
  assert.ok(localStub.mcpCalls.length > 0);
  assert.ok(localStub.requests.length > 0);
  for (const request of localStub.requests) {
    assert.equal(request.headers.authorization, 'Bearer local-only-secret');
    assert.equal(request.headers.host, 'local.internal');
  }
});

test('Console remembers verified Remote Devices and distinguishes unknown ids from known devices when the Gateway is down', async (t) => {
  const gateway = await startFakeGateway();
  const localStub = await startFakeWincontainer();
  const consoleServer = await startConsole({
    WINCONTAINER_API_URL: localStub.baseUrl,
    WINCONTAINER_MCP_URL: `${localStub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'local-only-secret',
    WINCONTAINER_HOST_HEADER: 'local.internal',
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
  });
  t.after(async () => {
    await consoleServer.stop();
    await localStub.stop();
    await gateway.stop();
  });

  const registry = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
  assert.equal(registry.status, 200, registry.text);
  const warmed = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: gateway.defaultRemoteId });
  assert.equal(warmed.status, 502, warmed.text);
  assert.equal(warmed.json?.code, 'device-offline');

  const [removed] = gateway.devices.splice(gateway.devices.findIndex((device) => device.id === gateway.defaultRemoteId), 1);
  assert.equal(removed?.id, gateway.defaultRemoteId);
  const refreshed = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
  assert.equal(refreshed.status, 200, refreshed.text);
  for (const route of ['/api/snapshot', '/api/runtime-stats']) {
    const response = await apiRequest(consoleServer.baseUrl, route, { device: gateway.defaultRemoteId });
    assert.equal(response.status, 404, `${route}: ${response.text}`);
    assert.equal(response.json?.code, 'device-not-found', route);
  }

  gateway.devices.push({ id: gateway.defaultRemoteId, kind: 'remote', displayName: 'Office PC', protocolVersion: '1', state: 'ready', host: '10.0.0.12', port: 5443 });
  const discovered = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: gateway.defaultRemoteId });
  assert.equal(discovered.status, 502, discovered.text);
  assert.equal(discovered.json?.code, 'device-offline');

  await gateway.stop();
  const knownRemote = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: gateway.defaultRemoteId });
  assert.equal(knownRemote.status, 503, knownRemote.text);
  assert.equal(knownRemote.json?.code, 'console-gateway-unavailable');
  const knownLocalOnly = await apiRequest(consoleServer.baseUrl, '/api/runtime-stats', { device: gateway.defaultRemoteId });
  assert.equal(knownLocalOnly.status, 403, knownLocalOnly.text);
  assert.equal(knownLocalOnly.json?.code, 'device-local-only');
  const unknownRemote = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: '33333333-3333-4333-8333-333333333333' });
  assert.equal(unknownRemote.status, 404, unknownRemote.text);
  assert.equal(unknownRemote.json?.code, 'device-not-found');
  const local = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: 'local' });
  assert.equal(local.status, 200, local.text);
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
  const gateway = await startFakeGateway();
  const consoleServer = await startConsole({
    WINCONTAINER_CONSOLE_FIXTURES: '1',
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINERS_SERVICE_TOKEN: 'fixture-test-token',
    WINCONTAINER_HOST_HEADER: 'fixture.internal',
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
  });
  t.after(async () => { await consoleServer.stop(); await stub.stop(); await gateway.stop(); });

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
      assert.equal(json.wincontainerVersion, 'WinContainers WSLC (fixture)');
      assert.equal(json.wslcVersion, 'wslc 2.9.4.0 (fixture)');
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
      assert.equal(json.deviceId, DEMO_DEVICE_ID);
      assert.equal(json.requestedDeviceId, DEMO_DEVICE_ID);
      assert.equal(json.activeDeviceId, DEMO_DEVICE_ID);
      assert.equal(json.deviceName, 'Demo Device');
      assert.equal(json.deviceKind, 'fixture');
      assert.equal(json.isLocal, false);
      assert.equal(json.connectionState, 'ready');
      assert.equal(json.adapter, 'fixture');
      assert.equal(typeof json.restBaseUrl, 'string');
      assert.equal(typeof json.toolCount, 'number');
    }],
    ['/api/gateway/startup-task', (json) => {
      assert.equal(json.installed, null);
      assert.equal(json.state, 'unknown');
      assert.equal(json.taskName, 'Wincontainer Console Gateway');
      assert.match(json.message, /fixture/i);
      assert.equal(json.executablePath, null);
      assert.equal(json.executableExists, false);
      assert.equal(json.runnerPath, null);
      assert.equal(json.runnerExists, false);
    }],
    [`/api/devices/${DEMO_DEVICE_ID}/update`, (json) => {
      assert.equal(json.deviceId, DEMO_DEVICE_ID);
      assert.equal(json.status, 'idle');
      assert.match(json.message, /Fixture Mode/i);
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

  const fixtureTemplateDetail = await apiRequest(consoleServer.baseUrl, '/api/templates/detail?id=demo', { device: DEMO_DEVICE_ID });
  assert.equal(fixtureTemplateDetail.status, 404);
  assert.equal(fixtureTemplateDetail.json?.code, 'fixture-resource-not-found');
  assertFixtureResponse(fixtureTemplateDetail, '/api/templates/detail?id=demo');
  const fixtureTemplateDetailMissingId = await apiRequest(consoleServer.baseUrl, '/api/templates/detail', { device: DEMO_DEVICE_ID });
  assert.equal(fixtureTemplateDetailMissingId.status, 400);
  assert.match(fixtureTemplateDetailMissingId.json?.error ?? '', /template id is required/i);

  const mutations = [
    ['POST', '/api/exec', { id: 'demo-7f3a', command: 'echo hi' }, DEMO_DEVICE_ID],
    ['POST', '/api/action', { tool: 'wincontainer_start_container', arguments: { id: 'demo-44c1' } }, DEMO_DEVICE_ID],
    ['POST', '/api/stacks/review', { name: 'demo', operation: 'Up' }, DEMO_DEVICE_ID],
    ['POST', '/api/stacks/apply', { name: 'demo', operation: 'Up', reviewToken: 'x' }, DEMO_DEVICE_ID],
    ['POST', '/api/stacks/import', { name: 'demo', yaml: 'services: {}' }, DEMO_DEVICE_ID],
    ['POST', '/api/templates/preview', { templateId: 'demo', parameters: {} }, DEMO_DEVICE_ID],
    ['POST', '/api/templates/install', { previewId: 'stub-preview-1', allow: true, secrets: {} }, DEMO_DEVICE_ID],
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
    ['POST', '/api/gateway/startup-task', undefined, null],
    ['POST', `/api/devices/${DEMO_DEVICE_ID}/update`, { releaseTag: 'latest' }, null],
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
    assert.equal(response.json?.code, 'device-not-found', `device ${device}`);
    assert.doesNotMatch(response.text, /demo-7f3a|wincontainer-console|console-data/i, `device ${device} must not fall back`);
  }
  const missingHeader = await apiRequest(consoleServer.baseUrl, '/api/snapshot', { device: null });
  assert.equal(missingHeader.status, 400);
  assert.equal(missingHeader.json?.code, 'device-required');
  assertFixtureResponse(missingHeader, 'missing header');
  const unknownMutation = await apiRequest(consoleServer.baseUrl, '/api/containers/demo-7f3a/start', { method: 'POST', device: 'local', body: {} });
  assert.equal(unknownMutation.status, 404);
  assert.equal(unknownMutation.json?.code, 'device-not-found');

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
  assert.equal(gateway.requests.length, 0, 'Fixture Mode must not contact the Gateway');
});

test('Fixture Mode diagnostics exposes the same documented device identity fields as live diagnostics', async (t) => {
  const stub = await startFakeWincontainer();
  const gateway = await startFakeGateway();
  const liveConsole = await startConsole({
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
  });
  const fixtureConsole = await startConsole({
    WINCONTAINER_CONSOLE_FIXTURES: '1',
    WINCONTAINER_API_URL: stub.baseUrl,
    WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
    WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
  });
  t.after(async () => {
    await fixtureConsole.stop();
    await liveConsole.stop();
    await stub.stop();
    await gateway.stop();
  });

  const live = await apiRequest(liveConsole.baseUrl, '/api/diagnostics', { device: 'local' });
  const fixture = await apiRequest(fixtureConsole.baseUrl, '/api/diagnostics', { device: DEMO_DEVICE_ID });
  assert.equal(live.status, 200, live.text);
  assert.equal(fixture.status, 200, fixture.text);
  const documentedFields = [
    'deviceId',
    'requestedDeviceId',
    'activeDeviceId',
    'deviceName',
    'deviceKind',
    'isLocal',
    'connectionState',
    'gatewayVersion',
    'wincontainerVersion',
    'wslcVersion',
  ];
  for (const field of documentedFields) {
    assert.ok(Object.hasOwn(live.json, field), `live diagnostics missing ${field}`);
    assert.ok(Object.hasOwn(fixture.json, field), `fixture diagnostics missing ${field}`);
    assert.equal(typeof fixture.json[field], typeof live.json[field], `fixture diagnostics type parity for ${field}`);
  }
  assert.equal(fixture.json.fixture, true);
  assert.equal(fixture.json.source, 'fixture');
  assertFixtureResponse(fixture, 'fixture diagnostics parity');
});

test('Fixture Mode stays off unless WINCONTAINER_CONSOLE_FIXTURES is exactly 1', async (t) => {
  const gateway = await startFakeGateway();
  t.after(() => gateway.stop());
  for (const value of ['0', 'true', '1 ', '']) {
    const stub = await startFakeWincontainer();
    const consoleServer = await startConsole({
      WINCONTAINER_CONSOLE_FIXTURES: value,
      WINCONTAINER_API_URL: stub.baseUrl,
      WINCONTAINER_MCP_URL: `${stub.baseUrl}/mcp`,
      WINCONTAINER_GATEWAY_URL: gateway.baseUrl,
    });
    try {
      gateway.clear();
      const registry = await apiRequest(consoleServer.baseUrl, '/api/devices', { device: null });
      assert.equal(registry.status, 200, `value ${JSON.stringify(value)}`);
      assert.equal(registry.headers.get(FIXTURE_HEADER), null, `value ${JSON.stringify(value)}`);
      assert.equal(registry.json?.activeDeviceId, 'local');
      assert.ok(registry.json?.devices?.some((device) => device.id === 'local'));
      assert.ok(gateway.requests.some((request) => request.method === 'GET' && request.path === '/api/devices'));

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

function canTcpConnect(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.end();
      resolve(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

test('Console binds loopback by default and warns when WINCONTAINER_CONSOLE_BIND overrides it', async () => {
  const defaultServer = await startConsole();
  try {
    assert.match(defaultServer.output(), new RegExp(`wincontainer console listening on 127\\.0\\.0\\.1:${defaultServer.port}`));
    assert.doesNotMatch(defaultServer.output(), /no built-in authentication/i);
    assert.equal(await canTcpConnect('127.0.0.1', defaultServer.port), true);
    assert.equal(await canTcpConnect('127.0.0.2', defaultServer.port), false, 'default bind must not listen on non-loopback addresses');
    const health = await apiRequest(defaultServer.baseUrl, '/healthz', { device: null });
    assert.equal(health.status, 200);
  } finally {
    await defaultServer.stop();
  }

  const overrideServer = await startConsole({ WINCONTAINER_CONSOLE_BIND: '0.0.0.0' });
  try {
    assert.match(overrideServer.output(), new RegExp(`wincontainer console listening on 0\\.0\\.0\\.0:${overrideServer.port}`));
    assert.match(overrideServer.output(), /WARNING:.*no built-in authentication.*must not be exposed/i);
    assert.equal(await canTcpConnect('127.0.0.2', overrideServer.port), true, 'explicit bind override must use the requested address');
    const health = await apiRequest(overrideServer.baseUrl, '/healthz', { device: null });
    assert.equal(health.status, 200);
  } finally {
    await overrideServer.stop();
  }
});

after(() => {});
