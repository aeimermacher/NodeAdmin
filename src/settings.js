import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const SETTINGS_FILE = path.resolve(process.env.DATA_DIR || 'data', 'settings.json');

async function load() {
  let contents;
  try {
    contents = await fs.readFile(SETTINGS_FILE, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let settings;
  try {
    settings = JSON.parse(contents);
  } catch {
    throw new Error('Cannot read NodeAdmin settings: invalid settings file');
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
      !Object.hasOwn(settings, 'githubToken') ||
      (settings.githubToken !== null && (typeof settings.githubToken !== 'string' ||
        !settings.githubToken || settings.githubToken.length > 4096 || /\s|[\x00-\x1f\x7f]/.test(settings.githubToken)))) {
    throw new Error('Cannot read NodeAdmin settings: invalid settings file');
  }
  return settings;
}

export async function githubToken() {
  const settings = await load();
  return settings ? settings.githubToken : process.env.GITHUB_TOKEN || null;
}

export async function githubStatus() {
  const settings = await load();
  return { source: settings ? (settings.githubToken ? 'settings' : 'none') : (process.env.GITHUB_TOKEN ? 'environment' : 'none') };
}

let lock = Promise.resolve();
export function setGithubToken(token) {
  if (token !== null && (typeof token !== 'string' || !token || token.length > 4096 ||
      /\s|[\x00-\x1f\x7f]/.test(token))) {
    throw Object.assign(new Error('Token must be a non-empty value without whitespace, at most 4096 characters'), { status: 400 });
  }
  const result = lock.then(async () => {
    const dir = path.dirname(SETTINGS_FILE);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, `.settings-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temp, JSON.stringify({ githubToken: token }), { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, SETTINGS_FILE);
    } finally {
      await fs.rm(temp, { force: true });
    }
  });
  lock = result.catch(() => {});
  return result;
}
