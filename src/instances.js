import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const FILE = path.resolve(process.env.DATA_DIR || 'data', 'instances.json');
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const ID_RE = /^[0-9a-f-]{36}$/;

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

export function validKey(key) {
  return typeof key === 'string' && KEY_RE.test(key);
}

function validate(input) {
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 100 ||
      /[\x00-\x1f\x7f]/.test(input.name)) {
    throw invalid('Instance name is required and must be at most 100 characters');
  }
  if (!validKey(input.apiKey)) throw invalid('API key must be a generated NodeAdmin API key');
  let url;
  try {
    url = new URL(input.url);
  } catch {
    throw invalid('Enter a valid HTTPS instance URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw invalid('Instance URL must be an HTTPS origin without a path, credentials, query, or fragment');
  }
  return { name: input.name.trim(), url: url.origin, apiKey: input.apiKey };
}

async function load() {
  let text;
  try {
    text = await fs.readFile(FILE, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  let entries;
  try {
    entries = JSON.parse(text);
    if (!Array.isArray(entries)) throw new Error();
    for (const entry of entries) {
      if (!entry || !ID_RE.test(entry.id)) throw new Error();
      validate(entry);
    }
  } catch {
    throw new Error('Cannot read NodeAdmin instances: invalid instances file');
  }
  return entries;
}

function publicEntry({ id, name, url }) {
  return { id, name, url };
}

export async function list() {
  return (await load())
    .map(publicEntry)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
      a.name.localeCompare(b.name));
}

export async function get(id) {
  const entry = (await load()).find((item) => item.id === id);
  if (!entry) throw Object.assign(new Error('Instance not found'), { status: 404 });
  return entry;
}

let lock = Promise.resolve();
function change(fn) {
  const result = lock.then(async () => {
    const entries = await load();
    const result = fn(entries);
    const dir = path.dirname(FILE);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, `.instances-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temp, JSON.stringify(entries), { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, FILE);
    } finally {
      await fs.rm(temp, { force: true });
    }
    return result;
  });
  lock = result.catch(() => {});
  return result;
}

export function add(input) {
  const values = validate(input);
  return change((entries) => {
    if (entries.some((entry) => entry.url === values.url)) throw invalid('Instance URL is already configured');
    if (values.name.toLowerCase() === 'local' ||
        entries.some((entry) => entry.name.toLowerCase() === values.name.toLowerCase())) {
      throw invalid('Instance name must be unique and cannot be Local');
    }
    const entry = { id: randomUUID(), ...values };
    entries.push(entry);
    return publicEntry(entry);
  });
}

export function remove(id) {
  return change((entries) => {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index < 0) throw Object.assign(new Error('Instance not found'), { status: 404 });
    entries.splice(index, 1);
  });
}

export function serviceRoute(method, pathname) {
  if (pathname === '/os-updates') return method === 'GET' || method === 'POST';
  if (pathname === '/os-updates/reboot') return method === 'POST';
  if (pathname === '/statistics') return method === 'GET';
  if (pathname === '/services') return method === 'GET' || method === 'POST';
  if (pathname === '/services/import' && method === 'POST') return true;
  if (pathname === '/services/refresh-commits' && method === 'POST') return true;
  if (pathname === '/units') return method === 'GET';
  const match = /^\/services\/[a-z0-9][a-z0-9-]{0,62}(?:\/(repository|deployment-target|logs|readme|start|stop|restart|enable|disable|update))?$/.exec(pathname);
  if (!match) return false;
  if (!match[1]) return method === 'DELETE' || method === 'PATCH';
  if (['repository', 'deployment-target', 'logs', 'readme'].includes(match[1])) return method === 'GET';
  return method === 'POST';
}

export async function request(entry, method, route, query, body) {
  const url = new URL(`/api${route}`, entry.url);
  url.search = query;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${entry.apiKey}`,
        'X-Requested-With': 'NodeAdmin',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout((method === 'GET' && ['/services', '/statistics', '/os-updates'].includes(route)) ||
        (method === 'POST' && route === '/services/refresh-commits') ? 10000 : route === '/os-updates' ? 24 * 60 * 60 * 1000 : route.endsWith('/update') ? 30 * 60 * 1000 : 150000),
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body || []) {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) throw new Error('Response exceeds 10 MB');
      chunks.push(chunk);
    }
    return { status: response.status, type: response.headers.get('content-type'), body: Buffer.concat(chunks) };
  } catch (error) {
    throw Object.assign(new Error(`Cannot reach instance "${entry.name}": ${error.message}`), { status: 502 });
  }
}
