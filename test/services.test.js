import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('service creation and updates run Git before systemd and stop on Git failure', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-test-'));
  const previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  await fs.writeFile(path.join(directory, 'services.json'), JSON.stringify([
    { name: 'api', workingDirectory: '/apps/api', scope: 'system', unit: 'api.service', managed: false },
    { name: 'worker', workingDirectory: '/apps/worker' },
  ]));
  const calls = [];
  let failure;
  let invocationId = 'invocation-1';
  let activeState = 'active';
  let dirty = '';
  let head = 'a'.repeat(40);
  let latest = 'b'.repeat(40);
  const fakeExec = () => {};
  fakeExec[promisify.custom] = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === failure) throw new Error('Git failure');
    if (command === '/bin/sh' && failure === 'build') {
      throw Object.assign(new Error('build failed'), { code: 2, stderr: 'compiler error' });
    }
    let stdout = '';
    if (command === 'git') {
      if (args[0] === 'symbolic-ref') stdout = 'main';
      if (args[0] === 'config') stdout = args[2].endsWith('.remote') ? 'origin' : 'refs/heads/main';
      if (args[0] === 'remote') stdout = 'git@github.com:owner/app.git';
      if (args[0] === 'rev-parse' && args.includes('--verify')) stdout = head;
      if (args[0] === 'status') stdout = dirty;
      if (args[0] === 'for-each-ref') stdout = args[2];
      if (args.includes('ls-remote')) stdout = `${latest}\t${args.at(-1)}`;
    } else if (args.includes('show')) {
      stdout = `LoadState=loaded\nActiveState=${activeState}\nSubState=running\nInvocationID=${invocationId}\n`;
    } else if (args.includes('start') || args.includes('restart')) {
      activeState = 'active';
    }
    return { stdout, stderr: '' };
  };
  const originalExec = childProcess.execFile;
  const originalHomedir = os.homedir;
  os.homedir = () => directory;
  childProcess.execFile = fakeExec;
  syncBuiltinESMExports();
  context.after(async () => {
    childProcess.execFile = originalExec;
    os.homedir = originalHomedir;
    syncBuiltinESMExports();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    await fs.rm(directory, { recursive: true, force: true });
  });
  const services = await import('../src/services.js');

  let api = (await services.list()).find((service) => service.name === 'api');
  assert.equal(api.git.runningCommit, null);
  assert.equal(api.git.checkoutCommit, head);

  assert.deepEqual(await services.serviceDeploymentTarget('api'), { repository: 'owner/app', branch: 'main' });
  calls.length = 0;
  await assert.rejects(services.action('api', 'update', { repository: 'owner/app', branch: 'staging' }),
    /Deployment target changed/);
  assert.ok(calls.every((call) => call.command !== 'systemctl' && !call.args.includes('fetch')));
  await assert.rejects(services.action('api', 'update', null), /Invalid expected deployment target/);

  for (const [name, expected] of [
    ['api', ['--no-ask-password', 'restart', 'api.service']],
    ['worker', ['--user', '--no-ask-password', 'restart', 'nodeadmin-worker.service']],
  ]) {
    calls.length = 0;
    const status = await services.action(name, 'update');
    assert.equal(status.activeState, 'active');
    const restartIndex = calls.findIndex((call) => call.command === 'systemctl' && call.args.includes('restart'));
    assert.deepEqual(calls[restartIndex].args, expected);
    assert.ok(calls.findIndex((call) => call.args[0] === 'merge') < restartIndex);
  }

  for (failure of ['fetch', 'merge-base', 'merge']) {
    calls.length = 0;
    await assert.rejects(services.action('api', 'update'), (error) => error.status === 409);
    assert.ok(calls.every((call) => call.command !== 'systemctl'));
  }

  failure = undefined;
  calls.length = 0;
  const changed = await services.changeRepository('api', { repository: 'https://github.com/owner/new-app.git' });
  assert.equal(changed.repository, 'https://github.com/owner/new-app.git');
  assert.deepEqual(calls.at(-1).args, ['remote', 'set-url', 'origin', 'https://github.com/owner/new-app.git']);
  assert.ok(calls.every((call) => call.command !== 'systemctl'));
  await assert.rejects(services.changeRepository('missing', { repository: changed.repository }),
    (error) => error.status === 404);

  const workingDirectory = process.platform === 'win32'
    ? directory.slice(path.parse(directory).root.length - 1).replace(/\\/g, '/')
    : directory;
  const input = {
    name: 'new-app', workingDirectory: `${workingDirectory}/checkout`, script: 'server.js',
    repository: 'https://github.com/owner/app.git', autostart: true, start: true,
  };
  failure = 'clone';
  calls.length = 0;
  await assert.rejects(services.create(input), (error) => error.status === 409);
  assert.ok(calls.every((call) => call.command !== 'systemctl'));
  assert.ok(!(await services.list()).some((service) => service.name === input.name));
  await assert.rejects(fs.stat(path.join(directory, '.config', 'systemd', 'user', 'nodeadmin-new-app.service')),
    { code: 'ENOENT' });

  failure = undefined;
  calls.length = 0;
  const created = await services.create(input);
  assert.equal(created.name, input.name);
  assert.ok(calls[0].args.includes('clone'));
  assert.deepEqual(calls.filter((call) => call.command === 'systemctl' && !call.args.includes('show'))
    .map((call) => call.args), [
      ['--user', '--no-ask-password', 'daemon-reload'],
      ['--user', '--no-ask-password', 'enable', 'nodeadmin-new-app.service'],
      ['--user', '--no-ask-password', 'start', 'nodeadmin-new-app.service'],
    ]);
  assert.ok((await fs.readFile(path.join(directory, 'services.json'), 'utf8')).includes('new-app'));

  calls.length = 0;
  await assert.rejects(services.create(input), (error) => error.status === 409);
  assert.equal(calls.length, 0);

  for (const repository of [undefined, '']) {
    calls.length = 0;
    await services.create({ ...input, name: repository === '' ? 'blank-repo' : 'existing-app',
      repository, workingDirectory, start: false, autostart: false });
    assert.ok(calls.every((call) => call.command !== 'git' && !call.args.includes('start')));
  }
  calls.length = 0;
  await assert.rejects(services.create({ ...input, name: 'invalid-repo', repository: 'https://example.com/app.git' }),
    (error) => error.status === 400);
  assert.equal(calls.length, 0);

  await services.action('api', 'restart');
  api = (await services.list()).find((service) => service.name === 'api');
  assert.equal(api.git.runningCommit, head);
  await new Promise((resolve) => setImmediate(resolve));
  api = (await services.list()).find((service) => service.name === 'api');
  assert.equal(api.git.latestCommit, latest);
  assert.notEqual(api.git.runningCommit, api.git.latestCommit);

  const previousLatest = latest;
  latest = 'd'.repeat(40);
  assert.equal((await services.list()).find((service) => service.name === 'api').git.latestCommit, previousLatest);
  services.clearCommitChecks();
  assert.equal((await services.list()).find((service) => service.name === 'api').git.pending, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await services.list()).find((service) => service.name === 'api').git.latestCommit, latest);

  invocationId = 'external-restart';
  api = (await services.list()).find((service) => service.name === 'api');
  assert.equal(api.git.runningCommit, null);
  await services.action('api', 'start');
  assert.equal((await services.list()).find((service) => service.name === 'api').git.runningCommit, null);

  dirty = ' M server.js';
  await services.action('api', 'restart');
  api = (await services.list()).find((service) => service.name === 'api');
  assert.equal(api.git.runningCommit, null);
  assert.equal(api.git.checkoutCommit, head);
  head = 'c'.repeat(40);
  api = (await services.list()).find((service) => service.name === 'api');
  assert.equal(api.git.checkoutCommit, head);
  failure = 'rev-parse';
  api = (await services.list()).find((service) => service.name === 'api');
  assert.equal(api.git.checkoutCommit, null);
  assert.match(api.git.checkoutError, /Cannot read the checkout commit/);
  failure = undefined;
  dirty = '';
  activeState = 'inactive';
  invocationId = 'invocation-2';
  await services.action('api', 'start');
  assert.equal((await services.list()).find((service) => service.name === 'api').git.runningCommit, head);

  await services.changeRepository('api', {
    repository: 'https://github.com/owner/new-app.git', branch: 'staging', buildCommand: 'npm run build',
  });
  const settings = await services.repository('api');
  assert.equal(settings.branch, 'staging');
  assert.equal(settings.buildCommand, 'npm run build');
  assert.deepEqual(await services.serviceDeploymentTarget('api'), { repository: 'owner/app', branch: 'staging' });
  calls.length = 0;
  await services.list();
  await new Promise((resolve) => setImmediate(resolve));
  api = (await services.list()).find((service) => service.name === 'api');
  assert.equal(api.git.latestCommit, latest);
  assert.ok(calls.some((call) => call.args.includes('ls-remote') && call.args.at(-1) === 'refs/heads/staging'));
  calls.length = 0;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'nodeadmin-token';
  try {
    await services.action('api', 'update');
    const fetch = calls.findIndex((call) => call.args.includes('fetch'));
    const build = calls.findIndex((call) => call.command === '/bin/sh');
    const restart = calls.findIndex((call) => call.command === 'systemctl' && call.args.includes('restart'));
    assert.ok(fetch >= 0 && fetch < build && build < restart);
    assert.ok(calls[fetch].args.includes('refs/heads/staging'));
    assert.deepEqual(calls[build].args, ['-c', 'npm run build']);
    assert.equal(calls[build].options.cwd, '/apps/api');
    assert.equal(calls[build].options.env.GITHUB_TOKEN, undefined);
  } finally {
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  }
  failure = 'build';
  calls.length = 0;
  await assert.rejects(services.action('api', 'update'), /Build failed.*compiler error/);
  assert.ok(!calls.some((call) => call.command === 'systemctl' && call.args.includes('restart')));
  failure = undefined;
  calls.length = 0;
  await assert.rejects(services.changeRepository('api', {
    repository: 'https://github.com/owner/new-app.git', branch: '../invalid', buildCommand: '',
  }), /Invalid Git branch/);
  assert.equal(calls.length, 0);
  assert.equal((await services.repository('api')).branch, 'staging');
});