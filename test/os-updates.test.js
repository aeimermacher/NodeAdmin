import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as osUpdates from '../src/os-updates.js';
import { createScheduler } from '../src/os-update-scheduler.js';

test('OS operations require opt-in and serialize updates and reboots', async (t) => {
  const previous = process.env.NODEADMIN_OS_UPDATES;
  t.after(() => {
    if (previous === undefined) delete process.env.NODEADMIN_OS_UPDATES;
    else process.env.NODEADMIN_OS_UPDATES = previous;
  });
  delete process.env.NODEADMIN_OS_UPDATES;
  await assert.rejects(osUpdates.status(), { status: 403 });
  await assert.rejects(osUpdates.update(), { status: 403 });
  await assert.rejects(osUpdates.reboot(), { status: 403 });
  process.env.NODEADMIN_OS_UPDATES = '1';

  assert.equal((await osUpdates.status({ access: async () => {} })).rebootRequired, true);
  assert.equal((await osUpdates.status({ access: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); } })).rebootRequired, false);
  await assert.rejects(osUpdates.status({ access: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }), /denied/);

  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const pending = osUpdates.update({ execute: async (args) => {
    calls.push(args);
    if (calls.length === 1) await wait;
    return 'done';
  } });
  assert.equal((await osUpdates.status()).busy, true);
  await assert.rejects(osUpdates.update({ execute: async () => {} }), { status: 409 });
  await assert.rejects(osUpdates.reboot({ execute: async () => {} }), { status: 409 });
  release();
  const result = await pending;
  assert.equal(result.output, 'done');
  assert.equal(typeof result.rebootRequired, 'boolean');
  assert.deepEqual(calls, [
    ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', '-o', 'APT::Update::Error-Mode=any', 'update'],
    ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', '-y', '-o', 'Dpkg::Options::=--force-confold', 'upgrade'],
  ]);
  assert.equal((await osUpdates.status()).busy, false);
  await osUpdates.reboot({ execute: async (args) => assert.deepEqual(args, ['/usr/bin/systemctl', 'reboot']) });
});

test('a failed package-list refresh does not start the upgrade or leave the lock held', async (t) => {
  const previous = process.env.NODEADMIN_OS_UPDATES;
  t.after(() => {
    if (previous === undefined) delete process.env.NODEADMIN_OS_UPDATES;
    else process.env.NODEADMIN_OS_UPDATES = previous;
  });
  process.env.NODEADMIN_OS_UPDATES = '1';
  let calls = 0;
  await assert.rejects(osUpdates.update({ execute: async () => {
    calls++;
    throw new Error('refresh failed');
  } }), /refresh failed/);
  assert.equal(calls, 1);
  assert.equal((await osUpdates.status()).busy, false);
});

test('scheduled reboot checks the marker while holding the OS operation lock', async (t) => {
  const previous = process.env.NODEADMIN_OS_UPDATES;
  t.after(() => {
    if (previous === undefined) delete process.env.NODEADMIN_OS_UPDATES;
    else process.env.NODEADMIN_OS_UPDATES = previous;
  });
  process.env.NODEADMIN_OS_UPDATES = '1';
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const pending = osUpdates.rebootIfRequired({
    access: async () => { await wait; },
    execute: async () => { calls++; },
  });
  await assert.rejects(osUpdates.update({ execute: async () => {} }), { status: 409 });
  release();
  assert.equal(await pending, true);
  assert.equal(calls, 1);
  assert.equal(await osUpdates.rebootIfRequired({
    access: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); },
    execute: async () => { calls++; },
  }), false);
  assert.equal(calls, 1);
  await assert.rejects(osUpdates.rebootIfRequired({
    access: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    execute: async () => { calls++; },
  }), /denied/);
});

test('scheduler runs at local scheduled times at most once per date across restarts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-schedule-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [];
  const options = {
    file: path.join(dir, 'schedule.json'),
    update: async () => { calls.push('update'); return { output: '', rebootRequired: true }; },
    reboot: async () => { calls.push('reboot'); return true; },
  };
  const tick = createScheduler(options);
  await tick(new Date(2027, 0, 3, 1, 59));
  await tick(new Date(2027, 0, 3, 2, 0));
  await tick(new Date(2027, 0, 3, 2, 0, 30));
  await tick(new Date(2027, 0, 3, 3, 0));
  await createScheduler(options)(new Date(2027, 0, 3, 2, 0, 45));
  await tick(new Date(2027, 0, 4, 2, 0));
  await tick(new Date(2027, 0, 4, 3, 0));
  await createScheduler(options)(new Date(2027, 0, 4, 3, 0, 10));
  await tick(new Date(2027, 0, 4, 3, 1));
  assert.deepEqual(calls, ['update', 'update', 'reboot']);
});

test('scheduler records failed attempts and does not retry them after a restart', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-schedule-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const options = {
    file: path.join(dir, 'schedule.json'),
    update: async () => { calls++; throw new Error('update failed'); },
  };
  const now = new Date(2027, 0, 4, 2, 0);
  await assert.rejects(createScheduler(options)(now), /update failed/);
  await createScheduler(options)(now);
  assert.equal(calls, 1);
});

test('scheduler refuses to run when its persisted state is invalid', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodeadmin-schedule-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'schedule.json');
  await fs.writeFile(file, '{"update": 123}');
  let calls = 0;
  const tick = createScheduler({ file, update: async () => { calls++; } });
  await assert.rejects(tick(new Date(2027, 0, 4, 2, 0)), /Invalid OS update schedule state/);
  assert.equal(calls, 0);
});
