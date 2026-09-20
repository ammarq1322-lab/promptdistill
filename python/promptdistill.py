"""Standard-library client for the PromptDistill HTTP API (Python 3.10+)."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from http.client import HTTPException
import json
import math
import os
from pathlib import Path
import random
import socket
import sys
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

BASE_URL = "https://promptdistill.app"
DEFAULT_TIMEOUT = 300
FEATURES = frozenset(("variants", "hierarchical", "requirements", "input-safety",
                      "guided-examples", "reference-examples", "visual-structure"))
FIELDS = frozenset(("context", "role", "contentType", "targetModel", "features"))


class PromptDistillError(Exception):
    """API or transport failure, with machine-readable status and code."""

    def __init__(self, message, *, code, status=None, retry_after=None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.retry_after = retry_after

    @property
    def retryable(self):
        return self.status in (429, 500, 503)


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _file_key():
    try:
        lines = Path(".env").read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        return None
    for line in lines:
        line = line.strip()
        if line.startswith("export "):
            line = line[7:].strip()
        name, separator, value = line.partition("=")
        if separator and name.strip() == "PROMPTDISTILL_API_KEY":
            value = value.strip()
            if value.startswith(("'", '"')):
                if len(value) < 2 or value[-1] != value[0]:
                    raise ValueError("Close the quotes around PROMPTDISTILL_API_KEY in .env.")
                return value[1:-1]
            return value.split(" #", 1)[0].strip()
    return None


def _retry_after(value):
    if value is None:
        return None
    try:
        seconds = float(value)
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                date = date.replace(tzinfo=timezone.utc)
            seconds = (date - datetime.now(timezone.utc)).total_seconds()
        except (TypeError, ValueError, OverflowError):
            return None
    return max(0.0, seconds) if math.isfinite(seconds) else None


def _payload(brief, options):
    if not isinstance(brief, str) or not brief.strip():
        raise ValueError("brief must be a non-empty string.")
    unknown = set(options) - FIELDS
    if unknown:
        raise ValueError("Unknown request fields: " + ", ".join(sorted(unknown)))
    for field in ("context", "role", "contentType", "targetModel"):
        if field in options and not isinstance(options[field], str):
            raise ValueError(f"{field} must be a string.")
    if "role" in options and options["role"] not in ("creator", "developer", "business", "general"):
        raise ValueError("role must be creator, developer, business or general.")
    if "contentType" in options and options["contentType"] not in ("text", "image"):
        raise ValueError("contentType must be text or image.")
    if "features" in options:
        features = options["features"]
        if not isinstance(features, list) or any(not isinstance(f, str) or f not in FEATURES for f in features):
            raise ValueError("features must be a list of supported feature labels.")
    return {"brief": brief, **options}


class PromptDistill:
    def __init__(self, api_key=None, *, base_url=BASE_URL, timeout=DEFAULT_TIMEOUT, max_retries=0, use_system_proxy=False):
        key = api_key if api_key is not None else os.environ.get("PROMPTDISTILL_API_KEY")
        if key is None:
            key = _file_key()
        if not isinstance(key, str) or not key.strip() or key.strip() == "replace-with-your-api-key":
            raise ValueError("Set PROMPTDISTILL_API_KEY in .env, the environment or api_key.")
        if any(char.isspace() or ord(char) < 32 or ord(char) > 126 for char in key.strip()):
            raise ValueError("Use the raw API key without the Bearer prefix or whitespace.")
        url = urlsplit(base_url)
        local_http = url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1", "::1")
        if (url.scheme != "https" and not local_http) or not url.hostname or url.username or url.password or url.query or url.fragment or url.path not in ("", "/"):
            raise ValueError("base_url must be an HTTPS origin (HTTP is allowed for loopback tests).")
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("timeout must be a positive finite number of seconds.")
        if type(max_retries) is not int or not 0 <= max_retries <= 3:
            raise ValueError("max_retries must be an integer from 0 to 3.")
        if type(use_system_proxy) is not bool:
            raise ValueError("use_system_proxy must be a boolean.")
        self._key = key.strip()
        self._endpoint = base_url.rstrip("/") + "/v1/prompts"
        self._timeout = timeout
        self._max_retries = max_retries
        self._opener = build_opener(ProxyHandler() if use_system_proxy else ProxyHandler({}), _NoRedirect())

    def create(self, brief: str, **options) -> dict:
        """Generate a prompt; optional fields use the API's JSON field names."""
        body = json.dumps(_payload(brief, options), ensure_ascii=False, allow_nan=False).encode("utf-8")
        for attempt in range(self._max_retries + 1):
            try:
                return self._send(body)
            except PromptDistillError as error:
                if not error.retryable or attempt == self._max_retries:
                    raise
                delay = error.retry_after
                if delay is None:
                    delay = 0.5 * 2 ** attempt + random.uniform(0, 0.25)
                if delay > 30:
                    raise
                time.sleep(delay)
        raise AssertionError("Unreachable")

    def _send(self, body):
        request = Request(self._endpoint, data=body, method="POST", headers={
            "Content-Type": "application/json", "Accept": "application/json",
            "Authorization": "Bearer " + self._key,
        })
        try:
            with self._opener.open(request, timeout=self._timeout) as response:
                status, raw = response.status, response.read()
        except HTTPError as error:
            with error:
                try:
                    data = json.loads(error.read())
                except (ValueError, UnicodeError, OSError, HTTPException):
                    data = None
            detail = data.get("error") if isinstance(data, dict) else None
            detail = detail if isinstance(detail, dict) else {}
            code = detail.get("code", "redirect_not_allowed" if 300 <= error.code < 400 else "http_error")
            message = detail.get("message", f"PromptDistill returned HTTP {error.code}.")
            raise PromptDistillError(str(message), code=str(code), status=error.code,
                                    retry_after=_retry_after(error.headers.get("Retry-After"))) from None
        except (TimeoutError, socket.timeout):
            raise PromptDistillError("PromptDistill request timed out.", code="timeout") from None
        except (URLError, OSError, HTTPException) as error:
            code = "timeout" if isinstance(getattr(error, "reason", None), TimeoutError) else "network_error"
            message = "PromptDistill request timed out." if code == "timeout" else "Could not complete the PromptDistill request."
            raise PromptDistillError(message, code=code) from None
        try:
            result = json.loads(raw)
        except (ValueError, UnicodeError):
            raise PromptDistillError("PromptDistill returned invalid JSON.", code="invalid_response", status=status) from None
        required = {"prompt": str, "sections": dict, "yaml": str, "variables": list, "targetStyle": dict}
        if not isinstance(result, dict) or any(not isinstance(result.get(k), t) for k, t in required.items()):
            raise PromptDistillError("PromptDistill response is missing required fields or has invalid types.",
                                    code="invalid_response", status=status)
        return result


class _Loading:
    """Terminal-only progress; never writes into the generated response."""

    def __init__(self, enabled=True, stream=None):
        self.stream = sys.stderr if stream is None else stream
        self.enabled = enabled and self.stream.isatty()
        self._stop = threading.Event()
        self._width = 0

    def _draw(self, frame):
        elapsed = time.monotonic() - self.started
        label = "Generating prompt" if elapsed < 20 else "Still generating"
        glyph = '|/-\\'[frame % 4]
        text = f"{glyph} {label}... {elapsed:.0f}s"
        self.stream.write('\r' + text.ljust(self._width))
        self.stream.flush()
        self._width = max(self._width, len(text))

    def _animate(self):
        frame = 1
        while not self._stop.wait(0.1):
            self._draw(frame)
            frame += 1

    def __enter__(self):
        if self.enabled:
            self.started = time.monotonic()
            self._draw(0)
            self._thread = threading.Thread(target=self._animate, daemon=True)
            self._thread.start()
        return self

    def __exit__(self, kind, value, traceback):
        if self.enabled:
            self._stop.set()
            self._thread.join()
            elapsed = time.monotonic() - self.started
            label = "Done" if kind is None else "Request stopped"
            self.stream.write('\r' + ' ' * self._width + '\r' + f'{label} in {elapsed:.1f}s\n')
            self.stream.flush()


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Generate a prompt with PromptDistill.")
    parser.add_argument("brief", nargs="?", help="The brief to turn into a prompt")
    parser.add_argument("--request", type=Path, help="Read the complete JSON request from a file")
    parser.add_argument("--prompt-only", action="store_true", help="Print only the finished prompt")
    parser.add_argument("--base-url", default=BASE_URL, help="Override the API origin for testing")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT, metavar="SECONDS", help="Socket timeout in seconds (default: 300)")
    parser.add_argument("--no-progress", action="store_true", help="Disable the terminal loading indicator")
    args = parser.parse_args()
    if bool(args.brief) == bool(args.request):
        parser.error("Provide either a brief or --request FILE.")
    try:
        payload = json.loads(args.request.read_text(encoding="utf-8-sig")) if args.request else {"brief": args.brief}
        if not isinstance(payload, dict) or "brief" not in payload:
            raise ValueError("The request file must contain an object with a brief.")
        client = PromptDistill(base_url=args.base_url, timeout=args.timeout)
        with _Loading(enabled=not args.no_progress):
            result = client.create(**payload)
        output = result["prompt"] if args.prompt_only else json.dumps(result, ensure_ascii=False, indent=2)
        print(output)
    except PromptDistillError as error:
        print(f"{error.code}: {error}", file=sys.stderr)
        return 1
    except (ValueError, TypeError, OSError) as error:
        print(str(error), file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("Cancelled.", file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
