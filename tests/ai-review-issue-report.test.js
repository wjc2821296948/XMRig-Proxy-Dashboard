import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  buildCommitUrl,
  buildReviewData,
  extractFinalReport,
  extractInventorySummary,
  extractNoopMessage,
  findReporterIssue,
  findReporterIssueByRun,
  getAvailableReportArtifacts,
  getAutoFixAssignee,
  getReportIssueState,
  parseFindingCounts,
  sanitizeIssueReport,
  shouldDispatchAutoFix,
  upsertRerunSummary,
} = require('../.github/scripts/ai-review-issue-report.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-report-'));
}

test('extracts the final Markdown report but never reasoning text', () => {
  const session = [
    JSON.stringify({ type: 'assistant.reasoning', data: { content: 'private reasoning must not be copied' } }),
    JSON.stringify({
      type: 'assistant.message',
      data: { type: 'text', content: '# AI Maintenance Report\n\n## 1. Summary\n\nshort progress message' },
    }),
    JSON.stringify({
      type: 'assistant.message',
      data: { type: 'text', content: '# AI Maintenance Report\n\n## 4. Findings\n\n### Medium\n\n- **M-1 · Risk** details\n' + 'Evidence '.repeat(40) },
    }),
  ].join('\n');

  const report = extractFinalReport(session);
  assert.match(report, /M-1/);
  assert.doesNotMatch(report, /private reasoning/);
});

test('extracts a compact final report when both required Markdown headings are present', () => {
  const content = '# AI Review Report\n\n## Findings\n\nNo actionable findings.';
  assert.ok(content.length < 80, 'fixture must remain below the former minimum length');

  const session = JSON.stringify({
    type: 'assistant.message',
    data: { type: 'text', content },
  });

  assert.equal(extractFinalReport(session), content);
});

test('counts unique actionable findings only inside the Findings section', () => {
  const report = [
    '## 4. Findings',
    '### Medium',
    '- **M-1 · Security** details',
    '- **M-2 · Reliability** details',
    '### Low',
    '- **L-1 · Maintenance** details',
    '### Informational',
    '- PR-Agent is SHA pinned.',
    '## 5. Next steps',
    '- Fix M-1 and L-1 first.',
  ].join('\n');

  assert.deepEqual(parseFindingCounts(report), {
    critical: 0,
    high: 0,
    medium: 2,
    low: 1,
    unclassified: 0,
    parseReliable: true,
    total: 3,
  });
});

test('counts finding IDs when Markdown emphasis and title separators vary', () => {
  const report = [
    '## Findings',
    '### Medium',
    '- M-3 — Security issue',
    '- **M-4: Reliability issue**',
    '- `M-5` · Compatibility issue',
  ].join('\n');
  const counts = parseFindingCounts(report);
  assert.equal(counts.medium, 3);
  assert.equal(counts.total, 3);
});

test('counts findings with changed IDs or bullet formats conservatively', () => {
  const report = [
    '## Findings',
    '### High',
    '- Finding A — unsafe HTML rendering',
    '+ HIGH: missing validation',
  ].join('\n');
  const counts = parseFindingCounts(report);
  assert.equal(counts.high, 2);
  assert.equal(counts.unclassified, 0);
  assert.equal(counts.total, 2);
  assert.equal(counts.parseReliable, true);
});

test('counts numbered and alternate list styles using the severity heading', () => {
  const report = [
    '## Findings',
    '### Critical',
    '1. Finding alpha: authorization bypass',
    '### High',
    '• Finding beta — unsafe output handling',
    '### Medium',
    '- Finding gamma — explicit list item.',
  ].join('\n');
  const counts = parseFindingCounts(report);
  assert.equal(counts.critical, 1);
  assert.equal(counts.high, 1);
  assert.equal(counts.medium, 1);
  assert.equal(counts.total, 3);
  assert.equal(counts.parseReliable, true);
});

test('ignores ordinary prose under severity headings instead of inventing findings', () => {
  const report = [
    '## Findings',
    '### High',
    'The review execution was incomplete and gateway reachability was not tested.',
    '### Medium',
    'This paragraph describes review scope, not an actionable finding.',
  ].join('\n');
  const counts = parseFindingCounts(report);
  assert.equal(counts.total, 0);
  assert.equal(counts.unclassified, 0);
  assert.equal(counts.parseReliable, false);
});

test('counts findings in severity Markdown tables with compact IDs', () => {
  const report = [
    '## 4. Findings',
    '### Medium (confirmed)',
    '| # | Finding | Evidence |',
    '|---|---|---|',
    '| M1 | **Duplicate status helper** | Both files read |',
    '| M2 | **Documentation drift** | Architecture list stale |',
    '| M3 | **Tag publish bypasses checks** | Trigger semantics |',
    '### Low (confirmed)',
    '| # | Finding | Evidence |',
    '|---|---|---|',
    '| L1 | **Toast vocabulary mismatch** | `warn` vs `warning` |',
    '| L2 | **Mutable action tags** | Three workflows |',
    '| L3 | **Offline chart assets** | Fallback behavior |',
    '',
    '**Positive controls verified:** the reviewed API remains read-only.',
    '## 5. Next steps',
    '- Fix M1 and L1 first.',
  ].join('\n');
  const counts = parseFindingCounts(report);
  assert.equal(counts.medium, 3);
  assert.equal(counts.low, 3);
  assert.equal(counts.total, 6);
  assert.equal(counts.unclassified, 0);
  assert.equal(counts.parseReliable, true);
});

test('extracts bounded file inventory counts from the report table', () => {
  const report = [
    '## 2. Bounded file inventory',
    '| Group | Files | Result |',
    '|---|---|---|',
    '| Docs | `README.md`, `package.json` | ✅ read |',
    '| Application | `src/main.js`, `src/api.js` | ✅ read |',
    '| Referenced (allowed) | `src/main.js` | ✅ read |',
    '| Missing | `src/missing.js` | unavailable |',
    '## 3. Tests',
  ].join('\n');
  assert.equal(extractInventorySummary(report), '4 read; 0 partial; 1 unavailable');
});

test('extracts bounded file inventory when report tables use a Status column', () => {
  const report = [
    '## 2. Bounded file inventory (20/20 explicit paths available)',
    '| Group | Files | Status |',
    '|---|---|---|',
    '| Docs | `README.md`, `package.json` | Read in full |',
    '| Application | `src/main.js`, `src/api.js` | Read in full |',
    '| Tests | `tests/api.test.js` | Read in full |',
    '| Missing | `src/missing.js` | Unavailable |',
    '## 3. Architecture',
  ].join('\n');

  assert.equal(extractInventorySummary(report), '5 read; 0 partial; 1 unavailable');
});

test('keeps partially read and truncated files separate from fully read files', () => {
  const report = [
    '## 2. Bounded file inventory',
    '| Group | Files | Result |',
    '|---|---|---|',
    '| Application | `src/main.js` | Partial read (lines 1-1159 of 2113; truncated) |',
    '| Application | `src/api.js`, `src/ui.js` | Read in full |',
    '| Missing | `src/missing.js` | unavailable |',
    '## 3. Tests',
  ].join('\n');
  assert.equal(extractInventorySummary(report), '2 read; 1 partial; 1 unavailable');
});

test('counts partial inventory rows without a listed path', () => {
  const report = [
    '## Bounded file inventory',
    '| Group | Files | Status |',
    '|---|---|---|',
    '| Application | `src/main.js` | Truncated |',
    '| Application | no path available | Partial read |',
    '## Tests',
  ].join('\n');
  assert.equal(extractInventorySummary(report), '0 read; 2 partial; 0 unavailable');
});

test('builds commit links only from a validated Actions run URL', () => {
  const run = {
    id: 123456,
    head_sha: 'abcdef1234567890',
    html_url: 'https://github.com/example/project/actions/runs/123456?check_suite_focus=true',
    repository: { full_name: 'example/project' },
  };
  assert.equal(buildCommitUrl(run), 'https://github.com/example/project/commit/abcdef1234567890');
  assert.equal(buildCommitUrl({ ...run, html_url: 'https://github.com/attacker/path/actions/runs/999' }), '');
  assert.equal(buildCommitUrl({ ...run, html_url: 'https://github.com/example/project/actions/runs/999' }), '');
  assert.equal(buildCommitUrl({ ...run, html_url: 'http://github.com/example/project/actions/runs/123456' }), '');
  assert.equal(buildCommitUrl({ ...run, head_sha: 'not-a-sha' }), '');
});

test('matches only complete run-bound reporter Issues, not generic bot-authored Issues', () => {
  const marker = '<!-- ai-review-run:123456 -->';
  const attemptMarker = '<!-- ai-review-attempt:123456:2 -->';
  const body = [marker, attemptMarker, '## Full AI review report', 'Findings'].join('\n');
  const labels = [{ name: 'ai-review' }];
  const humanIssue = { number: 10, body, labels, title: 'AI Review Report', user: { login: 'contributor' } };
  const pullRequest = { number: 11, body, labels, title: 'AI Review Report', user: { login: 'github-actions[bot]' }, pull_request: {} };
  const botIssue = { number: 12, body, labels, title: 'AI Review Report — Run #123456', user: { login: 'github-actions[bot]' } };
  const spoofedBotIssue = { ...botIssue, body: [marker, '## Full AI review report', 'Findings'].join('\n') };
  const unlabelledBotIssue = { ...botIssue, labels: [] };
  const stringLabelBotIssue = { ...botIssue, labels: ['ai-review'] };

  const staleAttemptIssue = { ...botIssue, body: body.replace(attemptMarker, '<!-- ai-review-attempt:123456:1 -->') };
  assert.equal(findReporterIssue([humanIssue, pullRequest, spoofedBotIssue, unlabelledBotIssue, staleAttemptIssue, botIssue], marker, attemptMarker), botIssue);
  assert.equal(findReporterIssue([staleAttemptIssue], marker, attemptMarker), null);
  assert.equal(findReporterIssue([botIssue], marker, '<!-- ai-review-attempt:123456:1 -->'), null);
  const quotedRunMarker = { ...botIssue, body: ['> ' + marker, attemptMarker, '## Full AI review report'].join('\n') };
  const fence = String.fromCharCode(96).repeat(3);
  const fencedAttemptMarker = { ...botIssue, body: [marker, fence + 'html', attemptMarker, fence, '## Full AI review report'].join('\n') };
  const indentedRunMarker = { ...botIssue, body: ['    ' + marker, attemptMarker, '## Full AI review report'].join('\n') };
  const fence = String.fromCharCode(96).repeat(3);
  const inlineCodeBeforeMarkers = { ...botIssue, body: [fence + 'inline' + fence, marker, attemptMarker, '## Full AI review report'].join('\n') };
  assert.equal(findReporterIssue([quotedRunMarker], marker, attemptMarker), null);
  assert.equal(findReporterIssue([fencedAttemptMarker], marker, attemptMarker), null);
  assert.equal(findReporterIssue([indentedRunMarker], marker, attemptMarker), null);
  assert.equal(findReporterIssue([inlineCodeBeforeMarkers], marker, attemptMarker), inlineCodeBeforeMarkers);
  assert.equal(findReporterIssue([botIssue], marker, '<!-- ai-review-attempt:123456:0 -->'), null);
  assert.equal(findReporterIssue([stringLabelBotIssue], marker, attemptMarker), stringLabelBotIssue);
  assert.equal(findReporterIssue([humanIssue, pullRequest, spoofedBotIssue], marker, attemptMarker), null);
  assert.equal(findReporterIssue(null, marker, attemptMarker), null);
});

test('limits reporter Issue pagination to ai-review reports and selects the newest matching report', async () => {
  const calls = [];
  const marker = '<!-- ai-review-run:987654 -->';
  const attemptMarker = '<!-- ai-review-attempt:987654:1 -->';
  const makeIssue = (number, created_at) => ({
    number,
    created_at,
    title: 'AI Review Report — Run #987654',
    body: [marker, attemptMarker, '## Full AI review report'].join('\n'),
    labels: [{ name: 'ai-review' }],
    user: { login: 'github-actions[bot]' },
  });
  const older = makeIssue(42, '2026-12-01T00:00:00Z');
  const newer = makeIssue(43, '2026-12-02T00:00:00Z');
  const github = {
    rest: { issues: { listForRepo: 'issues.listForRepo' } },
    paginate: async (endpoint, args) => {
      calls.push({ endpoint, args });
      return [
        { number: 1, body: marker, user: { login: 'contributor' } },
        { number: 2, body: marker, user: { login: 'github-actions[bot]' }, pull_request: {} },
        older,
        newer,
      ];
    },
  };
  assert.equal(await findReporterIssueByRun({ github, owner: 'example', repo: 'project', marker, attemptMarker }), newer);
  assert.deepEqual(calls, [{
    endpoint: 'issues.listForRepo',
    args: { owner: 'example', repo: 'project', state: 'all', labels: 'ai-review', per_page: 100 },
  }]);
});

test('updates one stable rerun summary comment instead of creating duplicates', async () => {
  const calls = [];
  const github = {
    paginate: async () => [{ id: 77, body: 'old summary <!-- ai-review-rerun-summary:123456 -->' }],
    rest: { issues: {
      listComments: async () => ({ data: [] }),
      updateComment: async (args) => calls.push({ type: 'update', ...args }),
      createComment: async (args) => calls.push({ type: 'create', ...args }),
    } },
  };
  const report = {
    attempt: 3,
    needsAttention: true,
    runId: '123456',
    runUrl: 'https://github.com/example/project/actions/runs/123456',
    rerunMarker: '<!-- ai-review-rerun-summary:123456 -->',
  };
  const result = await upsertRerunSummary({ github, owner: 'example', repo: 'project', issueNumber: 9, report });
  assert.equal(result, 'updated');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'update');
  assert.equal(calls[0].comment_id, 77);
  assert.match(calls[0].body, /attempt 3/);

  const createCalls = [];
  const emptyGithub = {
    paginate: async () => [],
    rest: { issues: {
      listComments: async () => ({ data: [] }),
      updateComment: async (args) => createCalls.push({ type: 'update', ...args }),
      createComment: async (args) => createCalls.push({ type: 'create', ...args }),
    } },
  };
  const created = await upsertRerunSummary({ github: emptyGithub, owner: 'example', repo: 'project', issueNumber: 9, report });
  assert.equal(created, 'created');
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].type, 'create');
});

test('counts an unbulleted finding only when it begins with an explicit finding ID', () => {
  const report = [
    '## Findings',
    '### Medium',
    'M-9 — A concrete issue with direct evidence.',
  ].join('\n');
  const counts = parseFindingCounts(report);
  assert.equal(counts.medium, 1);
  assert.equal(counts.total, 1);
  assert.equal(counts.parseReliable, true);
});

test('classifies a labelled finding before severity headings by its ID prefix', () => {
  const report = [
    '## Findings',
    '**L-3 · Finding before severity sections** has direct evidence.',
    '### Medium',
    'M-1 · Finding under a later heading remains classified by its ID.',
  ].join('\n');

  const counts = parseFindingCounts(report);
  assert.equal(counts.low, 1);
  assert.equal(counts.medium, 1);
  assert.equal(counts.unclassified, 0);
  assert.equal(counts.total, 2);
  assert.equal(counts.parseReliable, true);
});

test('does not count labeled explanatory caveats as low-severity findings', () => {
  const report = [
    '## Findings',
    '### Low',
    '- **L-1 · Metadata fallback** Use the run creation time when start time is missing.',
    '',
    '**Line-number caveat:** the source excerpt ended before the file ended.',
  ].join('\n');
  const counts = parseFindingCounts(report);
  assert.equal(counts.low, 1);
  assert.equal(counts.total, 1);
  assert.equal(counts.parseReliable, true);
});

test('marks an unrecognized or missing Findings section as unreliable', () => {
  assert.equal(parseFindingCounts('# AI Report\n\n## Summary\nAll good.').parseReliable, false);
  assert.equal(parseFindingCounts('## Findings\n\nNo conclusion was provided.').parseReliable, false);
});

test('uses the noop summary when a report has no numbered finding entries', () => {
  const counts = parseFindingCounts(
    '## 4. Findings\n\nNo actionable findings.',
    'Key findings: 1 high, 2 medium, 0 low.',
  );
  assert.equal(counts.high, 1);
  assert.equal(counts.medium, 2);
  assert.equal(counts.total, 3);
});

test('builds an open Issue for findings and a closed historical Issue for a clean report', () => {
  const root = makeTempDir();
  const agentDir = path.join(root, 'agent');
  const usageDir = path.join(root, 'usage');
  fs.mkdirSync(agentDir);
  fs.mkdirSync(path.join(usageDir, 'graders'), { recursive: true });
  const report = [
    '# AI Maintenance Bootstrap Report',
    '',
    '## 1. Summary',
    'Model `glm-5.3-flash`.',
    '',
    'All **19 explicit paths read successfully; 0 unavailable**.',
    '',
    '## 4. Findings',
    '### Medium',
    '- **M-1 · Security** raw response values reach innerHTML in `src/api.js:42`.',
    '',
    '## 5. Next steps',
    '- Fix M-1.',
  ].join('\n');
  const session = [
    JSON.stringify({ type: 'assistant.message', data: { type: 'text', content: report } }),
    JSON.stringify({ type: 'assistant.reasoning', data: { content: 'do not publish' } }),
  ].join('\n');
  fs.writeFileSync(path.join(agentDir, 'agent-session.jsonl'), session);
  fs.writeFileSync(path.join(agentDir, 'agent_output.json'), JSON.stringify({ items: [{ type: 'noop', message: 'Review complete.' }] }));
  fs.writeFileSync(path.join(usageDir, 'agent_usage.json'), JSON.stringify({ primary_model: 'glm-5.3-flash', ai_credits: 12.5 }));
  fs.writeFileSync(path.join(usageDir, 'graders', 'grader_results.json'), JSON.stringify({ run: { passed: 10, graderCount: 10, failed: 0, errors: 0 } }));

  const run = {
    id: 123456,
    run_attempt: 1,
    event: 'workflow_dispatch',
    conclusion: 'success',
    run_started_at: '2026-11-21T10:00:00Z',
    head_branch: 'main',
    head_sha: 'abcdef1234567890',
    html_url: 'https://github.com/example/project/actions/runs/123456',
  };
  const data = buildReviewData({ agentDir, usageDir, run });
  assert.match(data.title, /2026-11-21.*123456/);
  assert.equal(data.needsAttention, true);
  assert.match(data.body, /M-1 · Security/);
  assert.match(data.body, /src\/api\.js:42/);
  assert.match(data.body, /glm-5.3-flash/);
  assert.match(data.body, /10\/10 passed/);
  assert.match(data.body, /19 read; 0 unavailable/);
  assert.match(data.body, /https:\/\/github\.com\/example\/project\/actions\/runs\/123456/);
  assert.match(data.body, /ai-review-run:123456/);
  assert.match(data.body, /https:\/\/github\.com\/example\/project\/commit\/abcdef1234567890/);

  fs.writeFileSync(path.join(agentDir, 'agent-session.jsonl'), JSON.stringify({
    type: 'assistant.message',
    data: { type: 'text', content: '# AI Maintenance Bootstrap Report\n\n## 4. Findings\n\n### Informational\n\n- No actionable findings.\n\n## 5. Next steps\n\nNone.' },
  }));
  fs.writeFileSync(path.join(agentDir, 'agent_output.json'), JSON.stringify({ items: [{ type: 'noop', message: 'Key findings: 0 high, 0 medium, 0 low.' }] }));
  const clean = buildReviewData({ agentDir, usageDir, run });
  assert.equal(clean.needsAttention, false);
  assert.equal(clean.counts.total, 0);

  fs.writeFileSync(path.join(agentDir, 'agent-session.jsonl'), JSON.stringify({
    type: 'assistant.message',
    data: { type: 'text', content: '# AI Maintenance Bootstrap Report\n\n## 4. Findings\n\nThe finding format changed and cannot be parsed.' },
  }));
  const unparseable = buildReviewData({ agentDir, usageDir, run });
  assert.equal(unparseable.findingCountsReliable, false);
  assert.equal(unparseable.needsAttention, true);
  assert.match(unparseable.body, /could not be parsed safely/i);
  fs.rmSync(root, { recursive: true, force: true });
});

test('neutralizes GitHub mentions and HTML in the published report body', () => {
  const root = makeTempDir();
  const agentDir = path.join(root, 'agent');
  fs.mkdirSync(agentDir);
  const report = [
    '# AI Review Report',
    '',
    '## Findings',
    '',
    '### Low',
    '- **L-1 · Reporter output** Contact @wjc2821296948 or @low-rate/security.',
    '- Hostile payload: <img src=x onerror=alert(1)>.',
  ].join('\n');
  fs.writeFileSync(path.join(agentDir, 'agent-session.jsonl'), JSON.stringify({
    type: 'assistant.message',
    data: { type: 'text', content: report },
  }));

  const data = buildReviewData({
    agentDir,
    run: {
      id: 246810,
      run_attempt: 1,
      conclusion: 'success',
      created_at: '2026-12-18T10:00:00Z',
      head_branch: 'main',
      html_url: 'https://github.com/example/project/actions/runs/246810',
    },
  });

  assert.equal(data.counts.total, 2);
  assert.ok(data.body.includes('@\u200Bwjc2821296948'));
  assert.ok(data.body.includes('@\u200Blow-rate/security'));
  assert.ok(!data.body.includes('@wjc2821296948'));
  assert.ok(!data.body.includes('@low-rate/security'));
  assert.ok(data.body.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!data.body.includes('<img src=x onerror=alert(1)>'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('sanitizer leaves ordinary Markdown intact while escaping HTML delimiters', () => {
  assert.equal(
    sanitizeIssueReport('## Findings\n\n**Safe** @user <b>text</b>'),
    '## Findings\n\n**Safe** @\u200Buser &lt;b&gt;text&lt;/b&gt;',
  );
});

test('keeps failed or incomplete workflow runs open even without a report artifact', () => {
  const root = makeTempDir();
  const data = buildReviewData({
    agentDir: path.join(root, 'missing-agent'),
    fallbackDir: path.join(root, 'missing-fallback'),
    usageDir: path.join(root, 'missing-usage'),
    run: {
      id: 987654,
      run_attempt: 1,
      conclusion: 'failure',
      created_at: '2026-11-21T10:00:00Z',
      head_branch: 'main',
      html_url: 'https://github.com/example/project/actions/runs/987654',
    },
  });
  assert.equal(data.reportComplete, false);
  assert.equal(data.needsAttention, true);
  assert.match(data.body, /no complete Markdown review report was found/i);
  fs.rmSync(root, { recursive: true, force: true });
});

test('extracts noop messages from both agent output and fallback safe-output records', () => {
  const message = extractNoopMessage(
    { items: [{ type: 'noop', message: 'first' }] },
    JSON.stringify({ type: 'noop', message: 'fallback latest' }),
  );
  assert.equal(message, 'fallback latest');
});

test('chooses state on creation but preserves human state on every rerun', () => {
  assert.equal(getReportIssueState({ needsAttention: true }), 'open');
  assert.equal(getReportIssueState({ needsAttention: false }), 'closed');

  // A clean rerun must not close a report whose findings still need human handling.
  assert.equal(getReportIssueState({ needsAttention: false }, { state: 'open' }), 'open');
  // A rerun must not reopen an Issue that a human already closed.
  assert.equal(getReportIssueState({ needsAttention: true }, { state: 'closed' }), 'closed');
});

test('assigns Auto Fix PRs only to the human who manually started the originating run', () => {
  assert.equal(getAutoFixAssignee({
    event: 'workflow_dispatch',
    run_attempt: 1,
    actor: { login: 'wjc2821296948', type: 'User' },
  }), 'wjc2821296948');

  // On a rerun, prefer the person who clicked Re-run over the original actor.
  assert.equal(getAutoFixAssignee({
    event: 'workflow_dispatch',
    run_attempt: 2,
    actor: { login: 'original-user', type: 'User' },
    triggering_actor: { login: 'rerun-user', type: 'User' },
  }), 'rerun-user');

  // A scheduled workflow is unattended even if GitHub reports a human actor.
  assert.equal(getAutoFixAssignee({
    event: 'schedule',
    actor: { login: 'workflow-editor', type: 'User' },
  }), '');
  assert.equal(getAutoFixAssignee({
    event: 'workflow_dispatch',
    actor: { login: 'github-actions[bot]', type: 'Bot' },
  }), '');
  assert.equal(getAutoFixAssignee({
    event: 'workflow_dispatch',
    actor: { login: 'bad/login', type: 'User' },
  }), '');
  assert.equal(getAutoFixAssignee({ event: 'workflow_dispatch' }), '');
});

test('dispatches automatic fixes only for successful, reliable, open run-bound reports', () => {
  const report = {
    executionSucceeded: true,
    runId: '123456',
    marker: '<!-- ai-review-run:123456 -->',
    attemptMarker: '<!-- ai-review-attempt:123456:2 -->',
    counts: { parseReliable: true, total: 2, unclassified: 0 },
  };
  const issue = {
    number: 170,
    title: 'AI Review Report — 2026-11-21 — Run #123456',
    body: [report.marker, '<!-- ai-review-attempt:123456:2 -->', '## Full AI review report', 'Findings'].join('\n'),
    state: 'open',
    user: { login: 'github-actions[bot]' },
    labels: [{ name: 'ai-review' }],
  };
  assert.equal(shouldDispatchAutoFix(report, issue), true);
  assert.equal(shouldDispatchAutoFix(report, {
    ...issue,
    body: issue.body.replace(report.attemptMarker, '<!-- ai-review-attempt:123456:1 -->'),
  }), false);
  assert.equal(shouldDispatchAutoFix({ ...report, executionSucceeded: false }, issue), false);
  assert.equal(shouldDispatchAutoFix({ ...report, counts: { parseReliable: false, total: 2 } }, issue), false);
  assert.equal(shouldDispatchAutoFix({ ...report, counts: { parseReliable: true, total: 0, unclassified: 0 } }, issue), false);
  assert.equal(shouldDispatchAutoFix({ ...report, counts: { parseReliable: true, total: 2, unclassified: 1 } }, issue), false);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, state: 'closed' }), false);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, labels: [] }), false);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, user: { login: 'some-contributor' } }), false);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, body: 'forged report' }), false);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, body: ['> ' + report.marker, report.attemptMarker, '## Full AI review report'].join('\n') }), false);
  const fence = String.fromCharCode(96).repeat(3);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, body: [report.marker, fence + 'html', report.attemptMarker, fence, '## Full AI review report'].join('\n') }), false);
  assert.equal(shouldDispatchAutoFix({ ...report, marker: '<!-- ai-review-run:999999 -->' }, issue), false);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, body: [report.marker, '## Full AI review report'].join('\n') }), false);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, body: ['<!-- ai-review-run:999999 -->', '<!-- ai-review-attempt:999999:1 -->', '## Full AI review report'].join('\n') }), false);
  assert.equal(shouldDispatchAutoFix(report, { ...issue, title: 'Unrelated issue' }), false);
});

test('Bootstrap explicitly reviews its own AI maintenance control plane', () => {
  const bootstrapSource = fs.readFileSync(
    new URL('../.github/workflows/ai-maintenance-bootstrap.md', import.meta.url),
    'utf8',
  );

  for (const file of [
    '.github/workflows/ai-review-issue-reporter.yml',
    '.github/workflows/ai-review-auto-fix.md',
    '.github/scripts/ai-review-issue-report.cjs',
    'tests/ai-review-issue-report.test.js',
    'tests/ai-review-auto-fix.test.js',
  ]) {
    assert.ok(bootstrapSource.includes(file), `Bootstrap scope must include ${file}`);
  }
  assert.match(bootstrapSource, /Audit the AI-maintenance control plane itself/);
  assert.match(bootstrapSource, /Treat generated `\.lock\.yml` files as compiler outputs/);
  assert.match(bootstrapSource, /Do not query workflow runs, job logs, or other Actions API data/);
  assert.match(bootstrapSource, /level-two heading exactly `## Findings`/);
  assert.match(bootstrapSource, /level-three headings named `### Critical`, `### High`, `### Medium`, `### Low`, or `### Informational`/);
});

test('keeps workflow dispatch permission isolated and trusts the reporter identity, not labels', () => {
  const reporterWorkflow = fs.readFileSync(
    new URL('../.github/workflows/ai-review-issue-reporter.yml', import.meta.url),
    'utf8',
  );
  const autoFixWorkflow = fs.readFileSync(
    new URL('../.github/workflows/ai-review-auto-fix.md', import.meta.url),
    'utf8',
  );
  const reporterScript = fs.readFileSync(
    new URL('../.github/scripts/ai-review-issue-report.cjs', import.meta.url),
    'utf8',
  );
  const bootstrapSource = fs.readFileSync(
    new URL('../.github/workflows/ai-maintenance-bootstrap.md', import.meta.url),
    'utf8',
  );
  const bootstrapLock = fs.readFileSync(
    new URL('../.github/workflows/ai-maintenance-bootstrap.lock.yml', import.meta.url),
    'utf8',
  );
  const publishJob = reporterWorkflow.match(/  publish:\n([\s\S]*?)(?=\n  dispatch-auto-fix:)/)?.[1] || '';
  const dispatchJob = reporterWorkflow.match(/  dispatch-auto-fix:\n([\s\S]*)$/)?.[1] || '';

  assert.match(reporterWorkflow, /group: ai-review-report-\$\{\{ github\.event\.workflow_run\.id \}\}/);
  assert.match(reporterWorkflow, /cancel-in-progress: false/);
  assert.match(reporterScript, /ai-review-run:\$\{runId\}/);
  assert.match(reporterWorkflow, /findReporterIssueByRun\(\{ github, owner, repo, marker: report\.marker, attemptMarker: report\.attemptMarker \}\)/);
  assert.match(reporterScript, /github\.paginate\(github\.rest\.issues\.listForRepo/);
  assert.doesNotMatch(reporterWorkflow, /search\.issuesAndPullRequests/);
  assert.match(publishJob, /actions: read/);
  assert.match(publishJob, /contents: read/);
  assert.match(publishJob, /issues: write/);
  assert.doesNotMatch(publishJob, /actions: write|contents: write|pull-requests: write/);
  assert.match(dispatchJob, /permissions:\n      actions: write/);
  assert.match(publishJob, /auto_fix_assignee: \$\{\{ steps\.publish-report\.outputs\.auto_fix_assignee \}\}/);
  assert.match(dispatchJob, /ASSIGNEE: \$\{\{ needs\.publish\.outputs\.auto_fix_assignee \}\}/);
  assert.match(dispatchJob, /if \(assignee\) inputs\.assignee = assignee/);
  assert.doesNotMatch(dispatchJob, /github\.actor/);
  assert.doesNotMatch(dispatchJob, /actions\/checkout|download-artifact|\n\s+run:/);

  assert.match(autoFixWorkflow, /min-integrity: approved/);
  assert.match(autoFixWorkflow, /trusted-users:\n\s+- "github-actions\[bot\]"/);
  assert.doesNotMatch(autoFixWorkflow, /approval-labels:/);
  assert.match(autoFixWorkflow, /assignees: \$\{\{ inputs\.assignee \}\}/);
  assert.match(autoFixWorkflow, /scheduled, bot, or otherwise unattended runs/);

  assert.match(bootstrapSource, /permissions:\n  contents: read/);
  assert.doesNotMatch(bootstrapSource, /issues: write|pull-requests: write|contents: write/);
  const agentJob = bootstrapLock.match(/^  agent:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:\n)/m)?.[1] || '';
  assert.match(agentJob, /permissions:\n      contents: read/);
  assert.doesNotMatch(agentJob, /issues: write|pull-requests: write|contents: write/);
  assert.match(bootstrapLock, /\"tools\":\[\"get_file_contents\"\]/);
  assert.doesNotMatch(bootstrapLock, /\"(?:create_issue|update_issue|add_issue_comment)\"/);
});

test('detects present, non-expired report artifacts by their exact names', () => {
  assert.deepEqual(getAvailableReportArtifacts([
    { name: 'agent', expired: false },
    { name: 'agent-output-fallback', expired: false },
    { name: 'usage', expired: true },
    { name: 'info', expired: false },
  ]), {
    agent: true,
    fallback: true,
    usage: false,
  });

  assert.deepEqual(getAvailableReportArtifacts([]), {
    agent: false,
    fallback: false,
    usage: false,
  });
  assert.deepEqual(getAvailableReportArtifacts(null), {
    agent: false,
    fallback: false,
    usage: false,
  });
});

test('Reporter skips only artifacts confirmed absent and fails on download errors', () => {
  const reporterWorkflow = fs.readFileSync(
    new URL('../.github/workflows/ai-review-issue-reporter.yml', import.meta.url),
    'utf8',
  );
  const publishJob = reporterWorkflow.match(/  publish:\n([\s\S]*?)(?=\n  dispatch-auto-fix:)/)?.[1] || '';
  const availabilityStep = publishJob.match(/      - name: Inspect report artifact availability[\s\S]*?(?=\n      - name: Download agent report artifact)/)?.[0] || '';
  const downloadSteps = publishJob.match(/      - name: Download agent report artifact[\s\S]*?(?=\n      - name: Create or update the review report Issue)/)?.[0] || '';

  assert.match(availabilityStep, /github\.paginate\(/);
  assert.match(availabilityStep, /github\.rest\.actions\.listWorkflowRunArtifacts/);
  assert.match(availabilityStep, /getAvailableReportArtifacts/);
  assert.match(downloadSteps, /if: steps\.artifacts\.outputs\.agent == 'true'/);
  assert.match(downloadSteps, /if: steps\.artifacts\.outputs\.fallback == 'true'/);
  assert.match(downloadSteps, /if: steps\.artifacts\.outputs\.usage == 'true'/);
  assert.doesNotMatch(downloadSteps, /continue-on-error:/);
});
