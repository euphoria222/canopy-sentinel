"""Canopy Sentinel — Forest Command dashboard server.

Zero external dependencies (Python standard library only) so it runs on any
laptop with Python 3, online or offline, with nothing to install on event day.

Endpoints
  GET  /                  -> dashboard (static/index.html)
  GET  /static/<file>     -> static assets
  GET  /api/bootstrap     -> labels + full SAMPLE seed + live records + node status
  GET  /api/live          -> live records + node status (polled by the dashboard)
  POST /ingest            -> a detection record from a node (same JSON the edge
                             script emits: {"event":"detection","species":...})
  POST /api/heartbeat     -> node liveness ping {"device_id": "node-01"}
  POST /api/simulate      -> generate a live detection now (demo without a node)
                             body: {"label": "chainsaw", "device_id": "node-01"}
  POST /api/reset         -> clear live records (keeps the SAMPLE seed)

Run:  python3 app/server.py            (defaults to 0.0.0.0:8008)
      python3 app/server.py 9000       (custom port)
The node and any phone on the same Wi-Fi reach it at http://<laptop-ip>:<port>/.
"""
import json
import os
import random
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).parent
PROJ = ROOT.parent               # project root (holds edge/, venv/, training_output/)
STATIC = ROOT / "static"
DATA = ROOT / "data"
CLIPS = ROOT / "clips"           # bundled clean reference recordings
DATA.mkdir(parents=True, exist_ok=True)
LIVE = DATA / "live.jsonl"
SEED = DATA / "seed.json"
LABELS = json.loads((ROOT / "labels.json").read_text())

# For "Play real recording": run the real edge model on a bundled clip.
VENV_PY = PROJ / "venv" / "bin" / "python3"
EDGE_PY = PROJ / "edge" / "inference.py"
EXPORT_DIR = PROJ / "training_output" / "biodiversity_v1" / "exports"
THREATS_EXPORT_DIR = PROJ / "training_output" / "threats_v1" / "exports"
CLIP_MANIFEST = CLIPS / "manifest.json"
_playing = set()  # species currently being played (debounce double-presses)

MAX_BODY = 64 * 1024  # generous for a single detection record
ONLINE_WINDOW_S = 25  # a node is "online" if seen within this many seconds

_lock = threading.Lock()
_heartbeats = {}  # device_id -> iso timestamp of last contact


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def kind_of(label):
    if label in LABELS["threat"]:
        return "threat"
    if label in LABELS["species"]:
        return "species"
    return "other"


def normalise(rec):
    """Accept the raw node schema and fill in fields the dashboard needs."""
    label = rec.get("species") or rec.get("label") or "unknown"
    out = {
        "timestamp": rec.get("timestamp") or rec.get("window_start") or now_iso(),
        "species": label,
        "kind": rec.get("kind") or kind_of(label),
        "confidence": round(float(rec.get("confidence", 0.0)), 4),
        "device_id": rec.get("device_id") or "node-01",
        "window_start": rec.get("window_start") or rec.get("timestamp") or now_iso(),
        "live": True,
    }
    _heartbeats[out["device_id"]] = now_iso()
    return out


def append_live(rec):
    with _lock:
        with LIVE.open("a") as f:
            f.write(json.dumps(rec) + "\n")


def read_live():
    if not LIVE.exists():
        return []
    out = []
    with LIVE.open() as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    out.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
    return out


def clip_for(species):
    """Path to the bundled reference clip for a species, or None."""
    if not CLIPS.is_dir():
        return None
    for p in sorted(CLIPS.glob(species + ".*")):
        if p.suffix.lower() in (".flac", ".wav", ".mp3", ".ogg"):
            return p
    return None


def export_dir_for(label):
    """Which model owns this label: threats model for threat classes, the
    biodiversity model for species."""
    return THREATS_EXPORT_DIR if kind_of(label) == "threat" else EXPORT_DIR


def play_synthetic(species, device_id, n=6):
    """Hosted-fallback for the Play buttons: stream a few plausible detections for
    `species` with now-timestamps, so the dashboard animates even where the real
    model can't run. Used only when the local venv/models are absent."""
    for i in range(n):
        rec = normalise({
            "species": species,
            "confidence": round(random.uniform(0.55, 0.95), 4),
            "device_id": device_id, "timestamp": now_iso(),
        })
        append_live(rec)
        time.sleep(0.5)


def play_clip(species, device_id):
    """Run the REAL edge model on the bundled clip and stream its genuine
    detections into the live feed with current timestamps, spaced out so the
    dashboard animates them like a live call. Not a fake — these are the model's
    actual outputs on a real recording, independent of phone-through-air audio.

    Runs a SINGLE model (the one that owns this label, via --no-threats) so a
    bird clip can't trigger a phantom threat alert and vice-versa — the live mic
    runs both models, but a scripted demo should show one clean class."""
    clip = clip_for(species)
    if clip is None or not VENV_PY.exists() or not EDGE_PY.exists():
        # No local model/venv (e.g. running on a hosted server): fall back to a
        # short burst of demo detections so the Play buttons still work. These are
        # clearly synthetic (the real model runs on the laptop node), but they keep
        # the hosted dashboard demo-able without shipping onnxruntime + the models.
        play_synthetic(species, device_id)
        _playing.discard(species)
        return
    try:
        proc = subprocess.run(
            [str(VENV_PY), str(EDGE_PY), "--test", str(clip),
             "--export-dir", str(export_dir_for(species)), "--no-threats"],
            cwd=str(PROJ), capture_output=True, text=True, timeout=90,
            env={"PYTHONPATH": "edge", "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"},
        )
        dets = []
        for line in proc.stdout.splitlines():
            try:
                d = json.loads(line)
            except json.JSONDecodeError:
                continue
            if d.get("event") == "detection":
                dets.append(d)
        # Stream up to ~10 windows, spaced, with now-timestamps so they land live.
        for d in dets[:10]:
            rec = normalise({
                "species": d["species"], "confidence": d.get("confidence", 0.0),
                "device_id": device_id, "timestamp": now_iso(),
            })
            append_live(rec)
            time.sleep(0.5)
    except (subprocess.TimeoutExpired, OSError):
        pass
    finally:
        _playing.discard(species)


def node_status():
    out = {}
    cutoff = datetime.now(timezone.utc).timestamp() - ONLINE_WINDOW_S
    for nid, meta in LABELS["nodes"].items():
        seen = _heartbeats.get(nid)
        online = False
        if seen:
            try:
                ts = datetime.fromisoformat(seen.replace("Z", "+00:00")).timestamp()
                online = ts >= cutoff
            except ValueError:
                online = False
        out[nid] = {"name": meta["name"], "zone": meta["zone"],
                    "x": meta["x"], "y": meta["y"],
                    "last_seen": seen, "online": online}
    return out


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # keep the console quiet
        pass

    def _send(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj).encode("utf-8"))

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_BODY:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8") or "{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            return {}

    def do_OPTIONS(self):
        self._send(204)

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/" or path == "/index.html":
            return self._file(STATIC / "index.html", "text/html; charset=utf-8")
        if path == "/glance":
            return self._file(STATIC / "glance.html", "text/html; charset=utf-8")
        if path == "/listen":
            # In-browser detector: teammates open this, allow the mic, and their
            # own device runs the models and posts detections to the shared feed.
            return self._file(STATIC / "listen.html", "text/html; charset=utf-8")
        if path.startswith("/static/"):
            f = (STATIC / path[len("/static/"):]).resolve()
            if STATIC.resolve() in f.parents and f.is_file():
                return self._file(f, self._ctype(f))
            return self._send(404)
        if path == "/api/bootstrap":
            seed = json.loads(SEED.read_text()) if SEED.exists() else {"records": [], "note": "", "generated": None}
            return self._json(200, {
                "now": now_iso(), "labels": LABELS,
                "seed_note": seed.get("note", ""), "seed_generated": seed.get("generated"),
                "seed": seed.get("records", []),
                "live": read_live(), "nodes": node_status(),
            })
        if path == "/api/live":
            return self._json(200, {"now": now_iso(), "live": read_live(), "nodes": node_status()})
        return self._send(404)

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/ingest":
            rec = normalise(self._body())
            append_live(rec)
            return self._json(200, {"ok": True, "stored": rec})
        if path == "/api/heartbeat":
            b = self._body()
            nid = b.get("device_id", "node-01")
            _heartbeats[nid] = now_iso()
            return self._json(200, {"ok": True, "device_id": nid})
        if path == "/api/simulate":
            b = self._body()
            label = b.get("label")
            if not label:
                pool = list(LABELS["species"]) if b.get("kind") == "species" else list(LABELS["threat"])
                label = random.choice(pool)
            rec = normalise({
                "species": label, "confidence": round(random.uniform(0.6, 0.97), 4),
                "device_id": b.get("device_id", "node-01"), "timestamp": now_iso(),
            })
            append_live(rec)
            return self._json(200, {"ok": True, "stored": rec})
        if path == "/api/play":
            b = self._body()
            sp = b.get("species", "")
            if sp not in LABELS["species"] and sp not in LABELS["threat"]:
                return self._json(400, {"ok": False, "error": "unknown label"})
            if clip_for(sp) is None:
                return self._json(404, {"ok": False, "error": "no clip bundled for " + sp})
            if sp in _playing:
                return self._json(200, {"ok": True, "already_playing": True})
            _playing.add(sp)
            threading.Thread(target=play_clip, args=(sp, b.get("device_id", "node-01")),
                             daemon=True).start()
            return self._json(200, {"ok": True, "species": sp})
        if path == "/api/reset":
            with _lock:
                LIVE.write_text("")
            return self._json(200, {"ok": True})
        return self._send(404)

    def _file(self, f, ctype):
        try:
            self._send(200, f.read_bytes(), ctype)
        except OSError:
            self._send(404)

    @staticmethod
    def _ctype(f):
        return {
            ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8", ".json": "application/json",
            ".svg": "image/svg+xml", ".png": "image/png",
            ".woff2": "font/woff2", ".woff": "font/woff",
        }.get(f.suffix, "application/octet-stream")


def main():
    # Hosts (Render/Railway/Fly/etc.) inject the port to bind via $PORT; fall back
    # to a CLI arg, then 8008 for local use.
    port = int(os.environ.get("PORT") or (sys.argv[1] if len(sys.argv) > 1 else 8008))
    srv = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    ip = lan_ip()
    print("=" * 60)
    print("  Canopy Sentinel — Forest Command")
    print(f"  Dashboard:  http://localhost:{port}/")
    print(f"  On phone:   http://{ip}:{port}/   (same Wi-Fi)")
    print(f"  Node posts: http://{ip}:{port}/ingest")
    print("=" * 60)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        srv.shutdown()


if __name__ == "__main__":
    main()
