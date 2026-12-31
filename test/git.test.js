import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkoutCommit, cloneCheckout, deploymentTarget, latestCommit, pullCheckout, readCheckoutCommit, readRepository, setRepository } from '../src/git.js';

function checkout({ dirty = '', url = 'https://github.com/owner/app.git', failure, remote = 'origin', remotes = ['origin'] } = {}) {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (args.includes(failure)) throw new Error('secret remote output');
    let stdout = '';
    if (args[0] === 'status') stdout = dirty;
    if (args[0] === 'symbolic-ref') stdout = 'main';
    if (args[0] === 'config') stdout = args[2].endsWith('.remote') ? remote : 'refs/heads/main';
    if (args[0] === 'remote') stdout = args.length === 1 ? remotes.join('\n') : url;
    return { stdout };
  };
  return { calls, run };
}

test('fetches the configured upstream and fast-forwards before returning', async () => {
  const { calls, run } = checkout();
  await pullCheckout('/apps/api', { run, token: '' });
  assert.deepEqual(calls.slice(-3).map((call) => call.args), [
    ['fetch', '--no-tags', 'origin', 'refs/heads/main'],
    ['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'],
    ['merge', '--ff-only', '--no-overwrite-ignore', 'FETCH_HEAD'],
  ]);
  assert.ok(calls.every((call) => call.options.cwd === '/apps/api' && call.options.timeout === 120000));
});

test('deployment targets identify equivalent GitHub URLs and the effective branch', async () => {
  for (const url of ['https://github.com/Owner/App.git', 'git@github.com:owner/app', 'ssh://git@github.com/OWNER/APP.git/']) {
    const { run } = checkout({ url });
    assert.deepEqual(await deploymentTarget('/apps/api', { run }), { repository: 'owner/app', branch: 'main' });
    assert.deepEqual(await deploymentTarget('/apps/api', { run, branch: 'release/v1' }),
      { repository: 'owner/app', branch: 'release/v1' });
  }
});

test('private HTTPS credentials are scoped to fetch and never command arguments', async () => {
  const { calls, run } = checkout();
  await pullCheckout('/apps/api', { run, token: 'test-secret' });
  const fetch = calls.find((call) => call.args.includes('fetch'));
  assert.equal(fetch.options.env.GITHUB_TOKEN, 'test-secret');
  assert.ok(fetch.args.includes('credential.helper='));
  assert.ok(calls.every((call) => !call.args.join(' ').includes('test-secret')));
  assert.ok(calls.filter((call) => call !== fetch).every((call) => !call.options.env.GITHUB_TOKEN));
});

test('instance API keys are not inherited by Git', async () => {
  const previous = process.env.NODEADMIN_API_KEY;
  process.env.NODEADMIN_API_KEY = 'test-instance-key';
  try {
    const { calls, run } = checkout();
    await pullCheckout('/apps/api', { run, token: '' });
    assert.ok(calls.every((call) => !call.options.env.NODEADMIN_API_KEY));
  } finally {
    if (previous === undefined) delete process.env.NODEADMIN_API_KEY;
    else process.env.NODEADMIN_API_KEY = previous;
  }
});

test('reads the live upstream commit without fetching and scopes HTTPS credentials', async () => {
  const hash = 'a'.repeat(40);
  const { calls, run: baseRun } = checkout();
  const run = async (...args) => {
    const result = await baseRun(...args);
    if (args[1].includes('ls-remote')) result.stdout = `${hash}\trefs/heads/main\n`;
    return result;
  };
  assert.equal(await latestCommit('/apps/api', { run, token: 'test-secret' }), hash);
  const remote = calls.find((call) => call.args.includes('ls-remote'));
  assert.deepEqual(remote.args.slice(-5), ['ls-remote', '--exit-code', '--', 'origin', 'refs/heads/main']);
  assert.equal(remote.options.env.GITHUB_TOKEN, 'test-secret');
  assert.equal(remote.options.timeout, 15000);
  assert.ok(calls.every((call) => !call.args.join(' ').includes('test-secret')));
  assert.ok(calls.every((call) => !call.args.includes('fetch')));
});

test('rejects invalid upstream results and dirty checkout snapshots', async () => {
  const { run: baseRun } = checkout({ dirty: ' M server.js' });
  const run = async (...args) => {
    const result = await baseRun(...args);
    if (args[1][0] === 'rev-parse') result.stdout = 'a'.repeat(40);
    if (args[1].includes('ls-remote')) result.stdout = `${'a'.repeat(40)}\trefs/heads/other`;
    return result;
  };
  assert.equal(await readCheckoutCommit('/apps/api', { run }), 'a'.repeat(40));
  await assert.rejects(checkoutCommit('/apps/api', { run }), /local changes/);
  await assert.rejects(latestCommit('/apps/api', { run }), /valid commit/);
});

test('SSH uses noninteractive deploy key authentication', async () => {
  const { calls, run } = checkout({ url: 'git@github.com:owner/private.git' });
  await pullCheckout('/apps/api', { run, token: 'test-secret' });
  const fetch = calls.find((call) => call.args.includes('fetch'));
  assert.equal(fetch.options.env.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
  assert.equal(fetch.options.env.GITHUB_TOKEN, undefined);
});

test('dirty checkouts fail without fetching', async () => {
  const { calls, run } = checkout({ dirty: '?? local.txt' });
  await assert.rejects(pullCheckout('/apps/api', { run }), /local changes/);
  assert.equal(calls.length, 2);
});

test('rejects credential-bearing and non-GitHub remotes', async () => {
  for (const url of ['https://token@github.com/owner/app.git', 'https://example.com/owner/app.git', 'file:///tmp/repo']) {
    const { calls, run } = checkout({ url });
    await assert.rejects(pullCheckout('/apps/api', { run }), /GitHub HTTPS or SSH/);
    assert.ok(!calls.some((call) => call.args.includes('fetch')));
  }
});

test('fetch failure and divergent history prevent merging and do not expose remote output', async () => {
  for (const failure of ['fetch', 'merge-base']) {
    const { calls, run } = checkout({ failure });
    await assert.rejects(pullCheckout('/apps/api', { run }), (error) => error.status === 409 && !error.message.includes('secret'));
    assert.ok(!calls.some((call) => call.args[0] === 'merge'));
  }
});

test('credential helper returns credentials only for GitHub HTTPS get requests', () => {
  const helper = fileURLToPath(new URL('../scripts/git-credential.js', import.meta.url));
  for (const [action, protocol, host, expected] of [
    ['get', 'https', 'github.com', 'username=x-access-token\npassword=test-secret\n\n'],
    ['get', 'https', 'example.com', ''],
    ['get', 'http', 'github.com', ''],
    ['store', 'https', 'github.com', ''],
    ['erase', 'https', 'github.com', ''],
  ]) {
    const result = spawnSync(process.execPath, [helper, action], {
      input: `protocol=${protocol}\nhost=${host}\n\n`, encoding: 'utf8',
      env: { ...process.env, GITHUB_TOKEN: 'test-secret' },
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, expected);
  }
});

test('reads the current upstream repository', async () => {
  const { run } = checkout();
  assert.deepEqual(await readRepository('/apps/api', { run }), {
    remote: 'origin', repository: 'https://github.com/owner/app.git',
  });
});

test('changes the upstream remote without fetching, merging or switching branches', async () => {
  const { calls, run } = checkout();
  const result = await setRepository('/apps/api', ' git@github.com:owner/new-app.git ', { run });
  assert.deepEqual(result, { remote: 'origin', repository: 'git@github.com:owner/new-app.git' });
  assert.deepEqual(calls.at(-1).args, ['remote', 'set-url', 'origin', 'git@github.com:owner/new-app.git']);
  assert.ok(!calls.some((call) => call.args.includes('fetch') || call.args[0] === 'merge'));
});

test('invalid repository changes do not run Git', async () => {
  for (const url of ['', null, 'https://secret@github.com/owner/app.git', 'file:///tmp/repo', '--upload-pack=command']) {
    const { calls, run } = checkout();
    await assert.rejects(setRepository('/apps/api', url, { run }), (error) => error.status === 400);
    assert.equal(calls.length, 0);
  }
});

test('remote configuration failures are returned without leaking Git output', async () => {
  const { run } = checkout({ failure: 'set-url' });
  await assert.rejects(setRepository('/apps/api', 'https://github.com/owner/new-app.git', { run }),
    (error) => error.status === 409 && !error.message.includes('secret'));
});

test('detached HEAD can read and change origin without switching branches', async () => {
  const { calls, run } = checkout({ failure: 'symbolic-ref', remotes: ['backup', 'origin'] });
  assert.equal((await readRepository('/apps/api', { run })).remote, 'origin');
  const result = await setRepository('/apps/api', 'https://github.com/owner/new-app.git', { run });
  assert.equal(result.remote, 'origin');
  assert.deepEqual(calls.at(-1).args, ['remote', 'set-url', 'origin', 'https://github.com/owner/new-app.git']);
  assert.ok(!calls.some((call) => ['checkout', 'switch', 'fetch', 'merge'].includes(call.args[0])));
});

test('repository editing uses the single remote when origin and branch tracking are absent', async () => {
  for (const options of [
    { failure: 'symbolic-ref', remotes: ['github'] },
    { remote: '', remotes: ['github'] },
  ]) {
    const { calls, run } = checkout(options);
    assert.equal((await setRepository('/apps/api', 'https://github.com/owner/new-app.git', { run })).remote, 'github');
    assert.equal(calls.at(-1).args[2], 'github');
  }
});

test('repository editing follows the configured remote without requiring an upstream branch', async () => {
  const { calls, run } = checkout({ remote: 'github', failure: 'branch.main.merge' });
  assert.equal((await readRepository('/apps/api', { run })).remote, 'github');
  assert.ok(!calls.some((call) => call.args.includes('branch.main.merge')));
});

test('ambiguous or missing remotes do not change repository configuration', async () => {
  for (const remotes of [[], ['backup', 'github']]) {
    const { calls, run } = checkout({ failure: 'symbolic-ref', remotes });
    await assert.rejects(setRepository('/apps/api', 'https://github.com/owner/new-app.git', { run }),
      (error) => error.status === 409 && /Git remote/.test(error.message));
    assert.ok(!calls.some((call) => call.args.includes('set-url')));
  }
});

test('pulling still rejects detached HEAD before fetching', async () => {
  const { calls, run } = checkout({ failure: 'symbolic-ref' });
  await assert.rejects(pullCheckout('/apps/api', { run }), /Detached HEAD/);
  assert.ok(!calls.some((call) => call.args.includes('fetch')));
});

test('selected branch is validated and used for remote status checks', async () => {
  for (const branch of ['../main', '-option', 'feature//broken', 'main.lock', 'main:bad']) {
    const { calls, run } = checkout();
    await assert.rejects(pullCheckout('/apps/api', { run, branch }), /Invalid Git branch/);
    assert.equal(calls.length, 0);
  }
  const { calls, run: baseRun } = checkout();
  const run = async (...args) => {
    const result = await baseRun(...args);
    if (args[1].includes('ls-remote')) result.stdout = `${'a'.repeat(40)}\trefs/heads/staging`;
    return result;
  };
  assert.equal(await latestCommit('/apps/api', { run, branch: 'staging', remote: 'origin' }), 'a'.repeat(40));
  assert.deepEqual(calls.at(-1).args.slice(-2), ['origin', 'refs/heads/staging']);
});

test('upstream configuration failures reject the deployment without exposing Git output', async () => {
  for (const key of ['remote', 'merge']) {
    const { run } = checkout({ failure: `branch.Staging.${key}` });
    await assert.rejects(pullCheckout('/apps/api', { run, token: '', branch: 'Staging', remote: 'origin' }),
      (error) => error.status === 409 && /Cannot configure/.test(error.message) && !error.message.includes('secret'));
  }
});

test('checkout diagnostics distinguish metadata, ownership and permission failures without exposing stderr', async () => {
  for (const [stderr, status, message] of [
    ['fatal: not a git repository; secret', 400, /not a Git checkout/],
    ['fatal: detected dubious ownership in repository; secret', 403, /safe.directory/],
    ['fatal: Permission denied; secret', 403, /lacks permission/],
  ]) {
    const run = async () => { throw Object.assign(new Error('secret'), { stderr }); };
    await assert.rejects(readRepository('/apps/api', { run }),
      (error) => error.status === status && message.test(error.message) && !error.message.includes('secret'));
  }
});

test('missing Git executable and missing working directory have different diagnostics', async () => {
  const run = async () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); };
  const existingDirectory = fileURLToPath(new URL('../', import.meta.url));
  await assert.rejects(readRepository(existingDirectory, { run }),
    (error) => error.status === 503 && /process PATH/.test(error.message));
  const missingDirectory = fileURLToPath(new URL('../test/nonexistent-checkout/', import.meta.url));
  await assert.rejects(readRepository(missingDirectory, { run }),
    (error) => error.status === 400 && /does not exist/.test(error.message));
});

test('cloning validates the URL and destination before running Git', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-clone-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { calls, run } = checkout();
  for (const url of ['', null, 'https://secret@github.com/owner/app.git', 'file:///tmp/repo', '--upload-pack=command']) {
    await assert.rejects(cloneCheckout(path.join(directory, 'new'), url, { run }),
      (error) => error.status === 400);
  }
  await fs.writeFile(path.join(directory, 'keep.txt'), 'keep');
  await assert.rejects(cloneCheckout(directory, 'https://github.com/owner/app.git', { run }),
    (error) => error.status === 409 && /must be empty/.test(error.message));
  assert.equal(await fs.readFile(path.join(directory, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(calls.length, 0);
});

test('cloning creates parents and reuses scoped HTTPS and SSH authentication', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-clone-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const url of ['https://github.com/owner/app.git', 'git@github.com:owner/app.git']) {
    const { calls, run } = checkout();
    const destination = path.join(directory, 'parent', 'app');
    await cloneCheckout(destination, url, { run, token: 'test-secret' });
    assert.ok((await fs.stat(path.dirname(destination))).isDirectory());
    const call = calls[0];
    assert.equal(calls.length, 1);
    assert.equal(call.command, 'git');
    assert.deepEqual(call.args.slice(-4), ['clone', '--', url, destination]);
    assert.equal(call.options.cwd, path.dirname(destination));
    assert.equal(call.options.timeout, 120000);
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(call.options.env.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
    assert.ok(!call.args.join(' ').includes('test-secret'));
    assert.equal(call.options.env.GITHUB_TOKEN, url.startsWith('https:') ? 'test-secret' : undefined);
    assert.equal(call.args.includes('credential.helper='), url.startsWith('https:'));
  }
});

test('clone failures are explicit without exposing credentials or Git output', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-clone-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { run } = checkout({ failure: 'clone' });
  await assert.rejects(cloneCheckout(path.join(directory, 'app'), 'https://github.com/owner/app.git', { run }),
    (error) => error.status === 409 && /Git clone failed/.test(error.message) && !error.message.includes('secret'));
});

test('a real initial clone checks out files and configures the default branch upstream', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-clone-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const exec = promisify(execFile);
  const source = path.join(directory, 'source');
  await fs.mkdir(source);
  await exec('git', ['init', '--initial-branch=main', source]);
  await fs.writeFile(path.join(source, 'server.js'), 'console.log("hello");\n');
  await exec('git', ['add', 'server.js'], { cwd: source });
  await exec('git', ['-c', 'user.name=NodeAdmin Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial commit'], { cwd: source });
  // Redirect the validated GitHub URL locally so this exercises Git without network access.
  const url = 'https://github.com/owner/app.git';
  const run = (command, args, options) => exec(command, ['-c', `url.${source}.insteadOf=${url}`, ...args], options);
  const runRemoteCheck = (command, args, options) => exec(command,
    args.includes('ls-remote') ? ['-c', `url.${source}.insteadOf=${url}`, ...args] : args, options);
  for (const existing of [false, true]) {
    const destination = path.join(directory, existing ? 'empty' : 'new', 'app');
    if (existing) await fs.mkdir(destination, { recursive: true });
    await cloneCheckout(destination, url, { run, token: '' });
    assert.equal((await fs.readFile(path.join(destination, 'server.js'), 'utf8')).replace(/\r\n/g, '\n'),
      existing ? 'console.log("updated");\n' : 'console.log("hello");\n');
    assert.equal((await exec('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      { cwd: destination })).stdout.trim(), 'origin/main');
    assert.equal((await readRepository(destination)).repository, url);
    const checkedOut = await checkoutCommit(destination);
    assert.equal(await latestCommit(destination, { run: runRemoteCheck, token: '' }), checkedOut);
    if (!existing) {
      await fs.writeFile(path.join(source, 'server.js'), 'console.log("updated");\n');
      await exec('git', ['add', 'server.js'], { cwd: source });
      await exec('git', ['-c', 'user.name=NodeAdmin Test', '-c', 'user.email=test@example.com',
        '-c', 'commit.gpgsign=false', 'commit', '-m', 'Update'], { cwd: source });
      assert.notEqual(await latestCommit(destination, { run: runRemoteCheck, token: '' }), checkedOut);
      assert.equal(await checkoutCommit(destination), checkedOut);
    }
  }
});

test('Staging -> main -> Staging preserves upstreams for subsequent deployments and rejects unsafe updates', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-branch-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const exec = promisify(execFile);
  const source = path.join(directory, 'source');
  const destination = path.join(directory, 'app');
  const url = 'https://github.com/owner/app.git';
  await fs.mkdir(source);
  const git = (cwd, args) => exec('git', args, { cwd });
  const commit = (cwd, message) => git(cwd, ['-c', 'user.name=NodeAdmin Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit', '-m', message]);
  await git(source, ['init', '--initial-branch=main']);
  await fs.writeFile(path.join(source, 'server.js'), 'main\n');
  await git(source, ['add', 'server.js']);
  await commit(source, 'Initial');
  await git(source, ['switch', '-c', 'Staging']);
  await fs.writeFile(path.join(source, 'server.js'), 'staging\n');
  await git(source, ['add', 'server.js']);
  await commit(source, 'Staging');
  await git(source, ['switch', 'main']);
  const run = (command, args, options) => exec(command,
    args.includes('fetch') || args.includes('ls-remote') ? ['-c', `url.${source}.insteadOf=${url}`, ...args] : args, options);
  await exec('git', ['-c', `url.${source}.insteadOf=${url}`, 'clone', url, destination]);
  // Tracking must work even when fetch does not create remote-tracking refs.
  await git(destination, ['config', '--unset-all', 'remote.origin.fetch']);
  await git(destination, ['remote', 'rename', 'origin', 'github']);
  const verifyUpstream = async (branch) => {
    assert.equal((await git(destination, ['branch', '--show-current'])).stdout.trim(), branch);
    assert.equal((await git(destination, ['config', '--get', `branch.${branch}.remote`])).stdout.trim(), 'github');
    assert.equal((await git(destination, ['config', '--get', `branch.${branch}.merge`])).stdout.trim(), `refs/heads/${branch}`);
    assert.deepEqual(await deploymentTarget(destination), { repository: 'owner/app', branch });
    const latest = await latestCommit(destination, { run, token: '' });
    await pullCheckout(destination, { run, token: '' });
    assert.equal(await checkoutCommit(destination), latest);
  };
  await pullCheckout(destination, { run, token: '', branch: 'Staging', remote: 'github' });
  await verifyUpstream('Staging');
  assert.equal((await fs.readFile(path.join(destination, 'server.js'), 'utf8')).trim(), 'staging');

  await git(source, ['switch', 'Staging']);
  await fs.writeFile(path.join(source, 'server.js'), 'updated staging\n');
  await git(source, ['add', 'server.js']);
  await commit(source, 'Update staging');
  await verifyUpstream('Staging');
  assert.equal((await fs.readFile(path.join(destination, 'server.js'), 'utf8')).trim(), 'updated staging');

  for (const missing of [['remote', 'merge'], ['remote'], ['merge']]) {
    await pullCheckout(destination, { run, token: '', branch: 'main', remote: 'github' });
    await verifyUpstream('main');
    for (const key of missing) await git(destination, ['config', '--unset-all', `branch.Staging.${key}`]);
    await pullCheckout(destination, { run, token: '', branch: 'Staging', remote: 'github' });
    await verifyUpstream('Staging');
  }

  await fs.writeFile(path.join(destination, 'server.js'), 'local\n');
  await assert.rejects(pullCheckout(destination, { run, token: '', branch: 'main', remote: 'github' }), /local changes/);
  assert.equal((await git(destination, ['branch', '--show-current'])).stdout.trim(), 'Staging');
  await git(destination, ['add', 'server.js']);
  await commit(destination, 'Local');
  await assert.rejects(pullCheckout(destination, { run, token: '' }), /ahead of or diverges/);
  await pullCheckout(destination, { run, token: '', branch: 'main', remote: 'github' });
  await assert.rejects(pullCheckout(destination, { run, token: '', branch: 'Staging', remote: 'github' }), /ahead of or diverges/);
  assert.equal((await git(destination, ['branch', '--show-current'])).stdout.trim(), 'main');
  await assert.rejects(pullCheckout(destination, { run, token: '', branch: 'missing', remote: 'github' }), /Git fetch failed/);
  assert.equal((await git(destination, ['branch', '--show-current'])).stdout.trim(), 'main');
});