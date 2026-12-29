import importlib.util
import io
import json
import os
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import Mock, patch

SCRIPT_DIR = Path(__file__).resolve().parents[1] / ".github/scripts"
SCRIPT = SCRIPT_DIR / "qa-fix-agent.py"
SPEC = importlib.util.spec_from_file_location("qa_fix_agent", SCRIPT)
FIX_AGENT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FIX_AGENT)
VALIDATOR_SPEC = importlib.util.spec_from_file_location(
    "qa_fix_patch_validator", SCRIPT_DIR / "validate-qa-fix-patch.py"
)
VALIDATOR = importlib.util.module_from_spec(VALIDATOR_SPEC)
VALIDATOR_SPEC.loader.exec_module(VALIDATOR)


class Response:
    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, _limit=-1):
        return self.body


class FixAgentTests(unittest.TestCase):
    def test_loads_valid_issue_and_report_context(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "context.json"
            path.write_text(json.dumps({"issue": {"number": 140}, "report": "QA report"}), encoding="utf-8")
            issue, report = FIX_AGENT.load_context(path)
        self.assertEqual(issue["number"], 140)
        self.assertEqual(report, "QA report")

    def test_rejects_invalid_or_incomplete_context(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "context.json"
            path.write_text("not json", encoding="utf-8")
            with self.assertRaisesRegex(SystemExit, "invalid JSON"):
                FIX_AGENT.load_context(path)
            path.write_text(json.dumps({"issue": [], "report": ""}), encoding="utf-8")
            with self.assertRaisesRegex(SystemExit, "issue object"):
                FIX_AGENT.load_context(path)

    def test_extracts_patch_from_chat_completion(self):
        patch = "diff --git a/src/a.js b/src/a.js\n+++ b/src/a.js\n"
        body = json.dumps({"choices": [{"message": {"content": f"```diff\n{patch}```"}}]}).encode()
        self.assertEqual(FIX_AGENT.extract_patch(body), patch.strip())

    def test_rejects_malformed_and_incomplete_model_responses(self):
        for body in (b"not json", b"{}", json.dumps({"choices": [{"message": {"content": 42}}]}).encode()):
            with self.subTest(body=body), self.assertRaises(SystemExit):
                FIX_AGENT.extract_patch(body)
        safe_decline = json.dumps({"choices": [{"message": {"content": "NO_SAFE_PATCH"}}]}).encode()
        with self.assertRaisesRegex(SystemExit, "declined"):
            FIX_AGENT.extract_patch(safe_decline)

    def test_reports_http_status_without_echoing_response_body(self):
        opener = Mock()
        opener.open.side_effect = urllib.error.HTTPError(
            "https://litellm.lrate.top/v1/chat/completions", 401, "Unauthorized", {}, io.BytesIO(b"secret response body")
        )
        with self.assertRaisesRegex(SystemExit, "HTTP 401") as caught:
            FIX_AGENT.request_patch(Mock(), opener=opener)
        self.assertNotIn("secret response body", str(caught.exception))

    def test_classifies_authentication_permission_rate_limit_and_upstream_errors(self):
        self.assertIn("credential", FIX_AGENT.format_http_error(401).lower())
        self.assertIn("permissions", FIX_AGENT.format_http_error(403).lower())
        self.assertIn("rate limit", FIX_AGENT.format_http_error(429).lower())
        self.assertIn("retry after 17 seconds", FIX_AGENT.format_http_error(429, {"Retry-After": "17"}))
        self.assertIn("upstream service failed", FIX_AGENT.format_http_error(503))
        self.assertIn("configured model", FIX_AGENT.format_http_error(400))

    def test_http_error_classification_never_includes_untrusted_header_values(self):
        message = FIX_AGENT.format_http_error(429, {"Retry-After": "17\\nX-Injected: yes"})
        self.assertNotIn("X-Injected", message)
        self.assertIn("provider's rate-limit window", message)

    def test_redirect_handler_refuses_redirects(self):
        handler = FIX_AGENT.NoRedirectHandler()
        self.assertIsNone(handler.redirect_request(Mock(), Mock(), 302, "Found", {}, "https://other.example/"))

    def test_default_opener_disables_environment_proxies(self):
        with patch.object(FIX_AGENT.urllib.request, "build_opener") as build_opener:
            FIX_AGENT.build_opener()
        arguments = build_opener.call_args.args
        proxy_handlers = [handler for handler in arguments if isinstance(handler, urllib.request.ProxyHandler)]
        self.assertTrue(proxy_handlers)
        self.assertEqual(proxy_handlers[0].proxies, {})
        self.assertTrue(any(isinstance(handler, FIX_AGENT.NoRedirectHandler) for handler in arguments))

    def test_reports_network_errors_cleanly(self):
        opener = Mock()
        opener.open.side_effect = urllib.error.URLError("network down")
        with self.assertRaisesRegex(SystemExit, "Unable to reach"):
            FIX_AGENT.request_patch(Mock(), opener=opener)

    def test_rejects_unsafe_and_renamed_patch_paths(self):
        for old, new in (("../README.md", "../README.md"), ("src/a.js", "src/b.js"), ("src\\a.js", "src\\a.js")):
            patch = f"diff --git a/{old} b/{new}\n+++ b/{new}\n"
            with self.subTest(path=new), self.assertRaises(SystemExit):
                FIX_AGENT.validate_patch_text(patch)

    def test_agent_protected_file_policy_matches_authoritative_validator(self):
        self.assertEqual(FIX_AGENT.PROTECTED_FILES, VALIDATOR.PROTECTED_FILES)

    def test_rejects_every_protected_file_before_considering_the_allowlist(self):
        for path in sorted(VALIDATOR.PROTECTED_FILES):
            diff_text = (
                f"diff --git a/{path} b/{path}\n"
                f"--- a/{path}\n"
                f"+++ b/{path}\n"
            )
            with self.subTest(path=path), \
                    patch.object(FIX_AGENT, "tracked_regular_files", return_value={path}), \
                    patch.object(FIX_AGENT, "is_existing_regular_file", return_value=True), \
                    self.assertRaisesRegex(SystemExit, "security-sensitive"):
                FIX_AGENT.validate_patch_text(diff_text)

    def test_rejects_binary_patches(self):
        patches = (
            "diff --git a/src/example.js b/src/example.js\nGIT binary patch\n",
            "diff --git a/src/example.js b/src/example.js\nBinary files a/src/example.js and b/src/example.js differ\n",
        )
        for patch_text in patches:
            with self.subTest(patch=patch_text), self.assertRaisesRegex(SystemExit, "binary patch"):
                FIX_AGENT.validate_patch_text(patch_text)

    def test_accepts_a_minimal_in_place_source_patch(self):
        patch = (
            "diff --git a/src/keyboard-shortcuts.js b/src/keyboard-shortcuts.js\n"
            "--- a/src/keyboard-shortcuts.js\n"
            "+++ b/src/keyboard-shortcuts.js\n"
        )
        self.assertEqual(FIX_AGENT.validate_patch_text(patch), patch)

    def test_rejects_diff_operation_markers(self):
        markers = (
            "new file mode 100644",
            "deleted file mode 100644",
            "old mode 100644",
            "new mode 100755",
            "rename from src/keyboard-shortcuts.js",
            "rename to src/main.js",
            "copy from src/keyboard-shortcuts.js",
            "copy to src/main.js",
        )
        for marker in markers:
            patch = (
                "diff --git a/src/keyboard-shortcuts.js b/src/keyboard-shortcuts.js\n"
                f"{marker}\n"
                "--- a/src/keyboard-shortcuts.js\n"
                "+++ b/src/keyboard-shortcuts.js\n"
            )
            with self.subTest(marker=marker), self.assertRaisesRegex(SystemExit, "Refusing patch operation"):
                FIX_AGENT.validate_patch_text(patch)

    def test_accepts_operation_words_inside_added_source_lines(self):
        markers = (
            "new file mode 100644",
            "deleted file mode 100644",
            "old mode 100644",
            "new mode 100755",
            "rename from src/keyboard-shortcuts.js",
            "rename to src/main.js",
            "copy from src/keyboard-shortcuts.js",
            "copy to src/main.js",
        )
        for marker in markers:
            patch = (
                "diff --git a/src/keyboard-shortcuts.js b/src/keyboard-shortcuts.js\n"
                "index 1111111..2222222 100644\n"
                "--- a/src/keyboard-shortcuts.js\n"
                "+++ b/src/keyboard-shortcuts.js\n"
                "@@ -1 +1 @@\n"
                "-const oldValue = 1;\n"
                f'+const label = "{marker}";\n'
            )
            with self.subTest(marker=marker):
                self.assertEqual(FIX_AGENT.validate_patch_text(patch), patch)

    def test_accepts_header_like_paths_inside_added_and_deleted_content(self):
        patch = (
            "diff --git a/src/keyboard-shortcuts.js b/src/keyboard-shortcuts.js\n"
            "index 1111111..2222222 100644\n"
            "--- a/src/keyboard-shortcuts.js\n"
            "+++ b/src/keyboard-shortcuts.js\n"
            "@@ -1 +1 @@\n"
            "--- a/docs/old.md\n"
            "+++ b/docs/example.md\n"
        )
        self.assertEqual(FIX_AGENT.validate_patch_text(patch), patch)

    def test_rejects_file_headers_that_do_not_match_the_changed_paths(self):
        patch = (
            "diff --git a/src/keyboard-shortcuts.js b/src/keyboard-shortcuts.js\n"
            "--- a/src/keyboard-shortcuts.js\n"
            "+++ b/src/main.js\n"
        )
        with self.assertRaisesRegex(SystemExit, "headers do not match"):
            FIX_AGENT.validate_patch_text(patch)

    def test_rejects_nonexistent_tracked_files(self):
        patch = (
            "diff --git a/src/definitely-not-tracked.js b/src/definitely-not-tracked.js\n"
            "--- a/src/definitely-not-tracked.js\n"
            "+++ b/src/definitely-not-tracked.js\n"
        )
        with self.assertRaisesRegex(SystemExit, "new or untracked file"):
            FIX_AGENT.validate_patch_text(patch)

    def test_requires_existing_regular_working_tree_file(self):
        with tempfile.TemporaryDirectory() as directory:
            regular = Path(directory) / "regular.js"
            regular.write_text("const value = 1;\\n", encoding="utf-8")
            self.assertTrue(FIX_AGENT.is_existing_regular_file(regular))
            self.assertFalse(FIX_AGENT.is_existing_regular_file(regular.with_name("missing.js")))
            link = Path(directory) / "link.js"
            try:
                os.symlink(regular, link)
            except (OSError, NotImplementedError):
                self.skipTest("Symlinks are unavailable on this runner")
            self.assertFalse(FIX_AGENT.is_existing_regular_file(link))

    def test_rejects_tracked_but_missing_working_tree_file(self):
        patch_text = (
            "diff --git a/src/keyboard-shortcuts.js b/src/keyboard-shortcuts.js\n"
            "--- a/src/keyboard-shortcuts.js\n"
            "+++ b/src/keyboard-shortcuts.js\n"
        )
        with patch.object(FIX_AGENT, "tracked_regular_files", return_value={"src/keyboard-shortcuts.js"}):
            with patch.object(FIX_AGENT, "is_existing_regular_file", return_value=False):
                with self.assertRaisesRegex(SystemExit, "missing or non-regular"):
                    FIX_AGENT.validate_patch_text(patch_text)


if __name__ == "__main__":
    unittest.main()
