"""Generate a 14-day SAMPLE pilot log for the Canopy Sentinel dashboard.

This is synthetic demonstration data (clearly flagged as SAMPLE in the UI). It is
shaped to tell a realistic business-analytics story for the Praxis demo:
  - birds are diurnal (dawn + dusk peaks), the toad calls at night;
  - threats are rarer, cluster at night, and TREND UP over the 14 days
    (an escalating illegal-logging pattern near the East Boundary) so the
    analytics surface a clear, actionable insight.

Run:  python3 app/gen_seed.py   (standard library only)
Writes app/data/seed.json. Timestamps are anchored to 'now' so the charts
always look current whenever the demo is run.
"""
import json
import math
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

random.seed(42)
DAYS = 14
# Anchor the wall-clock pattern to the LOCAL timezone (the demo + node run in IST),
# so "nocturnal" threats read as night on the dashboard, which groups by local hour.
# Timestamps are still stored as UTC 'Z' (the node's contract) via astimezone.
LOCAL = datetime.now().astimezone().tzinfo
NOW = datetime.now(LOCAL).replace(microsecond=0)
# Anchor to LOCAL MIDNIGHT so day_offset + hour is an ABSOLUTE local clock hour
# (not an offset from 'now'), i.e. the nocturnal picks really land at night.
START = NOW.replace(hour=0, minute=0, second=0) - timedelta(days=DAYS - 1)

SPECIES = [
    "indianpeafowl", "junglebabbler", "asiancommontoad",
    "whitethroatedkingfisher", "redventedbulbul", "coppersmithbarbet",
]
THREATS = ["chainsaw", "gunshot", "handsaw_axe", "vehicle", "human_voice"]
NODES = ["node-01", "node-02", "node-03"]

# relative call frequency per species (some birds far more vocal than others)
SP_FREQ = {
    "indianpeafowl": 1.3, "junglebabbler": 1.5, "asiancommontoad": 0.7,
    "whitethroatedkingfisher": 0.9, "redventedbulbul": 1.4, "coppersmithbarbet": 1.0,
}
# which node a threat tends to come from (East Boundary = node-01 is the hotspot)
THREAT_NODE_W = {"node-01": 0.6, "node-02": 0.25, "node-03": 0.15}


def diurnal_weight(hour, nocturnal=False):
    """Dawn (~6) and dusk (~18) peaks for birds; inverted for night callers."""
    dawn = math.exp(-((hour - 6) ** 2) / 6.0)
    dusk = math.exp(-((hour - 18) ** 2) / 6.0)
    day = max(dawn, dusk) + 0.08
    if nocturnal:
        night = math.exp(-((hour - 1) ** 2) / 10.0) + math.exp(-((hour - 23) ** 2) / 10.0)
        return night + 0.05
    return day


def pick_hour(nocturnal=False):
    while True:
        h = random.randint(0, 23)
        if random.random() < diurnal_weight(h, nocturnal):
            return h


def rand_ts(day_offset, hour):
    t = START + timedelta(days=day_offset, hours=hour,
                          minutes=random.randint(0, 59), seconds=random.randint(0, 59))
    return t if t <= NOW else None  # drop future-timed events (don't clamp onto one hour)


def iso(t):
    return t.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


records = []

# ---- biodiversity (the analytics backbone): dozens per day ----
for d in range(DAYS):
    for sp in SPECIES:
        nocturnal = sp == "asiancommontoad"
        n = max(0, int(random.gauss(10 * SP_FREQ[sp], 3)))
        for _ in range(n):
            t = rand_ts(d, pick_hour(nocturnal))
            if t is None:
                continue
            records.append({
                "timestamp": iso(t), "event": "detection", "species": sp,
                "confidence": round(random.uniform(0.52, 0.97), 4),
                "kind": "species",
                "device_id": random.choice(NODES),
                "window_start": iso(t),
                "sample": True,
            })

# ---- threats: rarer, nocturnal, and ESCALATING over the 14 days ----
threat_nodes = list(THREAT_NODE_W)
threat_node_w = list(THREAT_NODE_W.values())
for d in range(DAYS):
    # escalation: ~1/day early, ramping to ~5/day by the end
    rate = 1.0 + 4.0 * (d / (DAYS - 1)) ** 1.5
    n = max(0, int(random.gauss(rate, 1.0)))
    for _ in range(n):
        label = random.choices(THREATS, weights=[0.42, 0.04, 0.12, 0.17, 0.25])[0]
        t = rand_ts(d, pick_hour(nocturnal=True))
        if t is None:
            continue
        records.append({
            "timestamp": iso(t), "event": "detection", "species": label,
            "confidence": round(random.uniform(0.46, 0.96), 4),
            "kind": "threat",
            "device_id": random.choices(threat_nodes, weights=threat_node_w)[0],
            "window_start": iso(t),
            "sample": True,
        })

records.sort(key=lambda r: r["timestamp"])

out = Path(__file__).parent / "data" / "seed.json"
out.parent.mkdir(parents=True, exist_ok=True)
payload = {
    "generated": iso(NOW),
    "note": "SAMPLE demonstration data — synthetic 14-day pilot log, not real field recordings.",
    "days": DAYS,
    "count": len(records),
    "records": records,
}
out.write_text(json.dumps(payload, indent=0))
n_threat = sum(1 for r in records if r["kind"] == "threat")
print(f"wrote {len(records)} records ({n_threat} threats, {len(records)-n_threat} species) -> {out}")
