"""Shared storage for carts and the call log: Upstash Redis when it's configured, else memory.

With KV_REST_API_URL / KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL / _TOKEN) set, the Nora on
Vercel (which the website and admin talk to) and the Nora on this Mac (which answers texts and
places Nora's calls) share the same data. Without them, data lives in this process only.
"""
import json
import logging
import os
import urllib.request
from typing import Any

import config  # noqa: F401  (loads .env files)

log = logging.getLogger("nora.kv")

URL = (os.getenv("KV_REST_API_URL") or os.getenv("UPSTASH_REDIS_REST_URL") or "").rstrip("/")
TOKEN = os.getenv("KV_REST_API_TOKEN") or os.getenv("UPSTASH_REDIS_REST_TOKEN") or ""
SHARED = bool(URL and TOKEN)

_mem: dict[str, Any] = {}


def _redis(*cmd: Any) -> Any:
    req = urllib.request.Request(
        URL, data=json.dumps([str(c) for c in cmd]).encode(), method="POST",
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=8) as r:
        return json.loads(r.read()).get("result")


def get(key: str, default: Any = None) -> Any:
    if not SHARED:
        v = _mem.get(key)
        return json.loads(v) if v is not None else default
    try:
        raw = _redis("GET", key)
        return json.loads(raw) if raw else default
    except Exception as e:
        log.warning("shared store unreachable: %s", e)
        return default


def put(key: str, value: Any, ttl_s: int | None = None) -> None:
    raw = json.dumps(value)
    if not SHARED:
        _mem[key] = raw
        return
    try:
        _redis("SET", key, raw, *(["EX", ttl_s] if ttl_s else []))
    except Exception as e:
        log.warning("shared store unreachable: %s", e)
