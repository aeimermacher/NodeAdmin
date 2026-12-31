import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import { githubToken } from './settings.js';

const exec = promisify(execFile);
const credentialHelper = fileURLToPath(new URL('../scripts/git-credential.js', import.meta.url));

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function gitRunner(workingDirectory, run) {
  if (!workingDirectory) fail(400, 'This service has no working directory');
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
  delete env.GITHUB_TOKEN;
  delete env.NODEADMIN_API_KEY;
  const git = async (args, message, options = {}) => {
    try {
      const { stdout } = await run('git', args, {
        cwd: workingDirectory, env, timeout: 120000, maxBuffer: 1024 * 1024, ...options,
      });
      return stdout.trim();
    } catch (error) {
      if (error.code === 'ENOENT') {
        const directory = await fs.stat(workingDirectory).catch(() => null);
        if (!directory?.isDirectory()) fail(400, `Working directory does not exist or is inaccessible: ${workingDirectory}`);
        fail(503, 'Git executable was not found in the NodeAdmin process PATH');
      }
      const stderr = String(error.stderr || '');
      if (/detected dubious ownership/i.test(stderr)) {
        fail(403, `Git detected dubious ownership in ${workingDirectory}. Verify its owner, then configure safe.directory for this exact path as the account running NodeAdmin`);
      }
      if (/not a git repository/i.test(stderr)) {
        fail(400, `Working directory is not a Git checkout: ${workingDirectory}. It must contain Git metadata, not just downloaded source files`);
      }
      if (error.code === 'EACCES' || /permission denied|operation not permitted/i.test(stderr)) {
        fail(403, `The NodeAdmin account lacks permission to access Git or the checkout at ${workingDirectory}`);
      }
      fail(409, message);
    }
  };
  return { git, env };
}

async function upstream(git) {
  const branch = await git(['symbolic-ref', '--short', 'HEAD'], 'Detached HEAD; switch to a branch with an upstream first');
  const remote = await git(['config', '--get', `branch.${branch}.remote`], 'Current branch has no upstream remote');
  const ref = await git(['config', '--get', `branch.${branch}.merge`], 'Current branch has no upstream branch');
  if (!remote || remote.startsWith('-') || !ref.startsWith('refs/heads/')) {
    fail(400, 'Current branch must track a remote branch');
  }
  return { remote, ref };
}

function validateRepository(value) {
  const url = typeof value === 'string' ? value.trim() : '';
  const https = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(url);
  const ssh = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(url);
  if (!https && !ssh) fail(400, 'Repository must use a GitHub HTTPS or SSH URL without embedded credentials');
  return { url, https };
}

export function validateBranch(value) {
  if (typeof value !== 'string') fail(400, 'Branch must be a string');
  const branch = value.trim();
  if (branch && (branch.length > 255 || branch === '@' || branch.startsWith('-') ||
      branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.') ||
      /\.\.|@\{|\/\/|[\x00-\x20\x7f~^:?*\\[]/.test(branch) ||
      branch.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock')))) {
    fail(400, 'Invalid Git branch name');
  }
  return branch;
}

function validateRemote(remote) {
  if (!remote || remote === '.' || remote.startsWith('-')) fail(400, 'Invalid upstream remote');
  return remote;
}

async function repositoryRemote(git) {
  await git(['rev-parse', '--show-toplevel'], 'Working directory is not a Git checkout, or Git is unavailable');
  const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], 'Cannot read the current branch').catch(() => '');
  if (branch) {
    const remote = await git(['config', '--get', `branch.${branch}.remote`], 'Cannot read the upstream remote').catch(() => '');
    if (remote && remote !== '.') {
      if (remote.startsWith('-')) fail(400, 'Invalid upstream remote');
      return remote;
    }
  }
  const remotes = (await git(['remote'], 'Cannot list Git remotes')).split(/\r?\n/).filter(Boolean);
  if (remotes.includes('origin')) return 'origin';
  if (remotes.length === 1 && !remotes[0].startsWith('-')) return remotes[0];
  fail(409, remotes.length ? 'Multiple Git remotes; configure a branch upstream or an origin remote first' : 'No Git remote configured');
}

export async function readRepository(workingDirectory, { run = exec, remote: selectedRemote } = {}) {
  const { git } = gitRunner(workingDirectory, run);
  const remote = selectedRemote ? validateRemote(selectedRemote) : await repositoryRemote(git);
  const url = await git(['remote', 'get-url', remote], 'Cannot read the upstream remote URL');
  return { remote, repository: validateRepository(url).url };
}

export async function setRepository(workingDirectory, repository, { run = exec, remote: selectedRemote } = {}) {
  const { url } = validateRepository(repository);
  const { git } = gitRunner(workingDirectory, run);
  const remote = selectedRemote ? validateRemote(selectedRemote) : await repositoryRemote(git);
  await git(['remote', 'set-url', remote, url], 'Cannot change the Git remote URL; check checkout permissions');
  return { remote, repository: url };
}

function remoteAuthentication(env, https, token) {
  const args = [];
  const authEnv = { ...env };
  if (https && token) {
    const shellQuote = (value) => `'${value.replace(/'/g, "'\\''")}'`;
    args.push('-c', 'credential.helper=', '-c', `credential.helper=!${shellQuote(process.execPath)} ${shellQuote(credentialHelper)}`);
    authEnv.GITHUB_TOKEN = token;
  }
  return { args, env: authEnv };
}

export async function cloneCheckout(workingDirectory, repository, { run = exec, token } = {}) {
  const { url, https } = validateRepository(repository);
  if (!workingDirectory || !path.isAbsolute(workingDirectory)) fail(400, 'Working directory must be an absolute path');
  try {
    const entries = await fs.readdir(workingDirectory);
    if (entries.length) fail(409, 'Working directory must be empty to clone a repository');
  } catch (error) {
    if (error.code === 'ENOTDIR') fail(400, 'Working directory must be a directory');
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      fail(403, 'The NodeAdmin account lacks permission to access the clone destination');
    }
    if (error.code !== 'ENOENT') throw error;
  }
  const parent = path.dirname(workingDirectory);
  await fs.mkdir(parent, { recursive: true });
  const { git, env } = gitRunner(parent, run);
  const auth = remoteAuthentication(env, https, https && token === undefined ? await githubToken() : token);
  await git([...auth.args, 'clone', '--', url, workingDirectory],
    'Git clone failed. Check that the destination is empty, network access and GitHub credentials (SSH deploy key or GITHUB_TOKEN)',
    { env: auth.env });
}

async function headCommit(git) {
  const commit = await git(['rev-parse', '--verify', 'HEAD^{commit}'], 'Cannot read the checkout commit');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) fail(409, 'Invalid checkout commit');
  return commit;
}

export async function readCheckoutCommit(workingDirectory, { run = exec } = {}) {
  const { git } = gitRunner(workingDirectory, run);
  return headCommit(git);
}

export async function checkoutCommit(workingDirectory, { run = exec } = {}) {
  const { git } = gitRunner(workingDirectory, run);
  const commit = await headCommit(git);
  const changes = await git(['status', '--porcelain'], 'Cannot check the Git working tree');
  if (changes) fail(409, 'Git checkout has local changes or untracked files');
  return commit;
}

async function target(git, branch, remote) {
  if (!branch) return upstream(git);
  return { remote: remote ? validateRemote(remote) : await repositoryRemote(git), ref: `refs/heads/${validateBranch(branch)}` };
}

export async function deploymentTarget(workingDirectory, { branch = '', remote, run = exec } = {}) {
  const { git } = gitRunner(workingDirectory, run);
  const selected = await target(git, branch, remote);
  const url = await git(['remote', 'get-url', selected.remote], 'Cannot read the upstream remote URL');
  const { url: repository } = validateRepository(url);
  const identity = repository.replace(/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/, '')
    .replace(/\/$/, '').replace(/\.git$/i, '').toLowerCase();
  return { repository: identity, branch: selected.ref.slice('refs/heads/'.length) };
}

export async function latestCommit(workingDirectory, { run = exec, token, branch = '', remote } = {}) {
  const { git, env } = gitRunner(workingDirectory, run);
  const selected = await target(git, branch, remote);
  const { ref } = selected;
  const url = await git(['remote', 'get-url', selected.remote], 'Cannot read the upstream remote URL');
  const { https } = validateRepository(url);
  const auth = remoteAuthentication(env, https, https && token === undefined ? await githubToken() : token);
  const output = await git([...auth.args, 'ls-remote', '--exit-code', '--', selected.remote, ref],
    'Cannot check the upstream commit. Check network access and GitHub credentials',
    { env: auth.env, timeout: 15000 });
  const match = /^(?:([a-f0-9]{40}|[a-f0-9]{64}))\t([^\r\n]+)$/i.exec(output);
  if (!match || match[2] !== ref) fail(409, 'Upstream branch did not return a valid commit');
  return match[1];
}

export async function pullCheckout(workingDirectory, { run = exec, token, branch = '', remote } = {}) {
  const { git, env } = gitRunner(workingDirectory, run);
  branch = validateBranch(branch);
  await git(['rev-parse', '--show-toplevel'], 'Working directory is not a Git checkout, or Git is unavailable');
  const changes = await git(['status', '--porcelain'], 'Cannot check the Git working tree');
  if (changes) fail(409, 'Git checkout has local changes or untracked files; commit, stash or remove them first');
  const selected = await target(git, branch, remote);
  const { ref } = selected;
  const url = await git(['remote', 'get-url', selected.remote], 'Cannot read the upstream remote URL');
  const { https } = validateRepository(url);

  const auth = remoteAuthentication(env, https, https && token === undefined ? await githubToken() : token);
  await git([...auth.args, 'fetch', '--no-tags', selected.remote, ref],
    'Git fetch failed. Check network access and GitHub credentials (SSH deploy key or GITHUB_TOKEN)', { env: auth.env });
  if (branch) {
    const localRefs = await git(['for-each-ref', '--format=%(refname)', ref], 'Cannot list local branches');
    if (!localRefs.split(/\r?\n/).includes(ref)) {
      await git(['switch', '--no-overwrite-ignore', '--no-track', '-c', branch, 'FETCH_HEAD'],
        'Cannot create or switch to the selected branch; service was not restarted');
    } else {
      await git(['merge-base', '--is-ancestor', ref, 'FETCH_HEAD'],
        'Selected local branch is ahead of or diverges from upstream; reconcile it before updating');
      await git(['switch', '--no-overwrite-ignore', '--no-guess', '--', branch],
        'Cannot switch to the selected branch; service was not restarted');
    }
  } else {
    await git(['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'],
      'Local history is ahead of or diverges from upstream; reconcile it before updating');
  }
  await git(['merge', '--ff-only', '--no-overwrite-ignore', 'FETCH_HEAD'], 'Git fast-forward failed; service was not restarted');
  if (branch) {
    await git(['config', `branch.${branch}.remote`, selected.remote],
      'Cannot configure the selected branch upstream remote; service was not restarted');
    await git(['config', `branch.${branch}.merge`, ref],
      'Cannot configure the selected branch upstream branch; service was not restarted');
  }
}