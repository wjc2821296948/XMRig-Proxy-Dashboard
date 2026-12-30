'use strict';

const fs = require('node:fs');
const path = require('node:path');

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function extractFinalReport(sessionJsonl) {
  const messages = readJsonLinesFromText(sessionJsonl)
    .filter((entry) => entry.type === 'assistant.message'
      && entry.data?.type === 'text'
      && typeof entry.data.content === 'string');

  for (const entry of messages.reverse()) {
    const content = entry.data.content.trim();
    if (/^#\s+.*(?:Report|审查报告)/im.test(content)
      && /^##\s+.*Findings|^##\s+\d+\..*Findings/im.test(content)) {
      return content;
    }
  }
  return '';
}

function readJsonLinesFromText(text) {
  return String(text || '').split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function extractNoopMessage(agentOutput, safeOutputLines) {
  const messages = [];
  if (Array.isArray(agentOutput?.items)) {
    for (const item of agentOutput.items) {
      if (item?.type === 'noop' && typeof item.message === 'string') messages.push(item.message);
    }
  }
  for (const item of readJsonLinesFromText(safeOutputLines)) {
    if (item.type === 'noop' && typeof item.message === 'string') messages.push(item.message);
  }
  return messages.at(-1) || '';
}

function parseFindingCounts(report, noopMessage = '') {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, unclassified: 0, parseReliable: false };
  const idSets = { C: new Set(), H: new Set(), M: new Set(), L: new Set() };
  const fallbackItems = new Set();
  const source = String(report || '');
  const headingMatch = /^##\s+(?:\d+\.\s*)?Findings\b[^\r\n]*$/im.exec(source);
  if (!headingMatch) { counts.total = 0; return counts; }
  const remainder = source.slice(headingMatch.index + headingMatch[0].length);
  const nextHeading = /^##\s+/m.exec(remainder);
  const section = nextHeading ? remainder.slice(0, nextHeading.index) : remainder;
  let severity = null;
  let hasFinding = false;
  let hasExplicitNoFindings = false;
  let severityTableSeen = false;
  let paragraph = [];
  const severityKey = (value) => ({ critical: 'critical', high: 'high', medium: 'medium', low: 'low' })[value] || null;
  const flushParagraph = () => {
    const value = paragraph.join(' ').trim();
    paragraph = [];
    if (!value || severity === 'informational' || /^no\s+(?:actionable\s+)?findings\b/i.test(value)) return;
    // Free-form prose under a severity heading is context, not a finding.
    // Unbulleted entries must carry an explicit finding label or ID.
    const hasExplicitLabel = /^(?:\*\*[CHML]\s*[-–—:]?\s*\d+\b|[CHML]\s*[-–—:]?\s*\d+\b)/i.test(value);
    if (!hasExplicitLabel) return;
    hasFinding = true;
    const id = value.match(/^(?:\*\*)?([CHML])\s*[-–—:]?\s*(\d+)\b/i);
    if (id) {
      idSets[id[1].toUpperCase()].add(id[2]);
      return;
    }
    const key = severityKey(severity);
    if (key) fallbackItems.add(key + ':' + value);
    else counts.unclassified += 1;
  };

  // Count by severity headings, list entries, and Markdown table rows.
  for (const line of section.split(/\r?\n/)) {
    const heading = line.match(/^###\s+(Critical|High|Medium|Low|Informational)\b/i);
    if (heading) { flushParagraph(); severity = heading[1].toLowerCase(); severityTableSeen = false; continue; }
    if (/^\s*[-*+•‣▪–—]\s*No\s+(?:actionable\s+)?findings\b/i.test(line)
      || /^\s*No\s+(?:actionable\s+)?findings\b/i.test(line)) {
      flushParagraph(); hasExplicitNoFindings = true; continue;
    }
    const item = line.match(/^\s*(?:[-*+•‣▪–—]|\d+[.)])\s+(\S.*)$/);
    if (item) {
      flushParagraph();
      if (severity === 'informational') continue;
      hasFinding = true;
      const id = item[1].match(/(?:^|[\s*\x60])([CHML])\s*[-–—:]\s*(\d+)\b/i);
      if (id) idSets[id[1].toUpperCase()].add(id[2]);
      else {
        const key = severityKey(severity);
        if (key) fallbackItems.add(key + ':' + item[1].trim());
        else counts.unclassified += 1;
      }
      continue;
    }
    if (/^\s*\|/.test(line)) {
      const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
      if (cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
      if (severity && severity !== 'informational' && cells.length >= 2) {
        const firstCell = cells[0].replace(/^[*`]+|[*`]+$/g, '').trim();
        if (/^(?:#|id\b)/i.test(firstCell) || /^finding$/i.test(firstCell)) continue;
        hasFinding = true;
        severityTableSeen = true;
        const id = firstCell.match(/^([CHML])\s*[-–—:]?\s*(\d+)$/i);
        if (id) idSets[id[1].toUpperCase()].add(id[2]);
        else {
          const key = severityKey(severity);
          if (key) fallbackItems.add(key + ':' + cells.join(' | '));
          else counts.unclassified += 1;
        }
      }
      continue;
    }
    if (!line.trim() || /^\s*(?:```|~~~)/.test(line) || /^\s*<!--/.test(line)) continue;
    if (/^\s{2,}\S/.test(line) && hasFinding) continue;
    if (severityTableSeen) continue;
    const hasExplicitFindingId = /^(?:\*\*)?[CHML]\s*[-–—:]?\s*\d+\b/i.test(line.trim());
    if ((severity && severity !== 'informational') || (!severity && hasExplicitFindingId)) {
      paragraph.push(line.trim());
    }
  }
  flushParagraph();
  counts.critical = idSets.C.size;
  counts.high = idSets.H.size;
  counts.medium = idSets.M.size;
  counts.low = idSets.L.size;
  for (const key of ['critical', 'high', 'medium', 'low']) {
    counts[key] += [...fallbackItems].filter((item) => item.startsWith(key + ':')).length;
  }
  if (!hasFinding && noopMessage) {
    const labels = [
      ['critical', /(?:^|[,;:]\s*)(\d+)\s+critical\b/i],
      ['high', /(?:^|[,;:]\s*)(\d+)\s+high\b/i],
      ['medium', /(?:^|[,;:]\s*)(\d+)\s+medium\b/i],
      ['low', /(?:^|[,;:]\s*)(\d+)\s+low\b/i],
    ];
    for (const [key, pattern] of labels) {
      const match = noopMessage.match(pattern);
      if (match) counts[key] = Number(match[1]);
    }
    const summaryReliable = labels.every(([, pattern]) => pattern.test(noopMessage));
    const summaryTotal = counts.critical + counts.high + counts.medium + counts.low;
    if (summaryReliable && (summaryTotal > 0 || !hasExplicitNoFindings)) {
      counts.parseReliable = true;
    }
  }
  counts.parseReliable = counts.parseReliable || hasFinding || hasExplicitNoFindings;
  counts.total = counts.critical + counts.high + counts.medium + counts.low + counts.unclassified;
  return counts;
}

function buildCommitUrl(run) {
  const sha = String(run?.head_sha || '');
  if (!/^[a-f0-9]{7,64}$/i.test(sha) || !run?.html_url) return '';
  try {
    const runUrl = new URL(run.html_url);
    if (runUrl.protocol !== 'https:' || runUrl.username || runUrl.password) return '';
    const match = runUrl.pathname.match(/^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/?$/);
    if (!match || (run.id != null && match[3] !== String(run.id))) return '';
    const owner = decodeURIComponent(match[1]);
    const repo = decodeURIComponent(match[2]);
    const fullName = run.repository?.full_name;
    if (fullName && fullName.toLowerCase() !== (owner + '/' + repo).toLowerCase()) return '';
    const commitUrl = new URL(runUrl.origin);
    commitUrl.pathname = '/' + match[1] + '/' + match[2] + '/commit/' + sha;
    return commitUrl.toString();
  } catch {
    return '';
  }
}

function isAttemptMarkerForRun(attemptMarker, runId) {
  const prefix = '<!-- ai-review-attempt:' + runId + ':';
  const marker = String(attemptMarker || '');
  if (!marker.startsWith(prefix) || !marker.endsWith(' -->')) return false;
  const attempt = marker.slice(prefix.length, -4);
  return /^\d+$/.test(attempt) && Number(attempt) > 0;
}

function hasStandaloneMarkerLine(body, marker) {
  let fence = null;
  for (const line of String(body || '').split(/\r?\n/)) {
    const fenceMatch = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.char
        && fenceMatch[1].length >= fence.length
        && /^\s*$/.test(fenceMatch[2])) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      // A backtick run that closes on the same line is an inline code span,
      // not an opening fence; do not let it hide later metadata lines.
      const inlineCodeSpan = fenceMatch[1][0] === '\x60'
        && new RegExp('\x60{' + fenceMatch[1].length + ',}').test(fenceMatch[2]);
      if (!inlineCodeSpan) {
        fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
        continue;
      }
    }
    // Quoted or indented code is report content, not metadata.
    if (/^(?: {4,}|\t)/.test(line) || /^ {0,3}>/.test(line)) continue;
    if (line.trim() === marker) return true;
  }
  return false;
}

function findReporterIssue(items, marker, attemptMarker) {
  const runId = String(marker || '').match(/^<!-- ai-review-run:(\d+) -->$/)?.[1];
  if (!runId || !isAttemptMarkerForRun(attemptMarker, runId)) return null;
  const candidates = (Array.isArray(items) ? items : []).filter((item) =>
    !item?.pull_request
    && item?.user?.login === 'github-actions[bot]'
    && typeof item.body === 'string'
    && hasStandaloneMarkerLine(item.body, marker)
    && hasStandaloneMarkerLine(item.body, attemptMarker)
    && typeof item.title === 'string'
    && item.title.startsWith('AI Review Report')
    && item.body.includes('## Full AI review report')
    && Array.isArray(item.labels)
    && item.labels.some((label) => (typeof label === 'string' ? label : label?.name) === 'ai-review'));
  candidates.sort((left, right) => {
    const leftCreated = Date.parse(left.created_at || '') || 0;
    const rightCreated = Date.parse(right.created_at || '') || 0;
    return rightCreated - leftCreated || Number(right.number || 0) - Number(left.number || 0);
  });
  return candidates[0] || null;
}

async function findReporterIssueByRun({ github, owner, repo, marker, attemptMarker }) {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    owner,
    repo,
    state: 'all',
    labels: 'ai-review',
    per_page: 100,
  });
  return findReporterIssue(issues, marker, attemptMarker);
}

async function upsertRerunSummary({ github, owner, repo, issueNumber, report }) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner, repo, issue_number: issueNumber, per_page: 100,
  });
  const existing = comments.find((comment) => (comment.body || '').includes(report.rerunMarker));
  const body = [
    'Latest rerun: attempt ' + report.attempt + ' — ' + (report.needsAttention ? 'requires attention' : 'no findings detected') + '.',
    'Actions run: [#' + report.runId + '](' + report.runUrl + ')',
    report.rerunMarker,
  ].join('\n');
  if (existing) {
    await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
    return 'updated';
  }
  await github.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
  return 'created';
}

function getReportIssueState(report, existingIssue = null) {
  // A rerun must never override a human's decision to keep a report open or close it.
  // Only the initial creation chooses state from the report contents.
  if (existingIssue?.state === 'open' || existingIssue?.state === 'closed') {
    return existingIssue.state;
  }
  return report?.needsAttention ? 'open' : 'closed';
}

function getAutoFixAssignee(run) {
  // A scheduled or otherwise unattended run must never inherit an account merely
  // because GitHub records the workflow editor/owner as its actor.
  if (run?.event !== 'workflow_dispatch') return '';

  // On reruns, triggering_actor identifies the person who clicked Re-run.
  // On the initial attempt, actor identifies the person who clicked Run workflow.
  const attempt = Number(run?.run_attempt || 1);
  const actor = attempt > 1 && run?.triggering_actor ? run.triggering_actor : run?.actor;
  if (actor?.type !== 'User') return '';

  const login = typeof actor.login === 'string' ? actor.login.trim() : '';
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login) || /\[bot\]$/i.test(login)) {
    return '';
  }
  return login;
}

function shouldDispatchAutoFix(report, issue) {
  const isReporterBot = issue?.user?.login === 'github-actions[bot]';
  const hasReviewLabel = Array.isArray(issue?.labels)
    && issue.labels.some((label) => (typeof label === 'string' ? label : label?.name) === 'ai-review');
  const body = String(issue?.body || '');
  const runId = String(report?.runId || '');
  const attemptMarker = report?.attemptMarker;
  const expectedMarker = '<!-- ai-review-run:' + runId + ' -->';
  const hasRunBoundProvenance = /^\d+$/.test(runId)
    && report?.marker === expectedMarker
    && hasStandaloneMarkerLine(body, expectedMarker)
    && isAttemptMarkerForRun(attemptMarker, runId)
    && hasStandaloneMarkerLine(body, attemptMarker);
  const isReportIssue = typeof issue?.title === 'string'
    && issue.title.startsWith('AI Review Report')
    && body.includes('## Full AI review report');
  return Boolean(
    isReporterBot
    && isReportIssue
    && hasRunBoundProvenance
    && report?.executionSucceeded
    && report?.counts?.parseReliable
    && report.counts.total > 0
    && report.counts.unclassified === 0
    && issue?.state === 'open'
    && hasReviewLabel,
  );
}

function getAvailableReportArtifacts(artifacts) {
  const names = new Set((Array.isArray(artifacts) ? artifacts : [])
    .filter((artifact) => artifact
      && typeof artifact.name === 'string'
      && artifact.expired === false)
    .map((artifact) => artifact.name));

  return {
    agent: names.has('agent'),
    fallback: names.has('agent-output-fallback'),
    usage: names.has('usage'),
  };
}

function firstExisting(...paths) {
  return paths.find((candidate) => candidate && fs.existsSync(candidate));
}

function extractInventorySummary(report) {
  const source = String(report || '');
  const legacyMatch = source.match(/(\d+)\s+explicit paths read successfully[;,]\s*(\d+)\s+unavailable/i);
  if (legacyMatch) return `${legacyMatch[1]} read; ${legacyMatch[2]} unavailable`;

  const heading = /^##\s+(?:\d+\.\s*)?Bounded file inventory\b[^\r\n]*$/im.exec(source);
  if (!heading) return 'not available';
  const remainder = source.slice(heading.index + heading[0].length);
  const nextHeading = /^##\s+/m.exec(remainder);
  const section = nextHeading ? remainder.slice(0, nextHeading.index) : remainder;
  const lines = section.split(/\r?\n/);
  let tableStarted = false;
  const readPaths = new Set();
  const partialPaths = new Set();
  const unavailablePaths = new Set();
  let partialWithoutPath = 0;
  let unavailableWithoutPath = 0;

  for (const line of lines) {
    if (!/^\s*\|/.test(line)) continue;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
    if (!tableStarted) {
      const hasOutcomeColumn = /^(?:result|status)$/i.test(cells[2] || '');
      if (/^group$/i.test(cells[0] || '') && /^files$/i.test(cells[1] || '') && hasOutcomeColumn) {
        tableStarted = true;
      }
      continue;
    }
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    if (cells.length < 3) continue;
    const paths = [...cells[1].matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    const outcome = cells[2];
    if (/partial|truncat|incomplete/i.test(outcome)) {
      if (paths.length) {
        for (const filePath of paths) {
          partialPaths.add(filePath);
          readPaths.delete(filePath);
          unavailablePaths.delete(filePath);
        }
      } else partialWithoutPath += 1;
    } else if (/unavailable|not read|failed|missing/i.test(outcome)) {
      if (paths.length) {
        for (const filePath of paths) {
          unavailablePaths.add(filePath);
          readPaths.delete(filePath);
          partialPaths.delete(filePath);
        }
      } else unavailableWithoutPath += 1;
    } else if (/\b(?:read|success|available)\b|✅/i.test(outcome)) {
      for (const filePath of paths) {
        if (!partialPaths.has(filePath) && !unavailablePaths.has(filePath)) readPaths.add(filePath);
      }
    }
  }

  return tableStarted
    ? `${readPaths.size} read; ${partialPaths.size + partialWithoutPath} partial; ${unavailablePaths.size + unavailableWithoutPath} unavailable`
    : 'not available';
}

function sanitizeIssueReport(report) {
  return String(report || '')
    .replace(/@(?=[A-Za-z0-9-]+(?:\/[A-Za-z0-9_.-]+)?\b)/g, '@\u200B')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildReviewData({ agentDir, fallbackDir, usageDir, run }) {
  const agentSessionPath = firstExisting(
    path.join(agentDir || '', 'agent-session.jsonl'),
    path.join(fallbackDir || '', 'agent-session.jsonl'),
  );
  const agentOutputPath = firstExisting(
    path.join(agentDir || '', 'agent_output.json'),
    path.join(fallbackDir || '', 'agent_output.json'),
  );
  const safeOutputsPath = firstExisting(
    path.join(agentDir || '', 'safeoutputs.jsonl'),
    path.join(fallbackDir || '', 'safeoutputs.jsonl'),
  );
  const usagePath = firstExisting(
    path.join(usageDir || '', 'agent_usage.json'),
    path.join(agentDir || '', 'agent_usage.json'),
    path.join(fallbackDir || '', 'agent_usage.json'),
  );
  const gradersPath = firstExisting(path.join(usageDir || '', 'graders', 'grader_results.json'));

  const report = agentSessionPath
    ? extractFinalReport(fs.readFileSync(agentSessionPath, 'utf8'))
    : '';
  const agentOutput = agentOutputPath ? readJson(agentOutputPath) : null;
  const safeOutputLines = safeOutputsPath ? fs.readFileSync(safeOutputsPath, 'utf8') : '';
  const noopMessage = extractNoopMessage(agentOutput, safeOutputLines);
  const usage = usagePath ? readJson(usagePath) : null;
  const graders = gradersPath ? readJson(gradersPath) : null;
  const counts = parseFindingCounts(report, noopMessage);
  const startedAt = run.run_started_at || run.created_at || new Date().toISOString();
  const date = startedAt.slice(0, 10);
  const runId = String(run.id);
  const attempt = Number(run.run_attempt || 1);
  const title = `AI Review Report — ${date} — Run #${runId}`;
  const reportComplete = Boolean(report);
  const executionSucceeded = run.conclusion === 'success' && reportComplete;
  const needsAttention = !executionSucceeded || !counts.parseReliable || counts.total > 0;
  const graderSummary = graders?.run
    ? `${graders.run.passed}/${graders.run.graderCount} passed; ${graders.run.failed} failed; ${graders.run.errors} errors`
    : 'not available';
  const inventorySummary = extractInventorySummary(report);
  const model = usage?.primary_model || 'not available';
  const aic = Number.isFinite(usage?.ai_credits) ? String(usage.ai_credits) : 'not available';
  const runUrl = run.html_url || '';
  const sha = run.head_sha || '';
  const branch = run.head_branch || 'unknown';
  const commitUrl = buildCommitUrl(run);
  const marker = `<!-- ai-review-run:${runId} -->`;
  const attemptMarker = `<!-- ai-review-attempt:${runId}:${attempt} -->`;
  const rerunMarker = `<!-- ai-review-rerun-summary:${runId} -->`;

  const summaryRows = [
    ['Date (UTC)', date],
    ['Actions Run', `[#${runId}](${runUrl})`],
    ['Attempt', String(attempt)],
    ['Branch', `\`${branch}\``],
    ['Commit', commitUrl ? '[`' + sha.slice(0, 12) + '`](' + commitUrl + ')' : (sha ? `\`${sha.slice(0, 12)}\` (link unavailable)` : 'not available')],
    ['Workflow conclusion', run.conclusion || 'unknown'],
    ['Model', `\`${model}\``],
    ['AI credits (AIC)', aic],
    ['File inventory', inventorySummary],
    ['Graders', graderSummary],
  ];

  const findingRows = [
    ['Critical', counts.critical],
    ['High', counts.high],
    ['Medium', counts.medium],
    ['Low', counts.low],
    ['Unclassified', counts.unclassified],
  ];

  const statusNote = !executionSucceeded
    ? `**Review execution needs attention.** Workflow conclusion: \`${run.conclusion || 'unknown'}\`; ${reportComplete ? 'a Markdown report was recovered from the run artifact.' : 'no complete Markdown review report was found in the run artifacts.'} This Issue remains open so the incomplete or failed review is visible.`
    : !counts.parseReliable
      ? '**Finding format could not be parsed safely.** This Issue remains open because zero findings cannot be confirmed; review the report manually.'
      : needsAttention
        ? '**Actionable findings detected.** This Issue remains open until the findings are handled and the Issue is closed manually.'
      : '**No actionable findings detected.** This report is retained as a closed Issue for history.';

  const body = [
    marker,
    attemptMarker,
    '## Execution summary',
    '',
    statusNote,
    '',
    '| Field | Value |',
    '|---|---|',
    ...summaryRows.map(([key, value]) => `| ${key} | ${value} |`),
    '',
    '## Finding counts',
    '',
    '| Severity | Count |',
    '|---|---:|',
    ...findingRows.map(([key, value]) => `| ${key} | ${value} |`),
    `| **Total actionable / unclassified** | **${counts.total}** |`,
    '',
    '## Full AI review report',
    '',
    sanitizeIssueReport(report) || '_The run did not produce a complete Markdown report. See the Actions run for available diagnostics._',
    '',
    '---',
    `_Generated by the AI Review Issue Reporter from Actions run ${runId}, attempt ${attempt}. The AI review agent itself remains read-only._`,
  ].join('\n');

  return {
    title,
    body,
    marker,
    attemptMarker,
    rerunMarker,
    counts,
    model,
    aic,
    reportComplete,
    findingCountsReliable: counts.parseReliable,
    executionSucceeded,
    needsAttention,
    runUrl,
    runId,
    attempt,
    date,
  };
}

module.exports = {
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
};
