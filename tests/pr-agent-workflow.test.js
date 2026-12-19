import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(root, ".github/workflows/pr_agent.yml"), "utf8");

test("PR Agent only auto-reviews same-repository PRs from trusted collaborators", () => {
  assert.match(workflow, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(workflow, /github\.event\.pull_request\.author_association/);
});

test("PR Agent review and slash-command triggers require trusted repository association", () => {
  assert.match(workflow, /github\.event\.review\.author_association/);
  assert.match(workflow, /github\.event\.comment\.author_association/);
  assert.match(workflow, /OWNER.*MEMBER.*COLLABORATOR/);
});


test("PR Agent preflight resolves the pull request head repository with read-only permissions", () => {
  assert.match(workflow, /preflight:/);
  assert.match(workflow, /pull-requests: read/);
  assert.match(workflow, /github\.rest\.pulls\.get/);
  assert.match(workflow, /needs: preflight/);
  assert.match(workflow, /needs\.preflight\.outputs\.same_repository == 'true'/);
});

test("PR Agent review and issue-comment paths explicitly reject fork PRs", () => {
  assert.match(workflow, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(workflow, /pull_request_review[\s\S]*?head\.repo\.full_name == github\.repository/);
  assert.match(workflow, /issue_comment[\s\S]*?github\.event\.issue\.pull_request/);
  assert.match(workflow, /needs\.preflight\.outputs\.same_repository == 'true'/);
});


test("PR Agent has one combined privileged-job condition including the preflight result and bot guard", () => {
  const job = workflow.split("  pr_agent_job:\n")[1].split("\n    runs-on:")[0];
  assert.equal((job.match(/^    if:/gm) || []).length, 1);
  assert.match(job, /needs\.preflight\.outputs\.same_repository == 'true'/);
  assert.match(job, /github\.event\.sender\.type != 'Bot'/);
});
