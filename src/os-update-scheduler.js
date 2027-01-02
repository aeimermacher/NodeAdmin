import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as osUpdates from './os-updates.js';

const stateFile = path.resolve(process.env.DATA_DIR || 'data', 'os-update-schedule.json');

async function load(file) {
  let contents;
  try {
    contents = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const state = JSON.parse(contents);
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      Object.entries(state).some(([key, value]) =>
        !['update', 'reboot'].includes(key) || typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))) {
    throw new Error('Invalid OS update schedule state');
  }
  return state;
}

async function save(file, state) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.os-update-schedule-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export function createScheduler({ file = stateFile, update = osUpdates.update, reboot = osUpdates.rebootIfRequired } = {}) {
  let running;
  let busyNotice;
  return async function tick(now = new Date()) {
    let action;
    if (now.getHours() === 2 && now.getMinutes() === 0) action = 'update';
    else if (now.getDay() === 1 && now.getHours() === 3 && now.getMinutes() === 0) action = 'reboot';
    else return;
    const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
    if (running) {
      const notice = `${action}:${date}`;
      if (running !== action && busyNotice !== notice) {
        console.warn(`Scheduled OS ${action} delayed: another scheduled operation is still in progress; it will be missed if the operation does not finish within the scheduled minute`);
        busyNotice = notice;
      }
      return;
    }
    running = action;
    try {
      const state = await load(file);
      if (state[action] === date) return;
      state[action] = date;
      await save(file, state);
      if (action === 'update') {
        console.log('Starting scheduled OS update');
        const result = await update();
        console.log(`Scheduled OS update complete; reboot ${result.rebootRequired ? 'required' : 'not required'}.\n${result.output}`);
      } else {
        const requested = await reboot();
        console.log(requested ? 'Scheduled reboot requested' : 'Scheduled reboot not needed');
      }
    } finally {
      running = undefined;
    }
  };
}

export function startOsUpdateScheduler() {
  if (process.env.NODEADMIN_OS_UPDATES !== '1') return;
  const tick = createScheduler();
  const check = () => tick().catch((error) => console.error('Scheduled OS operation failed:', error.message));
  console.log('OS updates scheduled daily at 02:00; required reboot Monday at 03:00 (local time)');
  check();
  setInterval(check, 10000).unref();
}
