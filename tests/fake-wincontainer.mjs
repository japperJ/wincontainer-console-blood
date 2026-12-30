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
        { name: 'container_name', label: 'Container name', type: 'string', target: 'container_name', required: false, default: 'demo-web', maxLength: 63, pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$' },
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
        { name: 'container_name', label: 'Container name', type: 'string', target: 'container_name', required: false, default: 'postgres-db', maxLength: 63, pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$' },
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

function templatePreviewFailure(reason, message, extra = {}, guidance = 'Resolve the issue and generate a new preview.') {
  return {
    ok: false,
    envelope: templateEnvelope('preview_template_install', null, {
      success: false,
      failure: { reason, message, ...extra },
      guidance,
    }),
  };
}

function buildTemplatePreview(templateId, parameters, previewId) {
  const summary = TEMPLATE_SUMMARIES.find((item) => item.id === templateId);
  const template = TEMPLATE_DETAILS[templateId];
  if (!summary && !template) {
    return templatePreviewFailure('template_not_found', `Unknown template "${templateId}".`, { templateId }, 'Use search_templates to list the stable IDs in the current catalog.');
  }
  if (!template?.install || summary?.installable === false) {
    return templatePreviewFailure('not_installable', `Template "${templateId}" has no installable definition.`, { templateId }, 'Choose an installable template.');
  }
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return templatePreviewFailure('invalid_parameters', 'Template parameters must be an object of string values.', { templateId });
  }
  const install = template.install;
  const defs = install.parameters ?? [];
  const allowed = new Map(defs.map((item) => [item.name, item]));
  const parameterFailures = [];
  for (const [name, value] of Object.entries(parameters)) {
    if (typeof value !== 'string') {
      parameterFailures.push({ name, reason: 'invalid_type', message: 'Parameter values must be strings.' });
    } else if (!allowed.has(name)) {
      parameterFailures.push({ name, reason: 'unknown_parameter', message: 'This template does not accept this parameter.' });
    }
  }
  if (parameterFailures.length) {
    return templatePreviewFailure('invalid_parameters', 'One or more template parameters are invalid.', { templateId, parameterFailures });
  }
  const values = {};
  for (const def of defs) {
    const supplied = parameters[def.name];
    const value = typeof supplied === 'string' && supplied.trim() !== '' ? supplied.trim() : String(def.default ?? '');
    if (def.required && value === '') {
      parameterFailures.push({ name: def.name, reason: 'required', message: `${def.label ?? def.name} is required.` });
    }
    if (def.maxLength && value.length > def.maxLength) {
      parameterFailures.push({ name: def.name, reason: 'too_long', message: `${def.label ?? def.name} must be at most ${def.maxLength} characters.` });
    }
    if (def.name === 'container_name' && value !== '' && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) {
      parameterFailures.push({ name: def.name, reason: 'invalid_value', message: 'Container name must start with a letter or number and contain only letters, numbers, dots, dashes or underscores.' });
    }
    if (def.type === 'port' && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)) {
      parameterFailures.push({ name: def.name, reason: 'invalid_port', message: `${def.label ?? def.name} must be an integer from 1 to 65535.` });
    }
    values[def.name] = value;
  }
  if (parameterFailures.length) {
    const reason = parameterFailures.some((item) => item.reason === 'invalid_port') ? 'invalid_ports' : 'invalid_parameters';
    return templatePreviewFailure(reason, 'One or more template parameters are invalid.', { templateId, parameterFailures });
  }
  const imageRef = String(install.image ?? '');
  const at = imageRef.indexOf('@');
  const image = at >= 0 ? imageRef.slice(0, at) : imageRef;
  const imageDigest = at >= 0 ? imageRef.slice(at + 1) : '';
  const portValue = Number(values.port);
  const hostPort = values.port !== undefined && Number.isFinite(portValue) ? portValue : undefined;
  const containerName = values.container_name || install.service.containerName || install.service.name;
  const service = {
    ...install.service,
    containerName,
    ports: (install.service.ports ?? []).map((port) => ({
      container: port.container,
      protocol: port.protocol ?? 'tcp',
      ...(hostPort !== undefined && port.container !== undefined ? { host: hostPort } : {}),
    })),
    volumes: install.service.volumes ?? [],
  };
  const now = Date.now();
  const secrets = (install.requiredSecrets ?? []).map((name) => ({
    name,
    label: name === 'POSTGRES_PASSWORD' ? 'Postgres password' : name,
  }));
  return {
    ok: true,
    preview: {
      previewed: true,
      previewId,
      templateId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
      schemaVersion: 1,
      catalog: { identity: TEMPLATE_CATALOG.identity, revision: TEMPLATE_CATALOG.revision },
      image,
      imageDigest,
      service,
      parameters: defs.map((def) => ({
        name: def.name,
        label: def.label,
        type: def.type,
        target: def.target,
        value: values[def.name],
      })),
      secrets,
      readiness: { ...(install.readiness ?? {}) },
      warnings: [],
    },
  };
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

function parseComposeSummary(yaml) {
  let service = null;
  let image = null;
  let inServices = false;
  let serviceIndent = -1;
  for (const line of String(yaml ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (/^services:\s*$/.test(trimmed)) { inServices = true; serviceIndent = -1; continue; }
    if (!inServices) continue;
    if (indent === 0) { inServices = false; continue; }
    const keyMatch = /^([A-Za-z0-9_.-]+):\s*$/.exec(trimmed);
    if (keyMatch && (serviceIndent < 0 || indent <= serviceIndent)) {
      serviceIndent = indent;
      if (!service) service = keyMatch[1];
      continue;
    }
    const imageMatch = /^image:\s*(\S+)/.exec(trimmed);
    if (imageMatch && !image) image = imageMatch[1];
  }
  return { service, image };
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
  const outputEntries = [{ level: 'Warning', message: 'Runtime log entry' }];
  const holds = [];
  let nextSession = 1;
  const activeSessions = new Map();
  const containers = [...(options.containers ?? CONTAINERS)];
  const images = [...(options.images ?? IMAGES)];
  const networks = [...(options.networks ?? NETWORKS)];
  const volumes = [...(options.volumes ?? VOLUMES)];
  const wslcVersion = options.wslcVersion ?? '2.9.4.0';
  const appVersion = options.appVersion ?? 'WinContainers WSLC';
  const legacyTemplates = options.templateMode === 'legacy' || options.legacyTemplates === true;
  let nextPreview = 1;
  let nextElicitation = 1;
  const pendingElicitations = new Map();
  const templateState = {
    previews: new Map(),
    consumedPreviews: new Set(),
    approvals: [],
    failNextInstall: null,
  };
  const composeProjects = [{
    name: 'demo',
    projectName: 'demo',
    status: 'running',
    sourcePath: 'compose.yaml',
    configHash: 'demo1234hash',
    yaml: 'services:\n  web:\n    image: nginx:latest\n',
    services: [{ service: 'web', image: 'nginx:latest', containerName: 'api-web', state: 'running' }],
  }];
  const composeOps = [];
  const publicComposeProject = (project) => ({
    name: project.name,
    projectName: project.projectName,
    status: project.status,
    sourcePath: project.sourcePath,
    configHash: project.configHash,
    services: project.services,
  });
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
    preview_template_install: (args) => {
      const templateId = typeof args?.templateId === 'string' ? args.templateId : '';
      const parameters = args?.parameters ?? {};
      const previewId = `stub-preview-${nextPreview++}`;
      const built = buildTemplatePreview(templateId, parameters, previewId);
      if (built.ok) templateState.previews.set(previewId, built.preview);
      return { json: built.envelope ?? templateEnvelope('preview_template_install', built.preview) };
    },
    ...(options.toolResults ?? {}),
  };

  const sendInstallResult = (res, requestId, envelope) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      result: { content: [{ type: 'text', text: JSON.stringify(envelope) }] },
    })}\n\n`);
    res.end();
  };

  const streamTemplateInstall = async (payload, args, res, sessionHeader) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    const previewId = typeof args?.previewId === 'string' ? args.previewId : '';
    const preview = templateState.previews.get(previewId);
    if (!preview || templateState.consumedPreviews.has(previewId)) {
      return sendInstallResult(res, payload.id, templateEnvelope('install_template', null, {
        success: false,
        failure: { reason: 'invalid_preview', message: 'The preview is unknown or was already used.', previewId },
        guidance: 'Generate a new preview before installing.',
      }));
    }
    if (Date.parse(preview.expiresAt) <= Date.now()) {
      templateState.consumedPreviews.add(previewId);
      templateState.previews.delete(previewId);
      return sendInstallResult(res, payload.id, templateEnvelope('install_template', null, {
        success: false,
        failure: { reason: 'preview_expired', message: 'This preview has expired.', previewId, templateId: preview.templateId },
        guidance: 'Generate a new preview before installing.',
      }));
    }
    const elicitationId = `elicitation-${nextElicitation++}`;
    const key = `${sessionHeader}:${elicitationId}`;
    const properties = {
      Allow: { type: 'string', title: 'Allow installation', description: 'Allow or deny this installation.', enum: ['allow', 'deny'] },
    };
    for (const secret of preview.secrets ?? []) {
      properties[secret.name] = { type: 'string', title: secret.label ?? secret.name, description: `Value for ${secret.name}` };
    }
    const pending = { previewId, session: sessionHeader };
    pending.promise = new Promise((resolve) => { pending.resolve = resolve; });
    pendingElicitations.set(key, pending);
    res.write(`event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      id: elicitationId,
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: `Allow Wincontainer to install ${preview.templateId} as ${preview.service.containerName}?`,
        requestedSchema: { type: 'object', properties, required: Object.keys(properties) },
      },
    })}\n\n`);
    const approval = await Promise.race([
      pending.promise,
      new Promise((resolve) => res.once('close', () => resolve(null))),
    ]);
    pendingElicitations.delete(key);
    if (!approval || res.writableEnded || res.destroyed) return;
    const content = approval.content && typeof approval.content === 'object' && !Array.isArray(approval.content) ? approval.content : {};
    if (approval.action !== 'accept' || content.Allow !== 'allow') {
      return sendInstallResult(res, payload.id, templateEnvelope('install_template', null, {
        success: false,
        failure: {
          reason: 'human_approval_denied',
          message: 'Installation was cancelled. Nothing was installed.',
          previewId,
          templateId: preview.templateId,
          containerName: preview.service.containerName,
        },
        guidance: 'The preview was not used. You can approve it before it expires.',
      }));
    }
    templateState.consumedPreviews.add(previewId);
    templateState.previews.delete(previewId);
    const failureEnvelope = (failure, guidance = 'Resolve the issue and generate a new preview.') => templateEnvelope('install_template', null, {
      success: false,
      failure: {
        previewId: preview.previewId,
        templateId: preview.templateId,
        containerName: preview.service.containerName,
        ...failure,
      },
      guidance,
    });
    if (templateState.failNextInstall) {
      const injected = templateState.failNextInstall;
      templateState.failNextInstall = null;
      const produced = typeof injected === 'function' ? injected({ preview, approval }) : injected;
      if (produced) {
        const failure = produced.failure ?? produced;
        return sendInstallResult(res, payload.id, failureEnvelope(failure, produced.guidance));
      }
    }
    const missingSecrets = (preview.secrets ?? [])
      .filter((secret) => typeof content[secret.name] !== 'string' || content[secret.name].trim() === '')
      .map((secret) => secret.name);
    if (missingSecrets.length) {
      return sendInstallResult(res, payload.id, failureEnvelope({
        reason: 'missing_secret',
        message: `Missing required secrets: ${missingSecrets.join(', ')}`,
        missingSecrets,
        lastCompletedStep: 'approval_received',
      }));
    }
    const containerName = preview.service.containerName;
    const conflict = containers.find((container) => {
      const names = Array.isArray(container.Names) ? container.Names : [container.Names ?? container.Name ?? ''];
      return names.some((name) => String(name).replace(/^\//, '') === containerName);
    });
    if (conflict) {
      return sendInstallResult(res, payload.id, failureEnvelope({
        reason: 'install_conflict',
        message: `Container name "${containerName}" is already in use.`,
        conflicts: [{ kind: 'container', name: containerName, message: 'A container with this name already exists.' }],
        lastCompletedStep: 'conflict_check',
        createdResources: [],
      }));
    }
    for (const volume of preview.service.volumes ?? []) {
      if (!volumes.some((existing) => (existing.Name ?? existing.name) === volume.name)) {
        volumes.push({ Name: volume.name, Driver: 'guest' });
      }
    }
    const ports = preview.service.ports ?? [];
    const portText = ports.map((port) => `127.0.0.1:${port.host ?? port.container}->${port.container}/${port.protocol}`).join(', ');
    const createdContainer = {
      ID: `c-${containerName}`,
      Names: containerName,
      Image: preview.image,
      State: 'running',
      Status: 'Up 1 second',
      Ports: portText,
      Labels: '',
      CreatedAt: new Date().toISOString(),
      Command: '',
    };
    containers.push(createdContainer);
    const readinessSpec = preview.readiness ?? {};
    const readiness = {
      ...readinessSpec,
      outcome: 'passed',
      ready: true,
      ...(readinessSpec.kind === 'http' ? { observedStatus: readinessSpec.expectedStatus ?? 200 } : {}),
    };
    const logs = [
      `Creating container ${containerName}`,
      `Pulling ${preview.image}`,
      `Container ${containerName} is running`,
      'Readiness check passed',
    ];
    const provenance = {
      recorded: true,
      templateId: preview.templateId,
      containerName,
      imageDigest: preview.imageDigest,
    };
    const result = {
      containerName,
      templateId: preview.templateId,
      image: preview.image,
      imageDigest: preview.imageDigest,
      state: [{
        Id: createdContainer.ID,
        Name: `/${containerName}`,
        Image: `sha256:${'c'.repeat(64)}`,
        State: { Status: 'running', Running: true, ExitCode: 0 },
      }],
      logs,
      readiness,
      lastCompletedStep: 'readiness_checked',
      provenance,
      provenanceRecorded: true,
      warnings: [],
    };
    return sendInstallResult(res, payload.id, templateEnvelope('install_template', result, {
      guidance: 'Template installation completed and readiness checks passed.',
    }));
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
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {}, elicitation: { form: {} } },
            serverInfo: { name: 'fake', version: '1.0' },
          },
        }, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': session });
      }
      if (!sessionHeader || !activeSessions.has(sessionHeader)) {
        mcpCalls.push({ method: payload.method, session: sessionHeader ?? null, invalidSession: true, headers: record.headers });
        return json(res, 404, {
          jsonrpc: '2.0',
          id: payload.id ?? null,
          error: { code: -32001, message: 'Session not found' },
        });
      }
      if (payload.result && payload.id != null) {
        const key = `${sessionHeader}:${payload.id}`;
        const pending = pendingElicitations.get(key);
        if (pending) {
          pendingElicitations.delete(key);
          templateState.approvals.push({
            session: sessionHeader,
            id: payload.id,
            previewId: pending.previewId,
            result: payload.result,
            headers: record.headers,
          });
          pending.resolve(payload.result);
          return json(res, 200, { jsonrpc: '2.0', id: payload.id, result: {} });
        }
      }
      if (payload.method === 'tools/call') {
        const name = payload.params?.name ?? '';
        const args = payload.params?.arguments ?? {};
        mcpCalls.push({ method: 'tools/call', session: sessionHeader, id: payload.id, name, args, headers: record.headers });
        if (name === 'install_template') {
          await streamTemplateInstall(payload, args, res, sessionHeader);
          return;
        }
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
    if (path === '/api/output' && req.method === 'GET') return json(res, 200, { entries: outputEntries });
    if (path === '/api/output' && req.method === 'DELETE') {
      outputEntries.length = 0;
      return json(res, 200, { ok: true });
    }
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
      projects: composeProjects.map(publicComposeProject),
    });
    if (path === '/api/compose/projects' && req.method === 'POST') {
      let parsed = {};
      try { parsed = JSON.parse(bodyText || '{}'); } catch { parsed = {}; }
      const requestedName = typeof parsed.name === 'string' ? parsed.name.trim() : '';
      const name = requestedName || 'imported';
      const yaml = typeof parsed.yaml === 'string' ? parsed.yaml : '';
      const summary = parseComposeSummary(yaml);
      const service = summary.service || name;
      const project = {
        name,
        projectName: name,
        status: 'saved',
        sourcePath: 'compose.yaml',
        configHash: `${name}-hash`,
        yaml,
        services: [{ service, image: summary.image || 'alpine:latest', containerName: `${name}-${service}-1`, state: 'stopped' }],
      };
      const existingIndex = composeProjects.findIndex((item) => item.name === name);
      if (existingIndex >= 0) composeProjects[existingIndex] = project;
      else composeProjects.push(project);
      return json(res, 200, { name, project: publicComposeProject(project), status: 'saved' });
    }
    const composeReviewMatch = /^\/api\/compose\/projects\/([^/]+)\/review$/.exec(path);
    if (composeReviewMatch && req.method === 'POST') {
      const projectName = decodeURIComponent(composeReviewMatch[1]);
      const project = composeProjects.find((item) => item.name === projectName);
      if (!project) return json(res, 404, { error: `Compose Project "${projectName}" was not found.` });
      let parsed = {};
      try { parsed = JSON.parse(bodyText || '{}'); } catch { parsed = {}; }
      const operation = typeof parsed.operation === 'string' && parsed.operation ? parsed.operation : 'Up';
      return json(res, 200, {
        name: projectName,
        projectName,
        reviewToken: projectName === 'demo' ? 'review-token-1' : `review-token-${projectName}`,
        warnings: [],
        canApply: true,
        hasBlockers: false,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        configHash: project.configHash,
        services: project.services.map((svc) => ({ service: svc.service, image: svc.image, containerName: svc.containerName })),
        rows: [],
        plan: { operation },
      });
    }
    const composeOpMatch = /^\/api\/compose\/projects\/([^/]+)\/(up|down|restart|stop|remove)$/.exec(path);
    if (composeOpMatch && req.method === 'POST') {
      const projectName = decodeURIComponent(composeOpMatch[1]);
      const operation = composeOpMatch[2];
      let parsed = {};
      try { parsed = JSON.parse(bodyText || '{}'); } catch { parsed = {}; }
      composeOps.push({
        name: projectName,
        operation,
        reviewToken: typeof parsed.reviewToken === 'string' ? parsed.reviewToken : null,
        profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
      });
      const project = composeProjects.find((item) => item.name === projectName);
      if (project) project.status = operation === 'up' ? 'running' : operation === 'restart' ? 'running' : 'stopped';
      const services = (project?.services ?? []).map((svc) => ({
        service: svc.service,
        image: svc.image,
        containerName: svc.containerName,
        action: operation === 'up' ? 'create' : operation,
        status: operation === 'up' || operation === 'restart' ? 'running' : 'stopped',
      }));
      return json(res, 200, {
        name: projectName,
        projectName,
        status: operation,
        ok: true,
        success: true,
        message: `Compose Project "${projectName}" ${operation} completed.`,
        services,
        createdResources: [],
      });
    }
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
    templateState,
    composeProjects,
    composeOps,
    containers,
    volumes,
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
    expireSessions() { activeSessions.clear(); },
    async stop() {
      holds.forEach((hold) => { hold.remaining = 0; hold.release(); });
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
