"""
Unknown AI Desktop Control Agent — FastAPI entrypoint.

Single dispatch endpoint POST /execute { tool, args } -> { result } | { error }.
Unknown AI's Node bridge (server.ts) calls this over HTTP on 127.0.0.1:8765.

Run:
    uvicorn desktop_agent.main:app --host 127.0.0.1 --port 8765
or:
    python -m desktop_agent.main
"""

from __future__ import annotations

import hmac
import logging
import os
import re
import sys
import traceback
from contextlib import asynccontextmanager
from typing import Any, Dict

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from . import __version__
from .registry import DESKTOP_TOOL_NAMES, TOOLS, ToolError, load_all
from .perception import collect_snapshot

logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("unknown_ai.desktop")


# Load all tool modules so their handlers register before the app starts.
load_all()
log.info("Loaded %d desktop tools: %s", len(TOOLS), ", ".join(sorted(TOOLS)))


@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info("Unknown AI Desktop Control Agent v%s starting up.", __version__)
    try:
        from .tools_applications import warm_app_index

        warm_app_index()  # installed-app index in the background: fast "open X"
    except Exception as error:  # never block start-up on the index
        log.warning("App index warm-up failed: %s", error)
    yield
    log.info("Unknown AI Desktop Control Agent stopped.")


app = FastAPI(
    title="Unknown AI Desktop Control Agent",
    version=__version__,
    description="Unknown AI desktop automation backend.",
    lifespan=lifespan,
)

# Only local backend callers (no browser cross-origin access to desktop tools).
app.add_middleware(
    CORSMiddleware,
    allow_origins=[],
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "x-unknown-ai-token"],
)


_SECRET_PATTERNS = [
    (re.compile(r"AIza[0-9A-Za-z_-]{20,}"), "[REDACTED_GOOGLE_KEY]"),
    (re.compile(r"sk-(?:ant-|proj-|or-)?[0-9A-Za-z_-]{16,}"), "[REDACTED_API_KEY]"),
    (re.compile(r"\bhf_[0-9A-Za-z]{16,}\b"), "[REDACTED_HF_KEY]"),
    (re.compile(r"\bgsk_[0-9A-Za-z_]{16,}\b"), "[REDACTED_GROQ_KEY]"),
    (re.compile(r"\bgh[pousr]_[0-9A-Za-z_]{16,}\b"), "[REDACTED_GITHUB_TOKEN]"),
    (re.compile(r"\bBearer\s+[0-9A-Za-z._~+/=-]{12,}", re.IGNORECASE), "Bearer [REDACTED]"),
    (re.compile(r"\beyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}\b"), "[REDACTED_JWT]"),
    (re.compile(r"(password|passwd|pwd|token|secret|api[-_]?key)\s*[:=]\s*\S+", re.IGNORECASE), r"\1=[REDACTED]"),
]


def _redact_error_text(value: Any, max_len: int = 600) -> str:
    text = str(value or "")
    for pattern, replacement in _SECRET_PATTERNS:
        text = pattern.sub(replacement, text)
    if len(text) > max_len:
        return f"{text[:max_len]}...[+{len(text) - max_len}]"
    return text


def _verify_internal_request(request: Request) -> None:
    """Enforce loopback client address and constant-time UNKNOWN_AI_INTERNAL_TOKEN when set."""
    client_host = request.client.host if request.client else ""
    if client_host not in ("127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost", "testclient"):
        raise HTTPException(
            status_code=403,
            detail="Forbidden: Desktop agent only accepts loopback (127.0.0.1) callers.",
        )

    expected_token = os.environ.get("UNKNOWN_AI_INTERNAL_TOKEN")
    if expected_token:
        provided = request.headers.get("x-unknown-ai-token") or ""
        if not hmac.compare_digest(
            provided.encode("utf-8", errors="replace"),
            expected_token.encode("utf-8", errors="replace"),
        ):
            raise HTTPException(status_code=401, detail="Unauthorized: Missing or invalid internal token.")


class ExecuteRequest(BaseModel):
    tool: str
    args: Dict[str, Any] = {}


class ExecuteResponse(BaseModel):
    ok: bool
    result: Any = None
    error: str | None = None
    tool: str


@app.get("/health")
def health() -> Dict[str, Any]:
    return {
        "status": "ok",
        "name": "Unknown AI Desktop Control Agent",
        "version": __version__,
        "tool_count": len(TOOLS),
    }


@app.get("/tools", dependencies=[Depends(_verify_internal_request)])
def list_tools() -> Dict[str, Any]:
    return {"tools": sorted(TOOLS.keys()), "count": len(TOOLS)}


@app.post("/shutdown", dependencies=[Depends(_verify_internal_request)])
def shutdown() -> Dict[str, Any]:
    """Gracefully terminate desktop agent when requested by the local authorized caller."""
    import threading
    import time

    def _delayed_exit():
        time.sleep(0.3)
        os._exit(0)

    threading.Thread(target=_delayed_exit, daemon=True).start()
    return {"ok": True, "status": "shutting_down"}


@app.get("/observe", dependencies=[Depends(_verify_internal_request)])
def observe() -> Dict[str, Any]:
    """Return a privacy-limited local desktop metadata snapshot."""
    return collect_snapshot()


@app.post("/execute", response_model=ExecuteResponse, dependencies=[Depends(_verify_internal_request)])
def execute(req: ExecuteRequest) -> ExecuteResponse:
    tool = req.tool
    args = req.args or {}
    log.info("EXEC tool=%s args=%s", tool, _short_args(args))

    if tool not in TOOLS:
        known = ", ".join(sorted(TOOLS.keys()))
        return ExecuteResponse(
            ok=False,
            error=f"Unknown tool '{tool}'. Known tools: {known}",
            tool=tool,
        )

    handler = TOOLS[tool]
    try:
        out = handler(args)
    except ToolError as e:
        safe_msg = _redact_error_text(e.message)
        log.warning("ToolError in %s: %s", tool, safe_msg)
        return ExecuteResponse(ok=False, error=safe_msg, tool=tool)
    except Exception as e:  # noqa: BLE001
        safe_msg = _redact_error_text(e)
        log.error("Unhandled error in %s: %s\n%s", tool, safe_msg, _redact_error_text(traceback.format_exc(), max_len=2000))
        return ExecuteResponse(
            ok=False,
            error=f"Internal error in {tool}: {safe_msg}",
            tool=tool,
        )

    # Handlers return dicts like {"result": "..."}; pass the whole payload.
    result_text = ""
    if isinstance(out, dict):
        result_text = str(out.get("result", out))
    else:
        result_text = str(out)
    log.info("DONE tool=%s -> %s", tool, result_text[:160])

    return ExecuteResponse(ok=True, result=out, tool=tool)


def _short_args(args: Dict[str, Any]) -> str:
    """Log argument names only; values may contain personal or secret data."""
    return "{keys=[" + ", ".join(sorted(args.keys())) + "]}"


def main() -> None:
    """Allow `python -m desktop_agent.main` to launch uvicorn."""
    import uvicorn

    host = os.environ.get("UNKNOWN_AI_AGENT_HOST", "127.0.0.1")
    port = int(os.environ.get("UNKNOWN_AI_AGENT_PORT", "8765"))
    log.info("Launching uvicorn on %s:%d", host, port)
    uvicorn.run(
        "desktop_agent.main:app",
        host=host,
        port=port,
        reload=False,
        log_level="info",
    )


if __name__ == "__main__":
    main()
