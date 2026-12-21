import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const workflowFiles = [
  '.github/workflows/status-tests.yml',
  '.github/workflows/release-smoke.yml',
];

for (const file of workflowFiles) {
  test(`${file} runs full CI for ai-auto-fix pull requests`, () => {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /!ai-auto-fix\//, `${file} must not exclude ai-auto-fix branches`);
    const jobsSection = source.split(/^jobs:\s*$/m)[1];
    assert.ok(jobsSection, `${file} must define jobs`);
    const jobs = jobsSection
      .split(/(?=^  [A-Za-z0-9_-]+:\s*$)/m)
      .filter((block) => /^  [A-Za-z0-9_-]+:\s*$/m.test(block));
    assert.ok(jobs.length > 0, `${file} must contain jobs`);

    for (const jobBody of jobs) {
      const jobName = jobBody.match(/^  ([A-Za-z0-9_-]+):/)[1];
      assert.doesNotMatch(
        jobBody,
        /if:[\s\S]*?startsWith\(github\.head_ref,\s*'ai-auto-fix\/'\)/,
        `${file} job ${jobName} must not skip ai-auto-fix PR heads`,
      );
    }
  });
}
