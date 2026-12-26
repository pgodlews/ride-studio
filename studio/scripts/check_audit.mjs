// Fail the build on any high or critical npm advisory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const studio = join(dirname(fileURLToPath(import.meta.url)), '..');
// A fixed command string through the shell finds npm.cmd on Windows and npm elsewhere.
const run = spawnSync('npm audit --json', { cwd: studio, encoding: 'utf8', shell: true });
assert.ok(run.stdout, `npm audit produced no output: ${run.error ?? run.stderr}`);
const report = JSON.parse(run.stdout);
assert.ok(!report.error, `npm audit failed: ${JSON.stringify(report.error)}`);
const blocking = [];
for (const vuln of Object.values(report.vulnerabilities ?? {})) {
  for (const via of vuln.via) {
    if (typeof via !== 'object' || !['high', 'critical'].includes(via.severity)) continue;
    const id = via.url?.split('/').pop();
    blocking.push(`${via.name} ${via.range}: ${via.severity} ${id ?? via.url} ${via.title}`);
  }
}
assert.deepEqual(blocking, [], 'High or critical npm advisory');
console.log('Dependency audit passed: no high or critical advisories.');
