import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

const INTERVAL_MS = 5000;
const WINDOW_MS = 60000;
const samples = [];

export function summarize(samples) {
  if (!samples.length) throw new Error('Resource statistics are not available yet');
  const first = samples[0];
  const last = samples.at(-1);
  const totalDelta = last.totalCpu - first.totalCpu;
  const idleDelta = last.idleCpu - first.idleCpu;
  const cpu = totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta
    ? 100 * (totalDelta - idleDelta) / totalDelta : null;
  const memory = samples.reduce((sum, sample) => sum + sample.memoryUsed / sample.memoryTotal, 0) / samples.length;
  return {
    cpu,
    memory: { percent: memory * 100, used: last.memoryUsed, total: last.memoryTotal },
  };
}

async function sample() {
  const cpus = os.cpus();
  if (!cpus.length) throw new Error('No CPU statistics available');
  const totalMemory = os.totalmem();
  if (!totalMemory) throw new Error('No memory statistics available');
  let freeMemory = os.freemem();
  if (process.platform === 'linux') {
    const meminfo = await fs.readFile('/proc/meminfo', 'utf8');
    const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
    if (!available) throw new Error('MemAvailable is missing from /proc/meminfo');
    freeMemory = Number(available[1]) * 1024;
  }
  const now = Date.now();
  samples.push({
    time: now,
    totalCpu: cpus.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0),
    idleCpu: cpus.reduce((sum, cpu) => sum + cpu.times.idle, 0),
    memoryTotal: totalMemory,
    memoryUsed: Math.max(0, totalMemory - freeMemory),
  });
  while (samples.length > 1 && samples[0].time < now - WINDOW_MS) samples.shift();
}

export function startStatistics() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await sample();
    } catch (error) {
      console.error('Resource statistics sample failed:', error.message);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, INTERVAL_MS).unref();
}

export async function statistics() {
  if (!samples.length || Date.now() - samples.at(-1).time > WINDOW_MS) {
    throw new Error('Resource statistics are not available');
  }
  const usage = summarize(samples);
  const disk = await fs.statfs(path.parse(process.cwd()).root);
  if (!disk.blocks) throw new Error('Root filesystem statistics are not available');
  const total = disk.blocks * disk.bsize;
  const used = (disk.blocks - disk.bfree) * disk.bsize;
  return { ...usage, disk: { used, total, percent: 100 * used / total } };
}
