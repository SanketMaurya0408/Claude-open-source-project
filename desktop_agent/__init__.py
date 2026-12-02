"""Speed Desktop Control Agent.

A local FastAPI service exposing Speed desktop automation tools that
Speed's Node bridge (server.ts) calls over HTTP. This module package only
hosts tool code; run with:

    uvicorn desktop_agent.main:app --host 127.0.0.1 --port 8765
"""

__version__ = "1.0.0"
