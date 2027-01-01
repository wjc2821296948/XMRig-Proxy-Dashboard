import importlib.util
import json
import os
import tempfile
import unittest
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / ".github/qa/agent/litellm_relay.py"
SPEC = importlib.util.spec_from_file_location("qa_litellm_relay", SCRIPT)
RELAY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RELAY)


class LiteLLMRelayTests(unittest.TestCase):
    def test_pins_model_and_caps_output_tokens(self):
        payload = {
            "model": "attacker-selected-model",
            "messages": [{"role": "user", "content": "test"}],
            "max_tokens": 9000,
            "stream": True,
            "n": 4,
        }
        result = json.loads(RELAY.prepare_payload(
            "/v1/chat/completions", json.dumps(payload).encode(), "configured-model"
        ))
        self.assertEqual(result["model"], "configured-model")
        self.assertEqual(result["max_tokens"], RELAY.MAX_OUTPUT_TOKENS)
        self.assertEqual(result["stream"], False)
        self.assertEqual(result["n"], 1)

    def test_preserves_only_one_supported_token_limit_field(self):
        payload = {
            "messages": [{"role": "user", "content": "test"}],
            "max_completion_tokens": 512,
            "max_tokens": 8192,
        }
        result = json.loads(RELAY.prepare_payload(
            "/v1/chat/completions", json.dumps(payload).encode(), "configured-model"
        ))
        self.assertEqual(result["max_completion_tokens"], 512)
        self.assertNotIn("max_tokens", result)

    def test_rejects_every_endpoint_except_chat_completions(self):
        for path in ("/v1/models", "/v1/completions", "http://example.com/v1/chat/completions"):
            with self.subTest(path=path), self.assertRaisesRegex(RELAY.RelayError, "unsupported endpoint"):
                RELAY.prepare_payload(path, b'{"messages":[{"role":"user","content":"x"}]}', "model")

    def test_rejects_invalid_or_missing_messages(self):
        for raw in (b"not-json", b"{}", b'{"messages":[]}'):
            with self.subTest(raw=raw), self.assertRaises(RELAY.RelayError):
                RELAY.prepare_payload("/v1/chat/completions", raw, "model")

    def test_rejects_oversized_request_body(self):
        raw = b" " * (RELAY.MAX_REQUEST_BYTES + 1)
        with self.assertRaisesRegex(RELAY.RelayError, "request too large"):
            RELAY.prepare_payload("/v1/chat/completions", raw, "model")

    def test_request_budget_is_atomic_under_concurrent_calls_and_persists(self):
        with tempfile.TemporaryDirectory() as directory:
            budget_file = str(Path(directory) / "request-count")
            flags_file = str(Path(directory) / "flags-check")
            Path(flags_file).write_text("0", encoding="ascii")
            with patch.object(RELAY.os, "open", wraps=os.open) as open_file:
                self.assertTrue(RELAY.RelayHandler.claim_request_slot(flags_file))
                self.assertTrue(open_file.call_args.args[1] & os.O_CLOEXEC)
            Path(budget_file).write_text("0", encoding="ascii")
            with ThreadPoolExecutor(max_workers=32) as pool:
                claimed = list(pool.map(lambda _index: RELAY.RelayHandler.claim_request_slot(budget_file), range(64)))
            self.assertEqual(sum(claimed), RELAY.MAX_REQUESTS_PER_RUN)
            self.assertEqual(Path(budget_file).read_text(encoding="ascii"), str(RELAY.MAX_REQUESTS_PER_RUN))

            # A new handler/process uses the same mounted file and cannot reset the budget.
            self.assertFalse(RELAY.RelayHandler.claim_request_slot(budget_file))
            self.assertEqual(Path(budget_file).read_text(encoding="ascii"), str(RELAY.MAX_REQUESTS_PER_RUN))

    def test_request_budget_closes_descriptor_when_fdopen_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            budget_file = Path(directory) / "request-count"
            budget_file.write_text("0", encoding="ascii")
            with patch.object(RELAY.os, "fdopen", side_effect=OSError("fdopen failed")):
                with patch.object(RELAY.os, "close", wraps=os.close) as close_file:
                    with self.assertRaisesRegex(RELAY.BudgetStateError, "request budget state unavailable"):
                        RELAY.RelayHandler.claim_request_slot(str(budget_file))
                    close_file.assert_called_once()
            self.assertEqual(budget_file.read_text(encoding="ascii"), "0")

    def test_request_budget_rejects_negative_counter_as_corrupt(self):
        with tempfile.TemporaryDirectory() as directory:
            budget_file = Path(directory) / "request-count"
            budget_file.write_text("-1", encoding="ascii")
            with self.assertRaisesRegex(RELAY.BudgetStateError, "request budget state unavailable"):
                RELAY.RelayHandler.claim_request_slot(str(budget_file))
            self.assertEqual(budget_file.read_text(encoding="ascii"), "-1")

    def test_request_budget_treats_long_numeric_counter_as_exhausted(self):
        with tempfile.TemporaryDirectory() as directory:
            budget_file = Path(directory) / "request-count"
            oversized_count = "9" * 64
            budget_file.write_text(oversized_count, encoding="ascii")
            self.assertFalse(RELAY.RelayHandler.claim_request_slot(str(budget_file)))
            self.assertEqual(budget_file.read_text(encoding="ascii"), oversized_count)

    def test_request_budget_fails_closed_when_state_file_is_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            budget_file = Path(directory) / "request-count"
            with patch("builtins.print") as log:
                with self.assertRaisesRegex(RELAY.BudgetStateError, "request budget state unavailable"):
                    RELAY.RelayHandler.claim_request_slot(str(budget_file))
                log.assert_called_once_with("qa-relay: request budget state unavailable; denying requests", flush=True)
            self.assertFalse(budget_file.exists())

    def test_request_budget_fails_closed_when_state_is_corrupt(self):
        with tempfile.TemporaryDirectory() as directory:
            budget_file = Path(directory) / "request-count"
            budget_file.write_text("not-a-counter", encoding="ascii")
            with patch("builtins.print") as log:
                with self.assertRaisesRegex(RELAY.BudgetStateError, "request budget state unavailable"):
                    RELAY.RelayHandler.claim_request_slot(str(budget_file))
                log.assert_called_once_with("qa-relay: corrupt request budget state; denying requests", flush=True)
            self.assertEqual(budget_file.read_text(encoding="ascii"), "not-a-counter")

    def test_request_budget_rejects_trailing_whitespace(self):
        with tempfile.TemporaryDirectory() as directory:
            budget_file = Path(directory) / "request-count"
            budget_file.write_text("0\n", encoding="ascii")
            with patch("builtins.print") as log:
                with self.assertRaisesRegex(RELAY.BudgetStateError, "request budget state unavailable"):
                    RELAY.RelayHandler.claim_request_slot(str(budget_file))
                log.assert_called_once_with("qa-relay: corrupt request budget state; denying requests", flush=True)
            self.assertEqual(budget_file.read_text(encoding="ascii"), "0\n")

    def test_request_budget_fails_closed_when_state_is_empty(self):
        with tempfile.TemporaryDirectory() as directory:
            budget_file = Path(directory) / "request-count"
            budget_file.write_text("", encoding="ascii")
            with patch("builtins.print") as log:
                with self.assertRaisesRegex(RELAY.BudgetStateError, "request budget state unavailable"):
                    RELAY.RelayHandler.claim_request_slot(str(budget_file))
                log.assert_called_once_with("qa-relay: corrupt request budget state; denying requests", flush=True)
            self.assertEqual(budget_file.read_text(encoding="ascii"), "")

    def test_upstream_is_fixed_and_redirects_are_rejected(self):
        self.assertEqual(RELAY.UPSTREAM_URL, "https://litellm.lrate.top/v1/chat/completions")
        redirect = RELAY.NoRedirectHandler()
        self.assertIsNone(redirect.redirect_request(None, None, 302, "Found", {}, "https://attacker.invalid/"))


if __name__ == "__main__":
    unittest.main()
