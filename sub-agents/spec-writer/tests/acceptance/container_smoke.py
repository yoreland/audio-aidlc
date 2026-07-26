"""In-container smoke check: boots the app with uvicorn and probes HTTP + WebSocket."""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

TOKEN = os.environ["SPEC_WRITER_DASHBOARD_TOKEN"]
BASE = "http://127.0.0.1:8080"

proc = subprocess.Popen(
    ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8080"],
    stdout=sys.stderr, stderr=sys.stderr,
)

failures = []


def get(path, token=None):
    req = urllib.request.Request(BASE + path)
    if token:
        req.add_header("X-Dashboard-Token", token)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


try:
    for _ in range(60):
        try:
            if get("/health")[0] == 200:
                break
        except Exception:
            pass
        time.sleep(1)

    checks = [
        ("GET /health", get("/health"), 200),
        ("GET /dashboard/", get("/dashboard/"), 200),
        ("GET /tasks (no token)", get("/tasks"), 401),
        ("GET /tasks (token)", get("/tasks", TOKEN), 200),
    ]
    for name, (status, body), expected in checks:
        ok = status == expected
        print(f"[{'ok' if ok else 'FAIL'}] {name} -> {status} (expected {expected})")
        if not ok:
            failures.append(f"{name}: {status} {body[:200]}")

    # WebSocket: proves uvicorn in this image has a websocket implementation.
    import asyncio

    import websockets

    async def probe_ws():
        url = f"ws://127.0.0.1:8080/ws?token={TOKEN}"
        async with websockets.connect(url) as ws:
            snapshot = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
            await ws.send("ping")
            pong = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
            return snapshot, pong

    snapshot, pong = asyncio.get_event_loop().run_until_complete(probe_ws())
    ws_ok = snapshot.get("type") == "snapshot" and pong.get("type") == "pong"
    print(f"[{'ok' if ws_ok else 'FAIL'}] WS /ws -> {snapshot.get('type')} then {pong.get('type')}")
    if not ws_ok:
        failures.append(f"ws: {snapshot} {pong}")
    else:
        print("      snapshot server info:", json.dumps(snapshot["data"]["server"]))
finally:
    proc.terminate()
    proc.wait(timeout=15)

if failures:
    print("SMOKE FAILED:", *failures, sep="\n  ")
    sys.exit(1)
print("SMOKE OK")
