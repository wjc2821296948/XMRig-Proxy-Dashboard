import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const publishWorkflow = fs.readFileSync('.github/workflows/publish-package.yml', 'utf8');
const releaseSmokeWorkflow = fs.readFileSync('.github/workflows/release-smoke.yml', 'utf8');

function getJobs(workflow) {
  const match = workflow.match(/^jobs:\r?\n([\s\S]*)$/m);
  assert.ok(match, 'workflow jobs section must exist');
  return match[1];
}

test('package publishing waits for the full Node 22 and 24 unit-test matrix', () => {
  const jobs = getJobs(publishWorkflow);
  const testJob = jobs.match(/^  test:\r?\n([\s\S]*?)(?=^  release-smoke:)/m)?.[1];
  const releaseSmokeJob = jobs.match(/^  release-smoke:\r?\n([\s\S]*?)(?=^  publish:)/m)?.[1];
  const publishJob = jobs.match(/^  publish:\r?\n([\s\S]*)$/m)?.[1];
  const topLevelPermissions = publishWorkflow.match(/^permissions:\r?\n([\s\S]*?)(?=^jobs:)/m)?.[1];

  assert.ok(testJob, 'release test job must exist');
  assert.ok(releaseSmokeJob, 'reusable release-smoke job must exist');
  assert.ok(publishJob, 'publish job must exist');
  assert.ok(topLevelPermissions, 'top-level permissions must exist');
  assert.match(testJob, /node-version: \["22\.x", "24\.x"\]/);
  assert.match(testJob, /run: npm test/);
  assert.ok(releaseSmokeJob.includes('uses: ./.github/workflows/release-smoke.yml'));
  assert.ok(publishJob.includes('needs: [test, release-smoke]'));
  assert.match(publishJob, /packages: write/);
  assert.doesNotMatch(testJob, /packages: write/);
  assert.doesNotMatch(topLevelPermissions, /packages: write/);
  assert.match(publishWorkflow, /tags:\r?\n\s+- "v\*\.\*\.\*"/);
  assert.match(releaseSmokeWorkflow, /^  workflow_call:\s*$/m);
  assert.match(releaseSmokeWorkflow, /name: Package contract/);
  assert.match(releaseSmokeWorkflow, /name: Installed CLI smoke/);
});
