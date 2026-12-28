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
  search_templates: { json: { catalog: { identity: 'test', revision: 1 }, templates: [{ id: 'demo', name: 'Demo', description: 'Demo template', category: 'web', services: [{ containerName: 'demo', image: 'nginx:latest' }] }] } },
  get_template: { json: { catalog: { identity: 'test', revision: 1 }, template: { id: 'demo', name: 'Demo', description: 'Demo template', category: 'web', services: [{ containerName: 'demo', image: 'nginx:latest' }] } } },
};

function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

export async function startFakeWincontainer(options = {}) {
  const requests = [];
  const mcpCalls = [];
  let nextSession = 1;
  const activeSessions = new Map();
  const tools = { ...TOOL_RESULTS };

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
        const spec = tools[name];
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
    if (path === '/api/health') return json(res, 200, { ok: true, wslcAvailable: true, wslcVersion: '2.9.4.0', appVersion: '1.0.0' });
    if (path === '/api/info') return json(res, 200, { version: '1.0.0', os: 'windows' });
    if (path === '/api/runtime/version') return json(res, 200, { version: 'wslc 2.9.4.0' });
    if (path === '/api/containers' && req.method === 'GET') return json(res, 200, { output: CONTAINERS.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    if (path === '/api/images' && req.method === 'GET') return json(res, 200, { output: IMAGES.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    if (path === '/api/networks' && req.method === 'GET') return json(res, 200, { output: NETWORKS.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    if (path === '/api/volumes' && req.method === 'GET') return json(res, 200, { output: VOLUMES.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    if (path === '/api/images/pull' && req.method === 'POST') return json(res, 200, { output: 'pulled nginx:latest\n' });
    if (path === '/api/images/build' && req.method === 'POST') return json(res, 200, { output: 'built image\n' });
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
    if (path === '/api/compose/projects' && req.method === 'GET') return json(res, 200, { projects: [{ name: 'demo', status: 'running' }] });
    if (path === '/api/compose/projects' && req.method === 'POST') return json(res, 200, { name: 'imported', status: 'saved' });
    if (path === '/api/compose/projects/demo/review' && req.method === 'POST') return json(res, 200, { name: 'demo', reviewToken: 'review-token-1', warnings: [] });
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
    clear() { requests.length = 0; mcpCalls.length = 0; },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
