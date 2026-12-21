import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('.github/workflows/ai-review-auto-fix.md', 'utf8');
const lock = fs.readFileSync('.github/workflows/ai-review-auto-fix.lock.yml', 'utf8');
const bootstrapSource = fs.readFileSync('.github/workflows/ai-maintenance-bootstrap.md', 'utf8');

function parseFrontmatterSequence(text, key) {
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(frontmatter, 'workflow frontmatter must exist');
  const lines = frontmatter[1].split(/\r?\n/);
  const keyIndex = lines.findIndex((line) => line.trim() === `${key}:`);
  assert.notEqual(keyIndex, -1, `missing ${key} sequence`);
  const baseIndent = lines[keyIndex].match(/^\s*/)[0].length;
  const values = [];

  for (let index = keyIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= baseIndent) break;
    const item = line.trim().match(/^-\s+(.+)$/);
    if (!item) continue;
    let value = item[1].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = JSON.parse(value);
    else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    values.push(value);
  }
  return values;
}

function parseCompiledBashAllowlist(text) {
  const policyLine = text.match(/^\s*GH_AW_PI_TOOL_POLICY:\s*'(.+)'\s*$/m);
  assert.ok(policyLine, 'compiled lock must contain the Pi tool policy');
  const policy = JSON.parse(policyLine[1].replace(/''/g, "'"));
  assert.ok(Array.isArray(policy.bash), 'compiled Pi bash policy must be an array');
  return policy.bash;
}

test('AI Auto Fix injects trusted workflow metadata for unique dated branches', () => {
  assert.ok(source.includes('AI_AUTO_FIX_RUN_ID: ${{ github.run_id }}'));
  assert.ok(source.includes('AI_AUTO_FIX_RUN_ATTEMPT: ${{ github.run_attempt }}'));
  assert.ok(source.includes('`ai-auto-fix/<UTC-date>/<run-id>-<run-attempt>-<slug>`'));
  assert.match(source, /An orphan branch from a different run or attempt must not block this run/);
  assert.match(source, /run ID separates different workflow runs, the attempt separates retries/);
});

test('AI Auto Fix uses repository-scoped GitHub code search instead of broad Bash search', () => {
  assert.match(source, /GitHub `search_code` tool for repository code searches/);
  assert.match(source, /Use the `read` tool to inspect the exact matching file/);
  assert.match(source, /agent-level restriction: some commands may still be exposed by the runtime baseline policy/);
});

test('AI Auto Fix Bash allowlist is explicit and matches the compiled lock policy', () => {
  const sourceCommands = parseFrontmatterSequence(source, 'bash');
  const compiledCommands = parseCompiledBashAllowlist(lock);
  const requiredCommands = [
    'npm test',
    'node --check',
    'node --version',
    'git status --short',
    'git log --oneline -5',
    'git log --oneline -3',
    'git branch --show-current',
    'git remote -v',
    'date -u +%F',
  ];
  const unrestrictedSearchCommands = ['grep:*', 'find:*', 'ls:*', 'head:*'];
  const unrestrictedSourceCommands = ['grep', 'find', 'ls', 'head'];

  for (const command of requiredCommands) {
    assert.ok(sourceCommands.includes(command), `source is missing Bash command: ${command}`);
    assert.ok(compiledCommands.includes(command), `compiled lock is missing Bash command: ${command}`);
  }
  for (const command of unrestrictedSearchCommands) {
    assert.ok(!sourceCommands.includes(command), `source must not allow ${command}`);
    assert.ok(!compiledCommands.includes(command), `compiled lock must not allow ${command}`);
  }
  for (const command of unrestrictedSourceCommands) {
    assert.ok(!sourceCommands.includes(command), `source must not explicitly allow ${command}`);
  }
  assert.ok(!compiledCommands.includes('find'), 'compiled lock must not expose find');
  assert.match(source, /Run one simple command per Bash tool call/);
  assert.match(source, /Do not chain commands with `&&`, `\|\|`, `;`, or pipes\./);
});

test('AI Auto Fix does not explicitly allow shell-based file or commit mutation', () => {
  const sourceCommands = parseFrontmatterSequence(source, 'bash');
  const compiledCommands = parseCompiledBashAllowlist(lock);

  for (const command of ['sed', 'git add', 'git commit']) {
    assert.ok(!sourceCommands.includes(command), `source must not explicitly allow ${command}`);
  }
  assert.ok(!compiledCommands.includes('sed'), 'compiled policy must not expose in-place sed editing');
  assert.match(source, /do not use in-place shell editing such as `sed -i`/);
  assert.match(source, /do not invoke `git add` or `git commit` from Bash/);
  assert.match(source, /Let the configured `create_pull_request` safe output package the approved patch/);
  assert.ok(compiledCommands.includes('git add:*'), 'gh-aw injects parameterized git add for create-pull-request safe output');
  assert.ok(compiledCommands.includes('git commit:*'), 'gh-aw injects parameterized git commit for create-pull-request safe output');
  assert.match(source, /does not claim those compiler-injected local capabilities are technically unavailable/);
});

test('AI Auto Fix runs the Python QA and shell checks required by Dashboard CI', () => {
  const sourceCommands = parseFrontmatterSequence(source, 'bash');
  const compiledCommands = parseCompiledBashAllowlist(lock);
  const requiredCommands = [
    "python3 -m unittest discover -s tests -p 'qa_*_test.py'",
    'python3 -m py_compile .github/qa/agent/*.py .github/scripts/qa-fix-agent.py .github/scripts/validate-qa-fix-patch.py',
    'bash -n .github/qa/agent/run-sandbox.sh',
  ];

  for (const command of requiredCommands) {
    assert.ok(sourceCommands.includes(command), `source is missing QA check: ${command}`);
    assert.ok(compiledCommands.includes(command), `compiled lock is missing QA check: ${command}`);
  }
  assert.ok(source.includes('These Python and shell checks mirror the QA security and syntax surface in `status-tests.yml`'));
  assert.ok(lock.includes("python3 -m unittest discover -s tests -p ''qa_*_test.py''"), 'YAML single-quote escaping must survive compilation');
  assert.ok(source.includes('python3 -m py_compile .github/qa/agent/*.py .github/scripts/qa-fix-agent.py .github/scripts/validate-qa-fix-patch.py'), 'mandatory step 5 must compile the patch validator');
});

test('AI Maintenance Bootstrap explicitly inventories the Python QA harness and tests', () => {
  const requiredPaths = [
    '.github/qa/agent/dns_sinkhole.py',
    '.github/qa/agent/litellm_relay.py',
    '.github/qa/agent/mock_proxy.py',
    '.github/qa/agent/run_explorer.py',
    '.github/qa/agent/run-sandbox.sh',
    '.github/scripts/qa-fix-agent.py',
    '.github/scripts/validate-qa-fix-patch.py',
    'tests/qa_dns_sinkhole_test.py',
    'tests/qa_fix_agent_test.py',
    'tests/qa_fix_patch_validator_test.py',
    'tests/qa_litellm_relay_test.py',
  ];

  for (const path of requiredPaths) {
    assert.ok(bootstrapSource.includes('`' + path + '`'), `Bootstrap review must explicitly read ${path}`);
  }
});

test('AI Auto Fix independently validates optional assignees as human GitHub accounts', () => {
  assert.match(source, /assignee:\n\s+description:.*manually started/);
  assert.match(source, /id: validate-assignee/);
  assert.match(source, /github\.rest\.users\.getByUsername/);
  assert.match(source, /user\.type !== 'User'/);
  assert.ok(source.includes('assignees: ${{ inputs.assignee }}'));
  assert.match(source, /empty value means leave the PR unassigned/i);
  assert.match(lock, /assignees.*inputs\.assignee/);
});

test('AI Auto Fix targets the repository default branch dynamically', () => {
  assert.ok(source.includes('base-branch: ${{ github.event.repository.default_branch }}'));
  assert.ok(source.includes('repository default branch (`${{ github.event.repository.default_branch }}`)'));
  assert.doesNotMatch(source, /base-branch: main/);
  assert.ok(lock.includes('github.event.repository.default_branch'));
});

test('AI Auto Fix safe output allowlist only accepts the dated run-scoped branch layout', () => {
  assert.match(source, /allowed-branches:\s*\n\s*- ai-auto-fix\/\*\/\*/);
  assert.match(lock, /allowed_branches.*ai-auto-fix\/\*\/\*/);
  assert.doesNotMatch(source, /ai-review-fix\//);
});


test('AI Auto Fix links each generated PR to its report Issue without auto-closing it', () => {
  assert.match(source, /standalone `Closes #<issue_number>` line/);
  assert.match(source, /Development section/);
  assert.match(source, /Auto-close issues with merged linked pull requests.*disabled/s);
  assert.match(source, /auto-close-issue: false/);
  assert.match(source, /If the repository setting is ever re-enabled, this guarantee no longer holds/);
  assert.ok(lock.includes('auto_close_issue\\":false'));
});
