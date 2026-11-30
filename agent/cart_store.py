"""Each member's cart, shared by the website and that member's text thread.

There is one cart per demo member (members.json), keyed by member id. The website polls it; the SMS bridge
writes to it. Every change bumps a version and appends an event, so the site can show what
changed and where it came from ("Added by text: ..."). Memory only; restarting clears it.
"""
import time
from typing import Any

import shop

MAX_EVENTS = 200

_carts: dict[str, dict[str, Any]] = {}


def _cart(mid: str | None) -> dict[str, Any]:
    return _carts.setdefault(shop.member(mid)["id"], {"v": 0, "lines": [], "events": []})


def _event(state: dict, source: str, kind: str, **data: Any) -> None:
    state["v"] += 1
    state["events"].append({"v": state["v"], "at": time.time(), "source": source, "kind": kind, **data})
    del state["events"][:-MAX_EVENTS]


def lines(mid: str | None) -> list[dict]:
    state = _cart(mid)
    return [dict(l) for l in state["lines"]]


def replace(mid: str | None, new_lines: list[dict], source: str) -> int:
    """The website sends its whole cart after a change it made itself."""
    state = _cart(mid)
    clean = [{"id": l["id"], "qty": int(l["qty"])} for l in new_lines if l.get("id") in shop.BY_ID and int(l.get("qty", 0)) > 0]
    if clean == state["lines"]:
        return state["v"]
    state["lines"] = clean
    _event(state, source, "sync")
    return state["v"]


def apply(mid: str | None, op: str, pid: str, qty: int, source: str) -> None:
    """One change from Nora (add / set / remove), mirrored from her tool calls."""
    state = _cart(mid)
    line = next((l for l in state["lines"] if l["id"] == pid), None)
    if op == "add":
        if line:
            line["qty"] += qty
        else:
            state["lines"].append({"id": pid, "qty": qty})
    elif op == "set" and line:
        line["qty"] = qty
    elif op == "remove" and line:
        state["lines"].remove(line)
    else:
        return
    _event(state, source, op, id=pid, qty=qty)


def order_placed(mid: str | None, order: dict, source: str) -> None:
    state = _cart(mid)
    state["lines"] = []
    _event(state, source, "order", order=order)


def since(mid: str | None, v: int) -> dict:
    state = _cart(mid)
    return {"v": state["v"], "lines": lines(mid), "events": [e for e in state["events"] if e["v"] > v]}


def reset() -> None:
    """Empty every member's cart."""
    for state in _carts.values():
        state["lines"] = []
        _event(state, "system", "reset")
