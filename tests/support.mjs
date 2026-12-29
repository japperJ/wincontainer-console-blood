import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const consoleExe = process.env.WINCONTAINER_CONSOLE_TEST_EXE || path.join(repoRoot, 'console.exe');
export const templatesFixturePath = path.join(repoRoot, 'tests', 'fixtures', 'templates-catalog.yaml');

export function templatesCatalogSha256(filePath = templatesFixturePath) {
  const content = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export async function getFreePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function buildConsole() {
  if (!process.env.WINCONTAINER_CONSOLE_TEST_EXE) {
    execFileSync('blood', ['build', 'wincontainer_console.main', '-o', 'console.exe'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
  }
  if (!existsSync(consoleExe)) throw new Error(`${consoleExe} was not built`);
}

function cleanEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('WINCONTAINER') || key === 'PORT') continue;
    env[key] = value;
  }
  return { ...env, WINCONTAINER_CONSOLE_WEB: path.join(repoRoot, 'web'), ...extra };
}

export async function startConsole(env = {}) {
  const port = await getFreePort();
  const templatesEnv = {
    WINCONTAINER_TEMPLATES_FILE: templatesFixturePath,
    WINCONTAINER_TEMPLATES_SHA256: templatesCatalogSha256(),
  };
  const child = spawn(consoleExe, [], {
    cwd: repoRoot,
    env: cleanEnv({ ...templatesEnv, ...env, PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  let ready = false;
  while (Date.now() < deadline && !ready) {
    if (child.exitCode !== null) throw new Error(`console exited early: ${output}`);
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) ready = true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
  if (!ready) {
    child.kill();
    throw new Error(`console did not become ready: ${output}`);
  }
  return {
    port,
    baseUrl,
    child,
    output: () => output,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill();
      await Promise.race([
        once(child, 'exit'),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

export async function apiRequest(baseUrl, route, { method = 'GET', device = 'local', body, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (device !== null) requestHeaders['X-Wincontainer-Device'] = device;
  if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, text, json, headers: response.headers };
}
