import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';

const DEFAULT_REMOTE_ID = '11111111-1111-4111-8111-111111111111';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function notFound(res) {
  return json(res, 404, { error: 'The requested device is not in the registry.', code: 'device-not-found' });
}

export async function startFakeGateway(options = {}) {
  const requests = [];
  const defaultRemotes = [
    { id: DEFAULT_REMOTE_ID, displayName: 'Office PC', host: '10.0.0.12', port: 5443 },
  ];
  const devices = [
    { id: 'local', kind: 'local', displayName: 'This PC' },
    ...(options.devices ?? defaultRemotes).map((device) => ({ kind: 'remote', protocolVersion: '1', state: 'ready', ...device })),
  ];
  let activeDeviceId = options.activeDeviceId ?? 'local';
  let nextPairDeviceId = null;
  let gatewayDown = !!options.down;
  let startupTaskInstalled = options.startupTaskInstalled ?? false;
  let startupTaskStateOverride = options.startupTaskState ?? null;
  let startupTaskInstallCount = 0;
  const updateJobs = new Map();
  const updateScenarios = new Map();
  const updateDefaults = {
    autoAdvance: options.updateAutoAdvance ?? true,
    steps: options.updateSteps ?? ['queued', 'downloading', 'sending', 'restarting', 'completed'],
    initialStatus: options.updateInitialStatus ?? 'queued',
    version: options.updateVersion ?? '3.2.0',
    currentVersion: options.updateCurrentVersion ?? '3.1.4',
  };
  for (const [deviceId, job] of Object.entries(options.updateJobs ?? {})) {
    updateJobs.set(deviceId, { deviceId, ...job });
  }

  function cloneJob(job) {
    if (!job) return undefined;
    return JSON.parse(JSON.stringify(job));
  }

  function updateScenarioFor(deviceId) {
    return updateScenarios.get(deviceId) ?? {};
  }

  function applyUpdateFailure(job, scenario) {
    job.status = 'failed';
    job.error = scenario.failError ?? 'Remote Agent update failed.';
    job.code = scenario.failCode ?? 'update-failed';
    job.completedAt = new Date().toISOString();
  }

  function advanceUpdateJob(deviceId, job, scenario = updateScenarioFor(deviceId)) {
    const steps = Array.isArray(scenario.steps) ? scenario.steps : updateDefaults.steps;
    const index = steps.indexOf(job.status);
    if (index < 0 || index >= steps.length - 1) return false;
    const nextStatus = steps[index + 1];
    job.updatedAt = new Date().toISOString();
    if (nextStatus === 'failed') {
      applyUpdateFailure(job, scenario);
    } else {
      job.status = nextStatus;
      if (nextStatus === 'completed') {
        job.completedAt = new Date().toISOString();
        job.currentVersion = job.version;
        const device = findDevice(deviceId);
        if (device) device.agentVersion = job.version;
      }
    }
    return true;
  }

  function updateJobPayload(job) {
    const copy = cloneJob(job);
    if (!copy) return undefined;
    for (const key of Object.keys(copy)) {
      if (copy[key] === null || copy[key] === undefined) delete copy[key];
    }
    return copy;
  }

  function handleDeviceUpdate(req, res, deviceId, bodyText) {
    const device = findDevice(deviceId);
    if (device && device.kind === 'local') {
      return json(res, 400, {
        error: 'The local device cannot be updated through the remote update endpoint.',
        code: 'local-device-unsupported',
      });
    }
    if (!device) return notFound(res);
    const scenario = updateScenarioFor(deviceId);
    if (req.method === 'GET') {
      if (scenario.getError) {
        const getError = scenario.getError;
        if (getError.once) delete scenario.getError;
        return json(res, getError.status ?? 500, getError.body ?? { error: 'Update status lookup failed.', code: 'update-failed' });
      }
      const job = updateJobs.get(deviceId);
      if (!job) return json(res, 200, { deviceId, status: 'idle' });
      const autoAdvance = scenario.autoAdvance ?? updateDefaults.autoAdvance;
      if (autoAdvance && ['queued', 'downloading', 'sending', 'restarting'].includes(job.status)) {
        advanceUpdateJob(deviceId, job, scenario);
      }
      return json(res, 200, updateJobPayload(job));
    }
    const parsed = bodyText.trim() === '' ? {} : parseJson(bodyText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json(res, 400, { error: 'A valid JSON request body is required.', code: 'invalid-request' });
    }
    if (parsed.releaseTag !== undefined && parsed.releaseTag !== null && typeof parsed.releaseTag !== 'string') {
      return json(res, 400, { error: 'A valid JSON request body is required.', code: 'invalid-request' });
    }
    const rawTag = typeof parsed.releaseTag === 'string' ? parsed.releaseTag.trim() : '';
    const requestedTag = rawTag === '' || rawTag.toLowerCase() === 'latest' ? 'latest' : rawTag;
    if (requestedTag !== 'latest' && !/^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$/.test(requestedTag)) {
      return json(res, 400, {
        error: "The release tag must be 'latest' or a semantic version tag such as v1.2.3.",
        code: 'invalid-release-tag',
      });
    }
    const recorded = requests[requests.length - 1];
    if (recorded && recorded.method === 'POST' && recorded.path.endsWith(`/api/devices/${encodeURIComponent(deviceId)}/update`)) {
      recorded.releaseTag = requestedTag;
    }
    const existing = updateJobs.get(deviceId);
    if (existing && ['queued', 'downloading', 'sending', 'restarting'].includes(existing.status)) {
      return json(res, 409, { error: 'An update is already in progress for this device.', code: 'update-in-progress' });
    }
    const version = scenario.version ?? updateDefaults.version ?? '3.2.0';
    const releaseTag = requestedTag === 'latest' ? `v${version}` : requestedTag;
    const normalizedVersion = releaseTag.replace(/^v/, '');
    const now = new Date().toISOString();
    const job = {
      jobId: randomUUID(),
      deviceId,
      status: scenario.initialStatus ?? updateDefaults.initialStatus ?? 'queued',
      requestedTag,
      releaseTag,
      version: normalizedVersion,
      currentVersion: scenario.currentVersion ?? updateDefaults.currentVersion ?? '3.1.4',
      createdAt: now,
      updatedAt: now,
    };
    if (job.status === 'failed') applyUpdateFailure(job, scenario);
    if (job.status === 'completed') {
      job.completedAt = now;
      job.currentVersion = job.version;
      device.agentVersion = job.version;
    }
    updateJobs.set(deviceId, job);
    return json(res, 202, updateJobPayload(job));
  }

  function startupTaskPayload() {
    const state = startupTaskStateOverride ?? (startupTaskInstalled ? 'installed' : 'not-installed');
    return {
      installed: state === 'installed' ? true : state === 'not-installed' ? false : null,
      state,
      taskName: 'Wincontainer Console Gateway',
      message: state === 'installed'
        ? 'The per-user Wincontainer Console Gateway startup task is installed.'
        : state === 'not-installed'
          ? 'The per-user Wincontainer Console Gateway startup task is not installed.'
          : 'The Wincontainer Console Gateway startup task status is unknown.',
      executablePath: 'C:\\Program Files\\Wincontainer\\Console\\wincontainer-console-host.exe',
      executableExists: true,
      runnerPath: 'C:\\Users\\test\\AppData\\Local\\Wincontainer\\ConsoleGateway\\run-console-gateway.ps1',
      runnerExists: state === 'installed',
    };
  }
  const gatewayVersion = Object.hasOwn(options, 'gatewayVersion')
    ? options.gatewayVersion
    : { product: 'Wincontainer Console', version: '3.1.4', protocolVersion: '1' };
  const errors = [];
  const deviceErrors = new Map();
  const probeSpecs = new Map(Object.entries(options.probes ?? {}));

  function probeBody(id) {
    const spec = probeSpecs.get(id) ?? {};
    const legacy = spec.legacyProbe === true;
    const body = { deviceId: id, state: spec.state ?? 'ready' };
    if (spec.wincontainerVersion !== undefined) body.wincontainerVersion = spec.wincontainerVersion;
    else if (!spec.omitVersion) body.wincontainerVersion = '1.0.0';
    if (spec.wslcVersion !== undefined) body.wslcVersion = spec.wslcVersion;
    else if (!spec.omitVersion && !legacy) body.wslcVersion = 'wslc 2.9.4.0';
    const reportedGatewayVersion = gatewayVersion && typeof gatewayVersion === 'object' && typeof gatewayVersion.version === 'string'
      ? gatewayVersion.version
      : null;
    if (spec.gatewayVersion !== undefined) body.gatewayVersion = spec.gatewayVersion;
    else if (!spec.omitVersion && !legacy && reportedGatewayVersion) body.gatewayVersion = reportedGatewayVersion;
    if (spec.agentVersion !== undefined) body.agentVersion = spec.agentVersion;
    if (spec.containerCount !== undefined) body.containerCount = spec.containerCount;
    else if (!spec.omitVersion) body.containerCount = 2;
    return body;
  }

  async function sendProbe(res, id) {
    const spec = probeSpecs.get(id);
    const delayMs = spec?.delayMs ?? options.probeDelayMs ?? 0;
    if (delayMs > 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
        res.on('close', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (res.writableEnded || res.destroyed) return;
    if (spec?.error) {
      json(res, spec.error.status ?? 502, spec.error.body ?? { error: 'Remote device is offline.', code: 'device-offline' });
      return;
    }
    json(res, 200, probeBody(id));
  }

  const backends = new Map();
  for (const device of devices) {
    if (device.kind === 'remote' && options.backend) backends.set(device.id, options.backend);
  }
  for (const [id, backend] of Object.entries(options.backends ?? {})) backends.set(id, backend);

  function findDevice(id) {
    return devices.find((device) => device.id === id);
  }

  function record(req, url, bodyText, extra = {}) {
    const entry = {
      method: req.method,
      path: url.pathname,
      query: url.search,
      headers: { ...req.headers },
      body: bodyText,
      ...extra,
    };
    requests.push(entry);
    return entry;
  }

  const server = createServer(async (req, res) => {
    const bodyText = await readBody(req);
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    const dataMatch = path.match(/^\/d\/([^/]+)(\/.*)?$/);
    if (dataMatch) {
      const deviceId = decodeURIComponent(dataMatch[1]);
      const restPath = dataMatch[2] || '/';
      record(req, url, bodyText, { deviceId, dataPlane: true });
      if (gatewayDown) return json(res, 502, { error: 'Gateway is shutting down', code: 'device-offline' });
      if (!findDevice(deviceId) || findDevice(deviceId).kind === 'local') {
        return notFound(res);
      }
      const scripted = deviceErrors.get(deviceId);
      if (scripted) return json(res, scripted.status, scripted.body);
      const backend = backends.get(deviceId);
      if (!backend) return json(res, 502, { error: 'Remote device is offline', code: 'device-offline' });
      const target = new URL((restPath.startsWith('/mcp') ? backend.mcpUrl : `${backend.baseUrl}${restPath}${url.search}`));
      const headers = {};
      if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
      if (req.headers['accept']) headers['Accept'] = req.headers['accept'];
      if (req.headers['mcp-session-id']) headers['Mcp-Session-Id'] = req.headers['mcp-session-id'];
      headers.Authorization = `Bearer gateway-managed-token-${deviceId}`;
      let upstream;
      try {
        upstream = await fetch(target, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyText,
        });
      } catch {
        return json(res, 502, { error: 'Remote device is offline', code: 'device-offline' });
      }
      const responseBody = Buffer.from(await upstream.arrayBuffer());
      const responseHeaders = {};
      for (const name of ['content-type', 'mcp-session-id']) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders[name] = value;
      }
      res.writeHead(upstream.status, responseHeaders);
      res.end(responseBody);
      return;
    }

    record(req, url, bodyText, { management: true });
    if (gatewayDown) {
      return json(res, 503, { error: 'Gateway down', code: 'console-gateway-unavailable' });
    }

    const scripted = errors.findIndex((entry) => entry.method === req.method && entry.path === path);
    if (scripted >= 0) {
      const [entry] = errors.splice(scripted, 1);
      if (entry.raw !== undefined) {
        res.writeHead(entry.status, { 'Content-Type': entry.contentType ?? 'text/html; charset=utf-8', ...(entry.headers ?? {}) });
        res.end(entry.raw);
        return;
      }
      return json(res, entry.status, entry.body);
    }

    if (path === '/api/gateway/version' && req.method === 'GET') {
      if (!gatewayVersion) return notFound(res);
      return json(res, 200, gatewayVersion);
    }

    if (path === '/api/gateway/startup-task' && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'POST') {
        startupTaskInstalled = true;
        startupTaskStateOverride = null;
        startupTaskInstallCount += 1;
      }
      return json(res, 200, startupTaskPayload());
    }

    if (path === '/api/devices' && req.method === 'GET') {
      if (!findDevice(activeDeviceId)) activeDeviceId = 'local';
      return json(res, 200, {
        activeDeviceId,
        devices: devices.map((device) => ({ ...device })),
      });
    }

    if (path === '/api/devices/active' && req.method === 'PUT') {
      const body = parseJson(bodyText);
      if (!body || typeof body.deviceId !== 'string' || body.deviceId.trim() === '') {
        return json(res, 400, { error: 'Device id is required.', code: 'invalid-request' });
      }
      if (body.deviceId !== 'local' && !UUID_RE.test(body.deviceId)) {
        return json(res, 400, { error: 'The active device request is invalid.', code: 'invalid-request' });
      }
      if (!findDevice(body.deviceId)) {
        return notFound(res);
      }
      activeDeviceId = body.deviceId;
      return json(res, 200, { activeDeviceId });
    }

    if (path === '/api/devices' && req.method === 'POST') {
      const body = parseJson(bodyText);
      if (!body || typeof body.displayName !== 'string' || body.displayName.trim() === '' || typeof body.host !== 'string' || typeof body.pairingCode !== 'string' || typeof body.fingerprint !== 'string') {
        return json(res, 400, { error: 'The add device request is invalid.', code: 'invalid-request' });
      }
      const id = nextPairDeviceId ?? randomUUID();
      nextPairDeviceId = null;
      const device = {
        id,
        kind: 'remote',
        displayName: body.displayName,
        host: body.host,
        port: typeof body.port === 'number' ? body.port : 5443,
        protocolVersion: '1',
        state: 'ready',
      };
      const existing = devices.findIndex((item) => item.id === id);
      if (existing >= 0) devices[existing] = device;
      else devices.push(device);
      if (options.backend) backends.set(id, options.backend);
      else if (options.backends?.[id]) backends.set(id, options.backends[id]);
      return json(res, existing >= 0 ? 200 : 201, { device, test: probeBody(id) });
    }

    const updateMatch = path.match(/^\/api\/devices\/([^/]+)\/update$/);
    if (updateMatch && (req.method === 'GET' || req.method === 'POST')) {
      return handleDeviceUpdate(req, res, decodeURIComponent(updateMatch[1]), bodyText);
    }

    const testMatch = path.match(/^\/api\/devices\/([^/]+)\/test$/);
    if (testMatch && req.method === 'POST') {
      const id = decodeURIComponent(testMatch[1]);
      const device = findDevice(id);
      if (device && device.kind === 'local') {
        return json(res, 400, { error: 'The local device does not use a remote connection test.', code: 'invalid-request' });
      }
      if (!device) {
        return notFound(res);
      }
      const scripted = deviceErrors.get(id);
      if (scripted) return json(res, scripted.status, scripted.body);
      await sendProbe(res, id);
      return;
    }

    const deviceMatch = path.match(/^\/api\/devices\/([^/]+)$/);
    if (deviceMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      const id = decodeURIComponent(deviceMatch[1]);
      const device = findDevice(id);
      if (!device) {
        return notFound(res);
      }
      if (device.kind === 'local') {
        return json(res, 403, { error: 'The local device cannot be edited or removed.', code: 'local-device-immutable' });
      }
      if (req.method === 'DELETE') {
        devices.splice(devices.indexOf(device), 1);
        backends.delete(id);
        if (activeDeviceId === id) activeDeviceId = 'local';
        return json(res, 200, { removedDeviceId: id, activeDeviceId });
      }
      const body = parseJson(bodyText);
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || !['displayName', 'host', 'port'].some((key) => body[key] !== undefined)) {
        return json(res, 400, { error: 'The edit device request is invalid.', code: 'invalid-request' });
      }
      if (body.displayName !== undefined && (typeof body.displayName !== 'string' || body.displayName.trim() === '')) {
        return json(res, 400, { error: 'The edit device request is invalid.', code: 'invalid-request' });
      }
      if (body.host !== undefined && (typeof body.host !== 'string' || body.host.trim() === '')) {
        return json(res, 400, { error: 'The edit device request is invalid.', code: 'invalid-request' });
      }
      if (body.port !== undefined && (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535)) {
        return json(res, 400, { error: 'The edit device request is invalid.', code: 'invalid-request' });
      }
      const nextDisplayName = body.displayName !== undefined ? body.displayName : device.displayName;
      const nextHost = body.host !== undefined ? body.host : device.host;
      const nextPort = body.port !== undefined ? body.port : (device.port ?? 5443);
      const addressChanged = nextHost !== device.host || nextPort !== (device.port ?? 5443);
      if (!addressChanged) {
        device.displayName = nextDisplayName;
        device.host = nextHost;
        device.port = nextPort;
        return json(res, 200, { device: { ...device } });
      }
      const spec = probeSpecs.get(id);
      if (spec?.error && (spec.error.status === 409 || spec.error.body?.code === 'identity-changed')) {
        return json(res, 409, spec.error.body ?? { error: 'The presented certificate does not match the pinned identity.', code: 'identity-changed' });
      }
      device.displayName = nextDisplayName;
      device.host = nextHost;
      device.port = nextPort;
      if (spec?.error) {
        return json(res, 200, { device: { ...device }, test: { deviceId: id, state: spec.error.body?.code ?? 'device-offline' } });
      }
      return json(res, 200, { device: { ...device }, test: probeBody(id) });
    }

    return json(res, 404, { error: `unhandled stub gateway route ${req.method} ${path}`, code: 'not-found' });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    devices,
    defaultRemoteId: DEFAULT_REMOTE_ID,
    get activeDeviceId() { return activeDeviceId; },
    get startupTaskInstalled() { return startupTaskInstalled; },
    get startupTaskInstallCount() { return startupTaskInstallCount; },
    setStartupTaskState(state) {
      startupTaskStateOverride = state;
      startupTaskInstalled = state === 'installed';
    },
    clear() { requests.length = 0; },
    setDeviceError(deviceId, error) { deviceErrors.set(deviceId, error); },
    clearDeviceError(deviceId) { deviceErrors.delete(deviceId); },
    setProbe(deviceId, spec) {
      if (spec == null) probeSpecs.delete(deviceId);
      else probeSpecs.set(deviceId, spec);
    },
    setUpdateJob(deviceId, job) {
      if (job == null) updateJobs.delete(deviceId);
      else updateJobs.set(deviceId, { deviceId, ...job });
    },
    getUpdateJob(deviceId) { return updateJobPayload(updateJobs.get(deviceId)); },
    setUpdateScenario(deviceId, scenario) {
      if (scenario == null) updateScenarios.delete(deviceId);
      else updateScenarios.set(deviceId, { ...scenario });
    },
    advanceUpdate(deviceId) {
      const job = updateJobs.get(deviceId);
      if (!job) return undefined;
      advanceUpdateJob(deviceId, job, updateScenarioFor(deviceId));
      return updateJobPayload(job);
    },
    setDown(value) { gatewayDown = !!value; },
    setNextPairDeviceId(deviceId) { nextPairDeviceId = deviceId; },
    failNext(method, path, status, body) { errors.push({ method, path, status, body }); },
    failNextRaw(method, path, status, raw, contentType = 'text/html; charset=utf-8') { errors.push({ method, path, status, raw, contentType }); },
    async stop() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
