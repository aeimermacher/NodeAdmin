import test from 'node:test';
import assert from 'node:assert/strict';
import * as osUpdates from '../src/os-updates.js';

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
