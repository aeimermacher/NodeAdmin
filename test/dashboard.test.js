import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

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
