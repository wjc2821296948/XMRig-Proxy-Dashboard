---
name: AI Maintenance Bootstrap

on:
  workflow_dispatch:

permissions:
  contents: read

engine:
  id: pi
  version: "1.3.0"
  model: openai/glm-5.3-flash
  model-provider: openai
  # LiteLLM routes this model group through an OpenAI-compatible
  # Chat Completions endpoint; the default OpenAI provider selects Responses.
  config: |
    {
      "model": {
        "api": "openai-completions"
      }
    }
  env:
    GH_AW_PI_MODEL: ${{ vars.AI_MAINTENANCE_BOOTSTRAP_MODEL || 'openai/glm-5.3-flash' }}
    OPENAI_BASE_URL: "https://litellm.lrate.top/v1"
    OPENAI_API_KEY: ${{ secrets.LITELLM_API_KEY }}

network:
  allowed:
    - defaults
    - litellm.lrate.top

safe-outputs:
  create-issue: false
  noop:
    report-as-issue: false
  report-failure-as-issue: false
  report-missing-tool: false
  report-missing-data: false
  report-incomplete:
    create-issue: false
  threat-detection: false

tools:
  github:
    toolsets: [repos]
    allowed: [get_file_contents]
    allowed-repos: "${{ github.repository }}"
    min-integrity: approved
  bash: false
  cli-proxy: false
  edit: false

max-turns: 500
# This LiteLLM/NVIDIA NIM route reports no prompt-cache tokens; allow up to 200 consecutive misses.
max-turn-cache-misses: 200
# Allow a larger maintenance run while keeping a per-run credit ceiling.
max-ai-credits: 10000
max-tool-calls: 500
timeout-minutes: 240
---

# AI Maintenance Bootstrap — Read-only Smoke Test

This workflow validates the Pi-to-LiteLLM connection and performs a bounded, read-only repository review. It must not modify files, create branches, commit, push, open pull requests, comment, label, or otherwise write to GitHub.

## Scope

Inspect the project's documented architecture, package/test contract, application entrypoints, representative core modules, representative tests, and all known CI workflow definitions listed below. This is a bounded bootstrap review, not an exhaustive line-by-line audit of every file.

Use only the explicit file paths below and paths referenced directly by those files. Do not attempt directory listings, call search tools, or probe guessed filenames. The GitHub content tool applies `min-integrity: approved`, which can filter directory listings; do not retry filtered listings or weaken that integrity policy. If an explicit file is unavailable, record that path as unavailable and continue with the remaining files. Never claim a complete repository-wide inventory.

## Required checks

1. Confirm the configured model/provider is available through the workflow's inference gateway. Do not reveal, print, or echo credentials or request headers.
2. Read `CLAUDE.md`, `README.md`, `package.json`, and `index.html`; summarize the architecture, development constraints, scripts, and supported Node.js versions.
3. Inspect these application files: `src/main.js`, `src/api.js`, `src/storage.js`, `src/ui.js`, `src/status.js`, and `service-worker.js`.
4. Inspect these representative tests: `tests/api.test.js`, `tests/storage.test.js`, `tests/status.test.js`, `tests/static.test.js`, `tests/server.test.js`, and the Python QA/security tests `tests/qa_dns_sinkhole_test.py`, `tests/qa_fix_agent_test.py`, `tests/qa_fix_patch_validator_test.py`, and `tests/qa_litellm_relay_test.py`. Identify test coverage gaps without claiming these are all tests.
5. Assess the QA harness implementation from these explicit paths: `.github/qa/agent/dns_sinkhole.py`, `.github/qa/agent/litellm_relay.py`, `.github/qa/agent/mock_proxy.py`, `.github/qa/agent/run_explorer.py`, `.github/qa/agent/run-sandbox.sh`, `.github/scripts/qa-fix-agent.py`, and `.github/scripts/validate-qa-fix-patch.py`. Assess CI and AI-maintenance orchestration from these explicit workflow files only: `.github/workflows/pr_agent.yml`, `.github/workflows/publish-package.yml`, `.github/workflows/release-smoke.yml`, `.github/workflows/status-tests.yml`, `.github/workflows/ai-maintenance-bootstrap.md`, `.github/workflows/ai-review-issue-reporter.yml`, and `.github/workflows/ai-review-auto-fix.md`. Do not query workflow runs, job logs, or other Actions API data.
6. Audit the AI-maintenance control plane itself by reading `.github/scripts/ai-review-issue-report.cjs`, `tests/ai-review-issue-report.test.js`, and `tests/ai-review-auto-fix.test.js`. Verify that Reporter trust checks, artifact-to-Issue publication, Run ID idempotency, manual-trigger assignee provenance, permission separation, Auto Fix integrity checks, run-scoped branches, file allowlists, signed Draft PR outputs, the no-auto-close/no-merge policy, and the Auto Fix verification commands remain aligned with `status-tests.yml`. Treat generated `.lock.yml` files as compiler outputs covered by the dedicated Lock Checks workflow; do not read or modify them here.
7. Report only high-confidence correctness, security, reliability, and maintenance concerns. Distinguish confirmed findings from hypotheses; cite exact file paths and line ranges.
8. Do not run shell commands. Do not edit or generate files. Do not use network access except the configured LiteLLM inference endpoint and GitHub tools already provided by the workflow. Batch independent file reads where possible to reduce model turns and repeated context.

## Output

Return a concise Markdown report in the workflow run summary using this exact heading contract:

- The document title must be a level-one heading containing `Report` (for example, `# AI Maintenance Bootstrap Report`).
- Include a level-two heading exactly `## Findings` (do not number or rename this heading); place all finding content beneath it until the next level-two heading.
- Under `## Findings`, group findings under level-three headings named `### Critical`, `### High`, `### Medium`, `### Low`, or `### Informational`. Use Markdown list items for individual findings and stable IDs such as `H-1` or `M-2` where applicable. If a severity has no findings, state `No actionable findings.`
- Include Provider/model connectivity result (success/failure only; never include secrets), bounded file inventory and architecture (including unavailable paths), representative tests and CI coverage, and recommended next steps for reporting and safe-fix stages.
- Do not enable or assume a schedule unless explicitly requested.

The exact `## Findings` heading and severity subheadings are required because the downstream Issue Reporter extracts and counts findings from this section. Do not put caveats, inventory notes, or other prose inside a severity subsection after its finding list; place them in a separate level-two section.

## Mandatory terminal safe-output

A final Markdown response or completed run summary does **not** satisfy this workflow's terminal safe-output requirement. Before ending the run, you must invoke one of the configured safe-output tools as your final tool call and confirm that it succeeds:

- If the bounded review is complete and no GitHub write is required (the normal successful outcome for this read-only workflow), invoke the `noop` safe-output tool.
- If you cannot complete the review because the model is unavailable or a required operation is blocked, invoke `report_incomplete` with a concise description of the blocker. Do not use `noop` to conceal incomplete work.
- A required file being unavailable is not by itself a reason to stop: follow the Scope instructions, record the limitation, and continue where possible. Use `report_incomplete` only when the review itself cannot be completed.
- Wait for the selected safe-output call to return successfully. If it fails, retry the terminal safe-output call once; if it still fails, invoke `report_incomplete` to record the safe-output failure.
- Do not make any further tool calls after a successful terminal safe-output call. Then provide the final response.

This workflow is read-only. Do not use any safe-output that creates or updates GitHub content.

If the model cannot be reached, or a blocked required operation prevents completion of the review, report the exact limitation and stop. If an individual explicit file is unavailable, follow the Scope instructions: record it and continue where possible. Filtered directory listings are an expected limitation under the approved integrity policy; do not retry them or treat them as proof that individual files are unavailable. Do not claim exhaustive repository coverage.
