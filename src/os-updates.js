import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';

const apt = ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get'];
const updateArgs = [...apt, '-o', 'APT::Update::Error-Mode=any', 'update'];
const upgradeArgs = [...apt, '-y', '-o', 'Dpkg::Options::=--force-confold', 'upgrade'];
let busy = false;

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', ['-n', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const collect = (chunk) => { output = (output + chunk.toString()).slice(-16000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve(output);
      else reject(new Error(`Command failed (${signal || `exit ${code}`}): ${output.trim() || 'no output'}`));
    });
  });
}

function enabled() {
  if (process.env.NODEADMIN_OS_UPDATES !== '1') {
    throw Object.assign(new Error('OS updates are disabled on this instance'), { status: 403 });
  }
}

async function exclusive(operation) {
  enabled();
  if (busy) throw Object.assign(new Error('An OS operation is already in progress'), { status: 409 });
  busy = true;
  try {
    return await operation();
  } finally {
    busy = false;
  }
}

export async function status({ access = fs.access } = {}) {
  enabled();
  let rebootRequired = true;
  try {
    await access('/var/run/reboot-required');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    rebootRequired = false;
  }
  return { busy, rebootRequired, automaticSchedule: true };
}

export function update({ execute = run } = {}) {
  return exclusive(async () => {
    await execute(updateArgs);
    const output = await execute(upgradeArgs);
    const { rebootRequired } = await status();
    return { output, rebootRequired };
  });
}

export function reboot({ execute = run } = {}) {
  return exclusive(async () => {
    await execute(['/usr/bin/systemctl', 'reboot']);
  });
}

export function rebootIfRequired({ execute = run, access = fs.access } = {}) {
  return exclusive(async () => {
    const { rebootRequired } = await status({ access });
    if (!rebootRequired) return false;
    await execute(['/usr/bin/systemctl', 'reboot']);
    return true;
  });
}
