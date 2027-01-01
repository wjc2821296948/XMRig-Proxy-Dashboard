#!/usr/bin/env python3
"""Narrow, credential-holding relay for the isolated Browser Use container."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import HTTPSHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener
import json
import os
import ssl
import fcntl

UPSTREAM_URL = "https://litellm.lrate.top/v1/chat/completions"
MAX_REQUEST_BYTES = 2 * 1024 * 1024
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_REQUESTS_PER_RUN = 60
MAX_OUTPUT_TOKENS = 2048
REQUEST_BUDGET_FILE = "/var/lib/qa-relay/request-count"


class RelayError(ValueError):
    pass


class BudgetStateError(RuntimeError):
    """The durable request-budget state is unavailable or corrupt."""


def prepare_payload(path: str, raw_body: bytes, model: str) -> bytes:
    """Validate one chat-completion request and pin its destination/model/budget."""
    if path != "/v1/chat/completions":
        raise RelayError("unsupported endpoint")
    if len(raw_body) > MAX_REQUEST_BYTES:
        raise RelayError("request too large")
    try:
        payload = json.loads(raw_body)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RelayError("invalid JSON") from error
    if not isinstance(payload, dict) or not isinstance(payload.get("messages"), list) or not payload["messages"]:
        raise RelayError("messages are required")
    payload["model"] = model
    payload["stream"] = False
    payload.pop("stream_options", None)
    payload["n"] = 1
    token_field = "max_completion_tokens" if "max_completion_tokens" in payload else "max_tokens"
    requested = payload.get(token_field, MAX_OUTPUT_TOKENS)
    if not isinstance(requested, int) or isinstance(requested, bool) or requested < 1:
        requested = MAX_OUTPUT_TOKENS
    payload.pop("max_tokens" if token_field == "max_completion_tokens" else "max_completion_tokens", None)
    payload[token_field] = min(requested, MAX_OUTPUT_TOKENS)
    return json.dumps(payload, separators=(",", ":")).encode("utf-8")


class NoRedirectHandler(HTTPRedirectHandler):
    """Reject upstream redirects so the relay can never be redirected to another host."""
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        return None


class RelayHandler(BaseHTTPRequestHandler):
    opener = build_opener(ProxyHandler({}), HTTPSHandler(context=ssl.create_default_context()), NoRedirectHandler())

    @classmethod
    def claim_request_slot(cls, budget_file: str) -> bool:
        """Atomically reserve a request slot in a host-mounted per-run state file.

        The file survives a relay-process/container restart during this workflow
        attempt, so restarting the credential-holding relay cannot reset its cap.
        """
        try:
            descriptor = os.open(budget_file, os.O_RDWR | os.O_CLOEXEC)
            try:
                state_file = os.fdopen(descriptor, "r+b")
            except BaseException:
                # fdopen normally takes ownership, but if wrapping fails the
                # raw descriptor is still ours and must not leak.
                try:
                    os.close(descriptor)
                except OSError:
                    pass
                raise
            with state_file as state:
                fcntl.flock(state.fileno(), fcntl.LOCK_EX)
                raw_count = state.read(64)
                if not raw_count or state.read(1) or not raw_count.isdigit():
                    print("qa-relay: corrupt request budget state; denying requests", flush=True)
                    raise BudgetStateError("request budget state unavailable")
                count = int(raw_count)
                if count < 0:
                    print("qa-relay: corrupt request budget state; denying requests", flush=True)
                    raise BudgetStateError("request budget state unavailable")
                if count >= MAX_REQUESTS_PER_RUN:
                    return False
                # Overwrite before truncating. If the process is interrupted
                # during the write, any mixed old/new decimal prefix can only
                # over-count the budget, never reset it to a smaller value.
                new_value = str(count + 1).encode("ascii")
                state.seek(0)
                state.write(new_value)
                state.truncate(len(new_value))
                state.flush()
                os.fsync(state.fileno())
                return True
        except BudgetStateError:
            raise
        except OSError as error:
            # A missing/unreadable/unwritable state file must never be recreated
            # as a fresh budget; the caller reports a distinct 503 response.
            print("qa-relay: request budget state unavailable; denying requests", flush=True)
            raise BudgetStateError("request budget state unavailable") from error

    def respond(self, status: int, body: bytes, content_type: str = "application/json") -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/healthz":
            self.respond(200, b'{"status":"ok"}')
        else:
            self.respond(404, b'{"error":"not found"}')

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.respond(404, b'{"error":"not found"}')
            return
        try:
            length = int(self.headers.get("Content-Length", "-1"))
        except ValueError:
            length = -1
        if length < 0 or length > MAX_REQUEST_BYTES:
            self.respond(413, b'{"error":"invalid or oversized request"}')
            return
        raw_body = self.rfile.read(length)
        try:
            payload = prepare_payload(self.path, raw_body, self.server.model)
        except RelayError as error:
            self.respond(400, json.dumps({"error": str(error)}).encode("utf-8"))
            return

        try:
            budget_claimed = RelayHandler.claim_request_slot(self.server.budget_file)
        except BudgetStateError:
            self.respond(503, b'{"error":"QA relay request budget state unavailable"}')
            return
        if not budget_claimed:
            self.respond(429, b'{"error":"QA model request limit reached"}')
            return

        request = Request(
            UPSTREAM_URL,
            data=payload,
            headers={
                "Authorization": f"Bearer {self.server.api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            method="POST",
        )
        try:
            with self.opener.open(request, timeout=90) as response:
                body = response.read(MAX_RESPONSE_BYTES + 1)
                if len(body) > MAX_RESPONSE_BYTES:
                    self.respond(502, b'{"error":"upstream response too large"}')
                    return
                content_type = response.headers.get("Content-Type", "application/json").split(";", 1)[0]
                self.respond(response.status, body, content_type)
        except (HTTPError, URLError, TimeoutError, OSError):
            # Never log upstream bodies, headers, request content, or credentials.
            self.respond(502, b'{"error":"fixed LiteLLM upstream request failed"}')

    def log_message(self, *_args):
        pass

    def log_error(self, *_args):
        pass


def main():
    api_key = os.environ.get("QA_EXPLORER_LITELLM_API_KEY", "")
    model = os.environ.get("QA_EXPLORER_MODEL", "")
    if not api_key or not model or len(model) > 128:
        raise SystemExit("Relay requires its dedicated LiteLLM key and configured model")
    server = HTTPServer(("0.0.0.0", 8080), RelayHandler)
    server.api_key = api_key
    server.model = model
    server.budget_file = REQUEST_BUDGET_FILE
    server.serve_forever()


if __name__ == "__main__":
    main()
