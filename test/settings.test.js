import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hashPassword } from '../src/auth.js';

test('GitHub settings persist securely and control Git credentials and authenticated APIs', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-settings-'));
  const previousDataDir = process.env.DATA_DIR;
  const previousToken = process.env.GITHUB_TOKEN;
  process.env.DATA_DIR = directory;
  process.env.GITHUB_TOKEN = 'environment-token';
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previousToken;
    await fs.rm(directory, { recursive: true, force: true });
  });

  const settings = await import('../src/settings.js');
  const { cloneCheckout, latestCommit, pullCheckout } = await import('../src/git.js');
  assert.deepEqual(await settings.githubStatus(), { source: 'environment' });
  assert.equal(await settings.githubToken(), 'environment-token');
  for (const token of ['', 'a\nb', 'a b', 'a\0b', 'x'.repeat(4097), 12]) {
    assert.throws(() => settings.setGithubToken(token), { status: 400 });
  }
  await settings.setGithubToken('saved-token');
  assert.deepEqual(await settings.githubStatus(), { source: 'settings' });
  const settingsFile = path.join(directory, 'settings.json');
  if (process.platform !== 'win32') assert.equal((await fs.stat(settingsFile)).mode & 0o777, 0o600);

  const calls = [];
  const run = async (_command, args, options) => {
    calls.push({ args, options });
    let stdout = '';
    if (args[0] === 'symbolic-ref') stdout = 'main';
    if (args[0] === 'config') stdout = args[2].endsWith('.remote') ? 'origin' : 'refs/heads/main';
    if (args[0] === 'remote') stdout = 'https://github.com/owner/repo.git';
    if (args.includes('ls-remote')) stdout = `${'a'.repeat(40)}\trefs/heads/main`;
    return { stdout };
  };
  await cloneCheckout(path.join(directory, 'checkout'), 'https://github.com/owner/repo.git', { run });
  await latestCommit(directory, { run });
  await pullCheckout(directory, { run });
  const remoteCalls = calls.filter(({ args }) => ['clone', 'ls-remote', 'fetch'].some((arg) => args.includes(arg)));
  assert.equal(remoteCalls.length, 3);
  assert.ok(remoteCalls.every(({ options }) => options.env.GITHUB_TOKEN === 'saved-token'));
  assert.ok(calls.every(({ args }) => !args.join(' ').includes('saved-token')));
  assert.ok(calls.filter((call) => !remoteCalls.includes(call)).every(({ options }) => !options.env.GITHUB_TOKEN));

  await settings.setGithubToken(null);
  assert.equal(await settings.githubToken(), null);
  calls.length = 0;
  await pullCheckout(directory, { run });
  assert.ok(calls.every(({ options }) => !options.env.GITHUB_TOKEN));

  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  const password = 'test-password';
  const env = { ...process.env, HOST: '127.0.0.1', PORT: String(port), ADMIN_PASSWORD_HASH: await hashPassword(password) };
  const base = `http://127.0.0.1:${port}`;
  async function startServer() {
    child = spawn(process.execPath, ['src/server.js'], { env, stdio: 'ignore' });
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
  async function login() {
    const response = await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'NodeAdmin' },
      body: JSON.stringify({ password }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  }
  await startServer();
  let response = await fetch(`${base}/api/settings/github`);
  assert.equal(response.status, 401);
  let cookie = await login();
  let headers = { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'NodeAdmin' };
  response = await fetch(`${base}/api/settings/github`, { headers });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { source: 'none' });
  response = await fetch(`${base}/api/settings/github`, {
    method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'api-token' }),
  });
  assert.equal(response.status, 403);
  response = await fetch(`${base}/api/settings/github`, {
    method: 'PUT', headers, body: JSON.stringify({ token: '' }),
  });
  assert.equal(response.status, 400);
  response = await fetch(`${base}/api/settings/github`, {
    method: 'PUT', headers, body: JSON.stringify({ token: 'api-token' }),
  });
  assert.deepEqual(await response.json(), { source: 'settings' });
  response = await fetch(`${base}/api/settings/github`, { headers });
  assert.deepEqual(await response.json(), { source: 'settings' });
  assert.equal(await settings.githubToken(), 'api-token');
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  await startServer();
  cookie = await login();
  headers = { ...headers, Cookie: cookie };
  response = await fetch(`${base}/api/settings/github`, { headers });
  assert.deepEqual(await response.json(), { source: 'settings' });
  assert.equal(await settings.githubToken(), 'api-token');
  response = await fetch(`${base}/api/settings/github`, { method: 'DELETE', headers });
  assert.deepEqual(await response.json(), { source: 'none' });
  assert.equal(await settings.githubToken(), null);
});
