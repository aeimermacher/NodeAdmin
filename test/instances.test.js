import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hashPassword } from '../src/auth.js';

test('instances persist safely, restrict remote access and forward only service requests', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-instances-'));
  process.env.DATA_DIR = directory;
  const instances = await import('../src/instances.js');
  const key = randomBytes(32).toString('base64url');
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    delete process.env.DATA_DIR;
    await fs.rm(directory, { recursive: true, force: true });
  });

  for (const url of ['http://example.com', 'https://user@example.com', 'https://example.com/path', 'https://example.com/?q=1']) {
    assert.throws(() => instances.add({ name: 'Remote', url, apiKey: key }), { status: 400 });
  }
  assert.throws(() => instances.add({ name: 'Remote', url: 'https://example.com', apiKey: 'short' }), { status: 400 });
  const [first, second] = await Promise.all([
    instances.add({ name: 'Remote', url: 'https://example.com', apiKey: key }),
    instances.add({ name: 'Other', url: 'https://other.example.com', apiKey: key }),
  ]);
  assert.deepEqual(await instances.list(), [second, first]);
  assert.equal(first.url, 'https://example.com');
  assert.equal(Object.hasOwn(first, 'apiKey'), false);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(directory, 'instances.json'))).mode & 0o777, 0o600);
  }
  await assert.rejects(instances.add({ name: 'Duplicate', url: 'https://example.com/', apiKey: key }), { status: 400 });
  await assert.rejects(instances.add({ name: 'remote', url: 'https://third.example.com', apiKey: key }), { status: 400 });
  await assert.rejects(instances.add({ name: 'Local', url: 'https://third.example.com', apiKey: key }), { status: 400 });
  assert.equal((await instances.get(first.id)).apiKey, key);

  for (const [method, route, allowed] of [
    ['GET', '/services', true], ['POST', '/services', true], ['POST', '/services/import', true],
    ['POST', '/services/refresh-commits', true], ['GET', '/services/refresh-commits', false],
    ['DELETE', '/services/import', true], ['POST', '/services/app/restart', true],
    ['GET', '/services/app/logs', true], ['GET', '/units', true],
    ['GET', '/services/app/deployment-target', true], ['POST', '/services/app/deployment-target', false],
    ['GET', '/statistics', true], ['POST', '/statistics', false],
    ['GET', '/os-updates', true], ['POST', '/os-updates', true],
    ['POST', '/os-updates/reboot', true], ['GET', '/os-updates/reboot', false],
    ['DELETE', '/os-updates', false],
    ['GET', '/settings/github', false], ['GET', '/instances', false],
    ['POST', '/services/app/unknown', false], ['GET', '/services/../instances', false],
  ]) assert.equal(instances.serviceRoute(method, route), allowed, `${method} ${route}`);

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(url.href, 'https://example.com/api/services/app/logs?lines=300');
      assert.equal(options.headers.Authorization, `Bearer ${key}`);
      assert.equal(options.headers['X-Requested-With'], 'NodeAdmin');
      assert.equal(options.redirect, 'error');
      return new Response('logs', { headers: { 'Content-Type': 'text/plain' } });
    };
    const response = await instances.request(await instances.get(first.id), 'GET', '/services/app/logs', '?lines=300');
    assert.equal(response.status, 200);
    assert.equal(response.body.toString(), 'logs');
    globalThis.fetch = async () => { throw new Error('offline'); };
    await assert.rejects(instances.request(await instances.get(first.id), 'GET', '/services', ''), /Remote.*offline/);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  const password = 'test-password';
  const base = `http://127.0.0.1:${port}`;
  const mockFetch = `
    globalThis.fetch = async (url, options) => Response.json({
      url: String(url), method: options.method, authorization: options.headers.Authorization,
      body: options.body ? JSON.parse(options.body) : null,
    });
  `;
  const preload = `data:text/javascript;base64,${Buffer.from(mockFetch).toString('base64')}`;
  const passwordHash = await hashPassword(password);
  async function startServer(apiKey, osUpdates = '') {
    child = spawn(process.execPath, ['--import', preload, 'src/server.js'], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ADMIN_PASSWORD_HASH: passwordHash, NODEADMIN_API_KEY: apiKey, NODEADMIN_OS_UPDATES: osUpdates },
      stdio: 'ignore',
    });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) throw new Error('NodeAdmin exited before becoming ready');
      try {
        await fetch(`${base}/api/me`);
        return;
      } catch {
        await delay(50);
      }
    }
    throw new Error('NodeAdmin did not become ready');
  }
  await startServer(key);
  const bearer = { Authorization: `Bearer ${key}`, 'X-Requested-With': 'NodeAdmin' };
  assert.equal((await fetch(`${base}/api/services`, { headers: bearer })).status, 200);
  assert.equal((await fetch(`${base}/api/services/refresh-commits`, { method: 'POST', headers: bearer })).status, 204);
  assert.equal((await fetch(`${base}/api/services/refresh-commits`, { method: 'POST' })).status, 403);
  let statisticsResponse = await fetch(`${base}/api/statistics`);
  assert.equal(statisticsResponse.status, 401);
  statisticsResponse = await fetch(`${base}/api/statistics`, { headers: bearer });
  assert.equal(statisticsResponse.status, 200);
  assert.equal(statisticsResponse.headers.get('cache-control'), 'no-store');
  const statistics = await statisticsResponse.json();
  assert.ok(statistics.cpu === null || (statistics.cpu >= 0 && statistics.cpu <= 100));
  assert.ok(statistics.memory.total > 0);
  assert.ok(statistics.disk.total > 0);
  assert.equal((await fetch(`${base}/api/statistics`, { method: 'POST', headers: bearer })).status, 401);
  assert.equal((await fetch(`${base}/api/services`, { headers: { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` } })).status, 401);
  assert.equal((await fetch(`${base}/api/settings/github`, { headers: bearer })).status, 401);
  assert.equal((await fetch(`${base}/api/instances`, { headers: bearer })).status, 401);
  assert.equal((await fetch(`${base}/api/instances/local-key`)).status, 401);
  assert.equal((await fetch(`${base}/api/instances/local-key`, { headers: bearer })).status, 401);
  assert.equal((await fetch(`${base}/api/services`, { method: 'POST', headers: { Authorization: `Bearer ${key}` } })).status, 403);
  assert.equal((await fetch(`${base}/api/os-updates`, { headers: bearer })).status, 403);
  assert.equal((await fetch(`${base}/api/os-updates`, { method: 'POST', headers: bearer })).status, 403);

  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'NodeAdmin' },
    body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0], 'X-Requested-With': 'NodeAdmin', 'Content-Type': 'application/json' };
  let response = await fetch(`${base}/api/instances/local-key`, { headers });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { apiKey: key });
  response = await fetch(`${base}/api/instances`, { headers });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), [second, first]);
  response = await fetch(`${base}/api/instances/${first.id}/proxy/settings/github`, { headers });
  assert.equal(response.status, 404);
  response = await fetch(`${base}/api/instances/${first.id}/proxy/statistics`, { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    url: 'https://example.com/api/statistics',
    method: 'GET', authorization: `Bearer ${key}`, body: null,
  });
  response = await fetch(`${base}/api/instances/${first.id}/proxy/os-updates`, { method: 'POST', headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    url: 'https://example.com/api/os-updates',
    method: 'POST', authorization: `Bearer ${key}`, body: {},
  });
  response = await fetch(`${base}/api/instances/${first.id}/proxy/os-updates/reboot`, { method: 'POST', headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    url: 'https://example.com/api/os-updates/reboot',
    method: 'POST', authorization: `Bearer ${key}`, body: {},
  });
  response = await fetch(`${base}/api/instances/${first.id}/proxy/services/refresh-commits`, { method: 'POST', headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    url: 'https://example.com/api/services/refresh-commits',
    method: 'POST', authorization: `Bearer ${key}`, body: {},
  });
  response = await fetch(`${base}/api/instances/${first.id}/proxy/services/app/restart?detail=1`, {
    method: 'POST', headers, body: JSON.stringify({ test: true }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    url: 'https://example.com/api/services/app/restart?detail=1',
    method: 'POST', authorization: `Bearer ${key}`, body: { test: true },
  });
  response = await fetch(`${base}/api/instances/${first.id}`, { method: 'DELETE', headers });
  assert.equal(response.status, 204);
  assert.deepEqual(await instances.list(), [second]);

  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  await startServer('', '1');
  const loginWithoutKey = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'NodeAdmin' },
    body: JSON.stringify({ password }),
  });
  assert.equal(loginWithoutKey.status, 200);
  response = await fetch(`${base}/api/instances/local-key`, {
    headers: { Cookie: loginWithoutKey.headers.get('set-cookie').split(';')[0] },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { apiKey: null });
  response = await fetch(`${base}/api/os-updates`, {
    headers: { Cookie: loginWithoutKey.headers.get('set-cookie').split(';')[0] },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const osStatus = await response.json();
  assert.equal(osStatus.busy, false);
  assert.equal(typeof osStatus.rebootRequired, 'boolean');
});
