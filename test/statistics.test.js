import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from '../src/statistics.js';

test('summarizes CPU deltas across cores and averages RAM samples', () => {
  const samples = [
    { totalCpu: 1000, idleCpu: 600, memoryUsed: 200, memoryTotal: 1000 },
    { totalCpu: 2000, idleCpu: 1300, memoryUsed: 400, memoryTotal: 1000 },
    { totalCpu: 3000, idleCpu: 1800, memoryUsed: 600, memoryTotal: 1000 },
  ];
  const result = summarize(samples);
  assert.equal(result.cpu, 40);
  assert.ok(Math.abs(result.memory.percent - 40) < 0.000001);
  assert.equal(result.memory.used, 600);
  assert.equal(result.memory.total, 1000);
  assert.equal(summarize(samples.slice(0, 1)).cpu, null);
  assert.equal(summarize([samples[1], samples[0]]).cpu, null);
  assert.throws(() => summarize([]), /not available/);
});
