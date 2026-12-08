import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const read = relativePath => readFileSync(join(root, relativePath), "utf8");

/**
 * Return the first fenced code block that follows a Markdown heading.
 *
 * Both the CLAUDE.md architecture diagram and the README project structure
 * are the first fenced block under their heading, so locating the block by
 * heading (instead of by index) keeps the check meaningful when adjacent
 * sections are edited.
 *
 * @param {string} markdown
 * @param {RegExp} headingPattern anchored to a heading line
 * @returns {string} the fenced block content without its fences
 */
function fencedBlockAfterHeading(markdown, headingPattern) {
  const heading = markdown.search(headingPattern);
  assert.ok(heading >= 0, `documentation is missing the ${headingPattern} section`);

  const fenceStart = markdown.indexOf("```", heading);
  assert.ok(fenceStart >= 0, `no fenced diagram found after ${headingPattern}`);

  const blockStart = markdown.indexOf("\n", fenceStart) + 1;
  const fenceEnd = markdown.indexOf("```", blockStart);
  assert.ok(fenceEnd > blockStart, `unterminated fenced diagram after ${headingPattern}`);

  return markdown.slice(blockStart, fenceEnd);
}

const SRC_MODULES = readdirSync(join(root, "src"))
  .filter(name => name.endsWith(".js"))
  .sort();

test("project documentation lists every src/ ES module", () => {
  const claudeArchitecture = fencedBlockAfterHeading(read("CLAUDE.md"), /^## [^\n]*项目架构/m);
  const readmeStructure = fencedBlockAfterHeading(read("README.md"), /^## [^\n]*项目结构/m);
  const readmeEnglishStructure = fencedBlockAfterHeading(read("README.en.md"), /^## [^\n]*Project Structure/m);

  for (const module of SRC_MODULES) {
    assert.ok(
      claudeArchitecture.includes(module),
      `CLAUDE.md architecture diagram is missing src/${module}`,
    );
    assert.ok(
      readmeStructure.includes(module),
      `README.md project structure is missing src/${module}`,
    );
    assert.ok(
      readmeEnglishStructure.includes(module),
      `README.en.md project structure is missing src/${module}`,
    );
  }
});

test("CLAUDE.md module totals match the actual src/ module count", () => {
  const claude = read("CLAUDE.md");
  const documentedCounts = [...claude.matchAll(/src\/[^\n]*?共\s*(\d+)\s*个/g)]
    .map(match => Number(match[1]));

  assert.ok(documentedCounts.length >= 2, "CLAUDE.md should state the module count in both architecture and development principles");
  for (const count of documentedCounts) {
    assert.equal(count, SRC_MODULES.length, "CLAUDE.md module count must match the files in src/");
  }
});

test("project documentation no longer describes the app as a four-module project", () => {
  for (const doc of ["CLAUDE.md", "README.md"]) {
    const text = read(doc);
    assert.doesNotMatch(text, /四个模块/, `${doc} must not claim the app has four modules`);
    assert.doesNotMatch(text, /4\s*个模块/, `${doc} must not claim the app has 4 modules`);
  }
});

test("README project structure documents the deployable top-level surface", () => {
  const readmeStructure = fencedBlockAfterHeading(read("README.md"), /^## [^\n]*项目结构/m);
  const readmeEnglishStructure = fencedBlockAfterHeading(read("README.en.md"), /^## [^\n]*Project Structure/m);

  const requiredEntries = [
    "index.html",
    "styles.css",
    "service-worker.js",
    "manifest.webmanifest",
    "_headers",
    "package.json",
    "bin/",
    "docs/",
    "icons/",
    "tests/",
    "vendor/",
    "src/",
  ];

  for (const entry of requiredEntries) {
    assert.ok(
      readmeStructure.includes(entry),
      `README.md project structure is missing ${entry}`,
    );
    assert.ok(
      readmeEnglishStructure.includes(entry),
      `README.en.md project structure is missing ${entry}`,
    );
  }
});
