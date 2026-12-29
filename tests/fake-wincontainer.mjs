import { createServer } from 'node:http';
import { once } from 'node:events';

const CONTAINERS = [
  { ID: 'c-running', Names: 'api-web', Image: 'nginx:latest', State: 'running', Status: 'Up 2 hours', Ports: '127.0.0.1:8096->80/tcp', Labels: '', CreatedAt: '2026-12-27 10:00:00 +0000 UTC', Command: 'nginx' },
  { ID: 'c-stopped', Names: 'worker', Image: 'alpine:latest', State: 'exited', Status: 'Exited (0) 2 hours ago', Ports: '', Labels: '', CreatedAt: '2026-12-27 09:00:00 +0000 UTC', Command: '' },
];
const IMAGES = [
  { ID: 'sha256:nginx', Repository: 'nginx', Tag: 'latest', Size: '161MB', CreatedAt: '2026-12-27 09:00:00 +0000 UTC' },
  { ID: 'sha256:alpine', Repository: 'alpine', Tag: 'latest', Size: '8MB', CreatedAt: '2026-12-27 08:00:00 +0000 UTC' },
];
const NETWORKS = [{ ID: 'net-bridge', Name: 'bridge', Driver: 'bridge' }];
const VOLUMES = [{ Name: 'console-data', Driver: 'guest' }];

const TEMPLATE_CATALOG = { identity: 'wincontainer.first-party', revision: 'fake-revision-1' };
const TEMPLATE_SUMMARIES = [
  { id: 'demo', name: 'Demo', description: 'Demo template', category: 'web', verification: { status: 'unknown' }, installability: { status: 'installable', reason: '' } },
  { id: 'postgres', name: 'Postgres', description: 'PostgreSQL database', category: 'database', verification: { status: 'unknown' }, installability: { status: 'installable', reason: '' } },
  { id: 'mysql', name: 'MySQL', description: 'MySQL database without a published install definition', category: 'database', verification: { status: 'unknown' }, installability: { status: 'not_installable', reason: 'No versioned installable definition was found for this template.' } },
];
const TEMPLATE_DETAILS = {
  demo: {
    id: 'demo',
    name: 'Demo',
    description: 'Demo template',
    category: 'web',
    website: 'https://example.test/demo',
    documentationUrls: ['https://example.test/demo/docs'],
    setupNotes: ['Review the install parameters before starting.'],
    access: { urls: ['http://localhost:18080'], ports: [{ service: 'web', host: 18080, container: 80, protocol: 'tcp' }] },
    verification: { status: 'unknown' },
    installability: { status: 'installable', reason: '' },
    install: {
      schemaVersion: 1,
      image: `nginx:latest@sha256:${'a'.repeat(64)}`,
      service: { name: 'web', containerName: 'demo-web', ports: [{ container: 80, protocol: 'tcp' }], volumes: [] },
      parameters: [
        { name: 'container_name', label: 'Container name', type: 'string', target: 'container_name', required: false, default: 'demo-web', maxLength: 63 },
        { name: 'port', label: 'Host port', type: 'port', target: 'host_port', required: false, default: '18080', servicePort: 80 },
      ],
      requiredSecrets: [],
      readiness: { kind: 'http', port: 80, path: '/', expectedStatus: 200 },
    },
  },
  postgres: {
    id: 'postgres',
    name: 'Postgres',
    description: 'PostgreSQL database',
    category: 'database',
    website: 'https://www.postgresql.org/',
    documentationUrls: ['https://www.postgresql.org/docs/'],
    setupNotes: ['Set POSTGRES_PASSWORD before starting.'],
    access: { urls: [], ports: [{ service: 'db', host: 15432, container: 5432, protocol: 'tcp' }] },
    verification: { status: 'unknown' },
    installability: { status: 'installable', reason: '' },
    install: {
      schemaVersion: 1,
      image: `postgres:17@sha256:${'b'.repeat(64)}`,
      service: { name: 'db', containerName: 'postgres-db', ports: [{ container: 5432, protocol: 'tcp' }], volumes: [{ name: 'postgres-data', containerPath: '/var/lib/postgresql/data' }] },
      parameters: [
        { name: 'container_name', label: 'Container name', type: 'string', target: 'container_name', required: false, default: 'postgres-db', maxLength: 63 },
        { name: 'port', label: 'Host port', type: 'port', target: 'host_port', required: false, default: '15432', servicePort: 5432 },
      ],
      requiredSecrets: ['POSTGRES_PASSWORD'],
      readiness: { kind: 'tcp', port: 5432 },
    },
  },
  mysql: {
    id: 'mysql',
    name: 'MySQL',
    description: 'MySQL database without a published install definition',
    category: 'database',
    website: '',
    documentationUrls: [],
    setupNotes: [],
    access: { urls: [], ports: [] },
    verification: { status: 'unknown' },
    installability: { status: 'not_installable', reason: 'No versioned installable definition was found for this template.' },
  },
};
const LEGACY_TEMPLATE_SUMMARIES = [
  { id: 'demo', name: 'Demo', description: 'Demo template', category: 'web', services: [{ containerName: 'demo', image: 'nginx:latest' }] },
];
const LEGACY_TEMPLATE_DETAIL = {
  id: 'demo',
  name: 'Demo',
  description: 'Demo template',
  category: 'web',
  website: 'https://example.test/demo',
  metadata: {
    verification: 'verified',
    access: { urls: ['http://localhost:8080'], ports: [] },
    credentials: [{ service: 'demo', name: 'API_TOKEN', provenance: 'generated', insecure_demo_default: false }],
    volumes: [],
    setup_notes: ['Legacy setup note'],
    documentation_urls: ['https://example.test/docs'],
  },
  services: [{ containerName: 'demo', image: 'nginx:latest', ports: ['8080:80'], volumes: [], env: ['DEMO=1'] }],
};
function templateEnvelope(tool, inner, { success = true, failure = null, guidance = null } = {}) {
  return {
    session: { id: 'fake-session' },
    tool,
    success,
    result: success ? JSON.stringify(inner) : null,
    guidance,
    validation: null,
    failure,
  };
}
function searchTemplatesEnvelope() {
  return templateEnvelope('search_templates', { catalog: TEMPLATE_CATALOG, count: TEMPLATE_SUMMARIES.length, templates: TEMPLATE_SUMMARIES });
}
function getTemplateEnvelope(args) {
  const templateId = args?.templateId ?? '';
  const template = TEMPLATE_DETAILS[templateId];
  if (!template) {
    return templateEnvelope('get_template', null, {
      success: false,
      failure: { reason: 'template_not_found', templateId },
      guidance: 'Use search_templates to list the stable IDs in the current catalog.',
    });
  }
  return templateEnvelope('get_template', { catalog: TEMPLATE_CATALOG, template });
}

const TOOL_RESULTS = {
  health_check: { json: { ok: true } },
  get_version: { text: 'wslc 2.9.4.0' },
  list_containers: { ndjson: CONTAINERS },
  list_images: { ndjson: IMAGES },
  list_networks: { ndjson: NETWORKS },
  list_volumes: { ndjson: VOLUMES },
  inspect_container: { json: { Id: 'c-running', Name: '/api-web', Config: { Env: ['A=B'], Cmd: ['nginx'] } } },
  inspect_image: { json: { Id: 'sha256:nginx', RepoTags: ['nginx:latest'] } },
  inspect_volume: { json: { Name: 'console-data' } },
  get_container_logs: { text: 'line one\nline two' },
  exec_command: { text: 'hello from exec' },
  start_container: { text: 'started c-running' },
  stop_container: { text: 'stopped c-running' },
  remove_container: { text: 'removed c-running' },
  pull_image: { text: 'pulled nginx:latest' },
  list_stacks: { ndjson: [] },
};

function json(res, status, value, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

function createHold(match) {
  let arrivedResolve;
  const arrived = new Promise((resolve) => { arrivedResolve = resolve; });
  let releaseResolve;
  const released = new Promise((resolve) => { releaseResolve = resolve; });
  return {
    match,
    remaining: 1,
    arrived,
    released,
    markArrived(record) { arrivedResolve(record); },
    release() { releaseResolve(); },
  };
}

export async function startFakeWincontainer(options = {}) {
  const requests = [];
  const mcpCalls = [];
  const holds = [];
  let nextSession = 1;
  const activeSessions = new Map();
  const containers = options.containers ?? CONTAINERS;
  const images = options.images ?? IMAGES;
  const networks = options.networks ?? NETWORKS;
  const volumes = options.volumes ?? VOLUMES;
  const wslcVersion = options.wslcVersion ?? '2.9.4.0';
  const appVersion = options.appVersion ?? 'WinContainers WSLC';
  const legacyTemplates = options.templateMode === 'legacy' || options.legacyTemplates === true;
  const tools = {
    ...TOOL_RESULTS,
    health_check: options.healthCheck ?? { json: { ok: options.healthy !== false, wslcVersion: `wslc ${wslcVersion}`, appVersion } },
    get_version: { text: `wslc ${wslcVersion}` },
    list_containers: { ndjson: containers },
    list_images: { ndjson: images },
    list_networks: { ndjson: networks },
    list_volumes: { ndjson: volumes },
    search_templates: legacyTemplates
      ? { json: { catalog: { identity: 'test', revision: 1 }, templates: LEGACY_TEMPLATE_SUMMARIES } }
      : { json: searchTemplatesEnvelope() },
    get_template: legacyTemplates
      ? { json: { catalog: { identity: 'test', revision: 1 }, template: LEGACY_TEMPLATE_DETAIL } }
      : (args) => ({ json: getTemplateEnvelope(args) }),
    ...(options.toolResults ?? {}),
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://localhost');
    const record = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: { ...req.headers },
      body: bodyText,
    };
    requests.push(record);

    const hold = holds.find((item) => item.remaining > 0 && item.match(record));
    if (hold) {
      hold.remaining -= 1;
      hold.markArrived(record);
      await hold.released;
    }

    if (url.pathname === '/mcp') {
      let payload;
      try { payload = JSON.parse(bodyText); } catch { return json(res, 400, { error: 'invalid json' }); }
      const sessionHeader = req.headers['mcp-session-id'];
      if (payload.method === 'initialize') {
        const session = `stub-session-${nextSession++}`;
        activeSessions.set(session, true);
        mcpCalls.push({ method: 'initialize', session, id: payload.id, headers: record.headers });
        return json(res, 200, {
          jsonrpc: '2.0',
          id: payload.id,
          result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0' } },
        }, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': session });
      }
      if (!sessionHeader || !activeSessions.has(sessionHeader)) {
        mcpCalls.push({ method: payload.method, session: sessionHeader ?? null, invalidSession: true, headers: record.headers });
        return json(res, 404, { error: 'missing or unknown session' });
      }
      if (payload.method === 'tools/call') {
        const name = payload.params?.name ?? '';
        const args = payload.params?.arguments ?? {};
        mcpCalls.push({ method: 'tools/call', session: sessionHeader, id: payload.id, name, args, headers: record.headers });
        const rawSpec = tools[name];
        const spec = typeof rawSpec === 'function' ? rawSpec(args) : rawSpec;
        if (!spec) {
          return json(res, 200, {
            jsonrpc: '2.0', id: payload.id,
            error: { code: -32601, message: `unknown tool ${name}` },
          }, { 'Content-Type': 'text/event-stream' });
        }
        if (spec.error) {
          return json(res, 200, {
            jsonrpc: '2.0', id: payload.id,
            error: { code: -32000, message: spec.error },
          }, { 'Content-Type': 'text/event-stream' });
        }
        let text;
        if (spec.ndjson) text = spec.ndjson.map((row) => JSON.stringify(row)).join('\n') + '\n';
        else if (spec.json) text = JSON.stringify(spec.json);
        else text = spec.text ?? '';
        return json(res, 200, {
          jsonrpc: '2.0', id: payload.id,
          result: { content: [{ type: 'text', text }] },
        }, { 'Content-Type': 'text/event-stream' });
      }
      return json(res, 200, { jsonrpc: '2.0', id: payload.id, result: {} }, { 'Content-Type': 'text/event-stream' });
    }

    const path = url.pathname;
    if (path === '/api/health') return json(res, 200, { ok: options.healthy !== false, wslcAvailable: true, wslcVersion: `wslc ${wslcVersion}`, appVersion });
    if (path === '/api/info') return json(res, 200, { version: appVersion, os: 'windows' });
    if (path === '/api/runtime/version') return json(res, 200, { version: `wslc ${wslcVersion}` });
    if (path === '/api/containers' && req.method === 'GET') return json(res, 200, { output: containers.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    if (path === '/api/images' && req.method === 'GET') return json(res, 200, { output: images.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    if (path === '/api/networks' && req.method === 'GET') return json(res, 200, { output: networks.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    if (path === '/api/volumes' && req.method === 'GET') return json(res, 200, { output: volumes.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    if (path === '/api/images/pull' && req.method === 'POST') return json(res, 200, { output: 'pulled nginx:latest\n' });
    if (path === '/api/images/build' && req.method === 'POST') return json(res, 200, { success: true, output: 'built image\n' });
    if (path === '/api/images/sha256%3Anginx/inspect') return json(res, 200, { output: JSON.stringify({ Id: 'sha256:nginx', RepoTags: ['nginx:latest'] }) });
    if (path === '/api/images/sha256:nginx/inspect') return json(res, 200, { output: JSON.stringify({ Id: 'sha256:nginx', RepoTags: ['nginx:latest'] }) });
    if (path === '/api/images/sha256%3Anginx' && req.method === 'DELETE') return json(res, 200, { output: 'deleted\n' });
    if (path === '/api/images/sha256:nginx' && req.method === 'DELETE') return json(res, 200, { output: 'deleted\n' });
    if (path === '/api/volumes/console-data' && req.method === 'DELETE') return json(res, 200, { output: 'deleted\n' });
    if (path.startsWith('/api/containers/')) {
      if (path.endsWith('/start') && req.method === 'POST') return json(res, 200, { output: 'c-running\n' });
      if (path.endsWith('/stop') && req.method === 'POST') return json(res, 200, { output: 'c-running\n' });
      if (path.endsWith('/exec') && req.method === 'POST') return json(res, 200, { output: 'stub exec output\n', exitCode: 0 });
      if (path.endsWith('/logs')) return json(res, 200, { output: 'stub log line\n' });
      if (path.endsWith('/inspect')) return json(res, 200, { output: JSON.stringify({ Id: 'c-running', Name: '/api-web', Config: { Env: ['A=B'], Cmd: ['nginx'] }, Mounts: [] }) });
      if (path.endsWith('/access') && req.method === 'POST') return json(res, 200, { output: 'access ok' });
      if (path.endsWith('/recreate') && req.method === 'POST') return json(res, 200, { output: 'ok' });
      if (req.method === 'DELETE') return json(res, 200, { output: 'removed\n' });
    }
    if (path === '/api/containers/run' && req.method === 'POST') return json(res, 200, { output: 'started container\n' });
    if (path === '/api/compose/projects' && req.method === 'GET') return json(res, 200, {
      projects: [{
        name: 'demo',
        projectName: 'demo',
        status: 'running',
        sourcePath: 'compose.yaml',
        configHash: 'demo1234hash',
        services: [{ service: 'web', image: 'nginx:latest', containerName: 'api-web', state: 'running' }],
      }],
    });
    if (path === '/api/compose/projects' && req.method === 'POST') return json(res, 200, { name: 'imported', project: { projectName: 'imported' }, status: 'saved' });
    if (path === '/api/compose/projects/demo/review' && req.method === 'POST') return json(res, 200, {
      name: 'demo',
      projectName: 'demo',
      reviewToken: 'review-token-1',
      warnings: [],
      canApply: true,
      hasBlockers: false,
      expiresAt: '2026-12-28T12:00:00Z',
      configHash: 'demo1234hash',
      services: [{ service: 'web', image: 'nginx:latest', containerName: 'api-web' }],
      rows: [],
      plan: { operation: 'Down' },
    });
    if (path === '/api/compose/projects/demo/up' && req.method === 'POST') return json(res, 200, { name: 'demo', status: 'up', ok: true });
    if (path === '/api/compose/projects/demo/restart' && req.method === 'POST') return json(res, 200, { name: 'demo', status: 'restarted', ok: true });
    if (path === '/api/compose/projects/demo/down' && req.method === 'POST') return json(res, 200, { name: 'demo', status: 'down', ok: true });
    return json(res, 404, { error: `unhandled stub route ${req.method} ${path}` });
  });

  server.listen(options.port ?? 0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    requests,
    mcpCalls,
    setTool(name, spec) { tools[name] = spec; },
    holdNext(method, path, options = {}) {
      const match = (record) => {
        if (record.method !== String(method).toUpperCase()) return false;
        if (typeof path === 'function') return !!path(record);
        if (options.prefix) return record.path.startsWith(path);
        return record.path === path;
      };
      const hold = createHold(match);
      if (options.count) hold.remaining = options.count;
      holds.push(hold);
      return {
        arrived: hold.arrived,
        release() {
          hold.remaining = 0;
          hold.release();
        },
      };
    },
    clear() { requests.length = 0; mcpCalls.length = 0; },
    async stop() {
      holds.forEach((hold) => { hold.remaining = 0; hold.release(); });
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
