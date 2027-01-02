import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

test('server package updates run selected remotes first and offer separate confirmed reboots', async () => {
  const elements = new Map();
  function makeElement() {
    return {
      listeners: {}, children: [],
      addEventListener(type, handler) { this.listeners[type] = handler; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      showModal() { this.open = true; },
      close() { this.open = false; },
    };
  }
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, makeElement());
    return elements.get(selector);
  }
  element('#import-form').scope = makeElement();
  element('#import-form').instance = makeElement();
  const calls = [];
  let confirmed = true;
  const fetch = async (url, options) => {
    calls.push(`${options.method} ${url}`);
    if (url === '/api/me') return Response.json({ authenticated: false });
    if (url === '/api/instances') return Response.json([{ id: 'one', name: 'One' }]);
    if (options.method === 'GET' && url.endsWith('/os-updates')) return Response.json({
      busy: false, rebootRequired: false, ...(url === '/api/os-updates' ? { automaticSchedule: true } : {}),
    });
    if (options.method === 'POST' && url.endsWith('/os-updates')) return Response.json({ rebootRequired: true, output: 'upgraded' });
    if (url.endsWith('/os-updates/reboot')) return new Response(null, { status: 204 });
    if (url.endsWith('/services')) return Response.json([]);
    if (url.endsWith('/statistics')) return Response.json({ cpu: null, memory: { percent: 0, used: 0, total: 1 }, disk: { percent: 0, used: 0, total: 1 } });
    throw new Error(`Unexpected request: ${url}`);
  };
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {
    document: { querySelector: element, createElement: makeElement }, fetch,
    confirm: () => confirmed, setTimeout: () => 0, clearTimeout() {}, clearInterval() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  await element('#os-updates-btn').listeners.click();
  assert.match(element('#os-updates-list').children[0].children[2].textContent, /daily at 02:00.*Monday at 03:00/);
  assert.equal(element('#os-updates-list').children[1].children.length, 2);
  for (const row of element('#os-updates-list').children) {
    row.children[0].children[0].onchange({ target: { checked: true } });
  }
  confirmed = false;
  await element('#os-updates-run').listeners.click();
  assert.equal(calls.filter((call) => call.startsWith('POST')).length, 0);
  confirmed = true;
  await element('#os-updates-run').listeners.click();
  assert.deepEqual(calls.filter((call) => call.startsWith('POST')), [
    'POST /api/instances/one/proxy/os-updates', 'POST /api/os-updates',
  ]);
  const remote = element('#os-updates-list').children[1];
  assert.equal(remote.children[1].textContent, 'Update complete. Reboot required.');
  confirmed = false;
  await remote.children[3].onclick();
  assert.equal(calls.some((call) => call.endsWith('/reboot')), false);
  confirmed = true;
  await remote.children[3].onclick();
  assert.ok(calls.includes('POST /api/instances/one/proxy/os-updates/reboot'));
});

test('refresh all checks every instance and reports individual failures', async () => {
  const elements = new Map();
  function element(selector) {
    if (!elements.has(selector)) {
      elements.set(selector, {
        listeners: {},
        addEventListener(type, handler) { this.listeners[type] = handler; },
        append() {},
        replaceChildren() {},
      });

    }
    return elements.get(selector);
  }
  element('#import-form').scope = element('import-scope');
  element('#import-form').instance = element('import-instance');
  const calls = [];
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const fetch = async (url, options) => {
    calls.push(`${options.method} ${url}`);
    if (url === '/api/me') return Response.json({ authenticated: false });
    if (url === '/api/instances') return Response.json([{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }]);
    if (options.method === 'POST') {
      if (url.includes('/one/')) {
        await waiting;
        return Response.json({ error: 'Offline' }, { status: 502 });
      }
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/statistics')) return Response.json({ cpu: null, memory: { percent: 0, used: 0, total: 1 }, disk: { percent: 0, used: 0, total: 1 } });
    if (url.endsWith('/services')) return Response.json([]);
    throw new Error(`Unexpected request: ${url}`);
  };
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {
    document: { querySelector: element, createElement: element },
    fetch, setTimeout: () => 0, clearTimeout() {}, clearInterval() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  const button = element('#refresh-git-btn');
  const action = button.listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(button.disabled, true);
  assert.ok(calls.includes('POST /api/services/refresh-commits'));
  assert.ok(calls.includes('POST /api/instances/one/proxy/services/refresh-commits'));
  assert.ok(calls.includes('POST /api/instances/two/proxy/services/refresh-commits'));
  release();
  await action;
  assert.equal(button.disabled, false);
  assert.match(element('#toast').textContent, /One: Offline/);
  assert.ok(calls.includes('GET /api/instances/two/proxy/services'));
});

test('bulk update groups targets by branch, reports exclusions and updates the local console last', async () => {
  const elements = new Map();
  function makeElement() {
    return {
      listeners: {}, children: [], value: '',
      addEventListener(type, handler) { this.listeners[type] = handler; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) {
        this.children = children;
        if (children[0]?.value !== undefined) this.value = children[0].value;
      },
      showModal() { this.open = true; },
      close() { this.open = false; },
    };
  }
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, makeElement());
    return elements.get(selector);
  }
  element('#import-form').scope = makeElement();
  element('#import-form').instance = makeElement();
  const calls = [];
  const services = {
    local: [
      { name: 'console', workingDirectory: '/console', isCurrentInstance: true },
      { name: 'app', workingDirectory: '/app' },
      { name: 'other-branch', workingDirectory: '/other' },
    ],
    one: [{ name: 'remote', workingDirectory: '/remote' }, { name: 'missing', workingDirectory: '/missing' }],
  };
  const fetch = async (url, options) => {
    calls.push({ url, ...options });
    if (url === '/api/me') return Response.json({ authenticated: false });
    if (url === '/api/instances') return Response.json([{ id: 'one', name: 'One' }]);
    if (url.endsWith('/statistics')) return Response.json({ cpu: null, memory: { percent: 0, used: 0, total: 1 }, disk: { percent: 0, used: 0, total: 1 } });
    if (options.method === 'GET' && url.endsWith('/services')) return Response.json(services[url.includes('/one/') ? 'one' : 'local']);
    if (url.endsWith('/deployment-target')) {
      if (url.includes('/missing/')) return Response.json({ error: 'No Git remote configured' }, { status: 409 });
      return Response.json({ repository: 'owner/app', branch: url.includes('/other-branch/') ? 'staging' : 'main' });
    }
    if (options.method === 'POST' && url.endsWith('/update')) {
      if (url.includes('/remote/')) return Response.json({ error: 'Build failed' }, { status: 409 });
      if (url.includes('/console/')) throw new TypeError('Connection lost');
      return Response.json({ activeState: 'active' });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {
    document: { querySelector: element, createElement: makeElement }, fetch,
    confirm: () => true, setTimeout: () => 0, clearTimeout() {}, clearInterval() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  await element('#bulk-update-btn').listeners.click();
  assert.equal(element('#bulk-target').children.length, 2);
  assert.match(element('#bulk-errors').children[0].textContent, /missing.*No Git remote/);
  assert.equal(element('#bulk-preview').children.length, 3);
  await element('#bulk-run').listeners.click();
  const updates = calls.filter((call) => call.url.endsWith('/update'));
  assert.deepEqual(updates.map((call) => call.url), [
    '/api/instances/one/proxy/services/remote/update',
    '/api/services/app/update',
    '/api/services/console/update',
  ]);
  for (const update of updates) {
    assert.deepEqual(JSON.parse(update.body), { expectedTarget: { repository: 'owner/app', branch: 'main' } });
  }
  assert.match(element('#bulk-preview').children[0].textContent, /Failed: Build failed/);
  assert.match(element('#bulk-preview').children[1].textContent, /Updated and restarted/);
  assert.match(element('#bulk-preview').children[2].textContent, /Outcome unknown/);
});

test('update notice tracks known running differences across instances', async () => {
  const elements = new Map();
  function makeElement() {
    return {
      listeners: {}, children: [], attributes: {},
      addEventListener(type, handler) { this.listeners[type] = handler; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(name, value) { this.attributes[name] = value; },
    };
  }
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, makeElement());
    return elements.get(selector);
  }
  element('#import-form').scope = makeElement();
  element('#import-form').instance = makeElement();
  let local = [];
  let remote = [];
  const updates = [];
  let confirmed = false;
  let confirmation;
  let release;
  const waitForUpdate = new Promise((resolve) => { release = resolve; });
  const fetch = async (url, options) => {
    if (url === '/api/me') return Response.json({ authenticated: false });
    if (url === '/api/instances') return Response.json([{ id: 'one', name: 'One' }]);
    if (url.endsWith('/statistics')) return Response.json({ cpu: null, memory: { percent: 0, used: 0, total: 1 }, disk: { percent: 0, used: 0, total: 1 } });
    if (url.endsWith('/update')) {
      updates.push({ url, body: JSON.parse(options.body) });
      await waitForUpdate;
      return Response.json({ activeState: 'active' });
    }
    if (url.endsWith('/services')) return Response.json(url.includes('/one/') ? remote : local);
    throw new Error(`Unexpected request: ${url}`);
  };
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const context = vm.createContext({
    document: { querySelector: element, createElement: makeElement }, fetch,
    confirm: (message) => { confirmation = message; return confirmed; },
    setTimeout: () => 0, clearTimeout() {}, clearInterval() {},
  });
  vm.runInContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  local = [
    { name: 'unknown', git: { runningCommit: null, checkoutCommit: 'old', latestCommit: 'new' } },
    { name: 'unchecked', git: { runningCommit: 'old', latestCommit: null } },
    { name: 'current', git: { runningCommit: 'new', checkoutCommit: 'old', latestCommit: 'new' } },
  ];
  await vm.runInContext('refresh()', context);
  assert.equal(element('#update-notice').hidden, true);

  remote = [{ name: 'remote', workingDirectory: '/app', deploymentBranch: 'staging', git: { runningCommit: 'old', latestCommit: 'new' } }];
  await vm.runInContext('refresh()', context);
  assert.equal(element('#update-notice').hidden, false);
  assert.match(element('#update-summary').textContent, /^1 service is /);
  let notice = element('#update-services').children[0];
  assert.equal(notice.children[0].textContent, 'One / remote (staging)');
  assert.equal(notice.children[1].attributes['aria-label'], 'Pull and restart One / remote');
  await notice.children[1].onclick();
  assert.match(confirmation, /staging.*remote.*One/);
  assert.equal(updates.length, 0);

  local.push({ name: 'local', workingDirectory: '/local', git: { runningCommit: 'old', latestCommit: 'new' } });
  await vm.runInContext('refresh()', context);
  assert.match(element('#update-summary').textContent, /^2 services are /);
  assert.equal(element('#update-services').children[0].children[0].textContent, 'Local / local');

  confirmed = true;
  notice = element('#update-services').children[1];
  const action = notice.children[1].onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element('#update-services').children[1].children[1].disabled, true);
  assert.deepEqual(updates, [{ url: '/api/instances/one/proxy/services/remote/update', body: {} }]);
  release();
  await action;
  await vm.runInContext('refresh()', context);
  assert.equal(element('#update-services').children[1].children[1].disabled, false);

  remote[0].git.runningCommit = 'new';
  local.pop();
  await vm.runInContext('refresh()', context);
  assert.equal(element('#update-notice').hidden, true);
});
