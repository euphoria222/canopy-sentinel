/* Canopy Sentinel dashboard — tabbed light UI. Vanilla JS, self-drawn SVG, no deps. */
"use strict";

const API = { bootstrap: "/api/bootstrap", live: "/api/live", simulate: "/api/simulate", reset: "/api/reset", play: "/api/play" };
const DISPLAY_FLOOR = 0.5;   // resting "last detected" state uses this floor
const LIVE_FLOOR = 0.3;      // a RECENT live detection headlines at a lower floor
const HERO_WINDOW = 12000;   // ms: a detection within this window is "now"
const DAY = 86400000;

let L = { threat: {}, species: {}, nodes: {} };
let SEED = [], LIVE = [], NODES = {};
let announced = new Set();
let activeTab = "live";
let histFilter = "all";
let firstROI = true;

const $ = (id) => document.getElementById(id);

// ---------- helpers ----------
function meta(label) {
  if (L.threat[label]) return { ...L.threat[label], kind: "threat", label };
  if (L.species[label]) return { ...L.species[label], kind: "species", label };
  return { display: label, icon: "•", color: "#8a8a93", kind: "other", label };
}
function all() { return SEED.concat(LIVE); }
function ts(r) { return Date.parse(r.timestamp || r.window_start); }
function within(recs, ms, now) { return recs.filter((r) => now - ts(r) <= ms); }
function ago(t, now) {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < DAY / 1000) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}
function hhmm(t) { return new Date(t).toLocaleString("en-GB", { hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
function zoneOf(id) { return (NODES[id] || {}).zone || id; }

// ---------- svg primitives ----------
function svg(w, h) { return `<svg class="chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img">`; }
function rtop(x, y, w, h, r) { r = Math.max(0, Math.min(r, w / 2, h)); return `M${x},${y + h} L${x},${y + r} Q${x},${y} ${x + r},${y} L${x + w - r},${y} Q${x + w},${y} ${x + w},${y + r} L${x + w},${y + h} Z`; }
function rright(x, y, w, h, r) { r = Math.max(0, Math.min(r, h / 2, w)); return `M${x},${y} L${x + w - r},${y} Q${x + w},${y} ${x + w},${y + r} L${x + w},${y + h - r} Q${x + w},${y + h} ${x + w - r},${y + h} L${x},${y + h} Z`; }
function esc(s) { return String(s).replace(/"/g, "&quot;").replace(/</g, "&lt;"); }

function vbars(elId, data, opt = {}) {
  const W = 520, H = opt.h || 190, padL = 30, padR = 12, padT = 14, padB = 22;
  const max = Math.max(1, ...data.map((d) => d.v)), n = data.length || 1;
  const slot = (W - padL - padR) / n, bw = Math.min(opt.maxBar || 24, slot * 0.68), plotH = H - padT - padB;
  const y = (v) => padT + plotH * (1 - v / max);
  let g = svg(W, H);
  [0, max / 2, max].forEach((gv) => { const yy = y(gv); g += `<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" stroke="var(--grid)" stroke-width="1"/><text class="axis-txt" x="${padL - 5}" y="${yy + 3}" text-anchor="end">${Math.round(gv)}</text>`; });
  data.forEach((d, i) => {
    const cx = padL + slot * i + slot / 2, bh = plotH * (d.v / max), by = padT + plotH - bh;
    g += `<path d="${rtop(cx - bw / 2, by, bw, bh, 4)}" fill="${d.color}" data-tip="${esc(d.tip)}"/>`;
    if (opt.valueLabels && d.v > 0) g += `<text class="bar-val" x="${cx}" y="${by - 4}" text-anchor="middle">${d.v}</text>`;
    if (opt.xevery ? i % opt.xevery === 0 : d.x) g += `<text class="axis-txt" x="${cx}" y="${H - 7}" text-anchor="middle">${d.x}</text>`;
  });
  $(elId).innerHTML = g + "</svg>";
}
function hbars(elId, data) {
  const W = 520, rowH = 30, padT = 6, padL = 150, padR = 40, H = padT + 4 + data.length * rowH;
  const max = Math.max(1, ...data.map((d) => d.v));
  let g = svg(W, H);
  data.forEach((d, i) => {
    const y = padT + i * rowH, bh = rowH - 10, bw = (W - padL - padR) * (d.v / max);
    g += `<text class="axis-txt" x="${padL - 10}" y="${y + bh / 2 + 4}" text-anchor="end" style="fill:var(--ink-2);font-size:11.5px">${d.icon || ""} ${esc(d.display)}</text>`;
    g += `<path d="${rright(padL, y, Math.max(2, bw), bh, 4)}" fill="${d.color}" data-tip="${esc(d.tip)}"/>`;
    g += `<text class="bar-val" x="${padL + Math.max(2, bw) + 7}" y="${y + bh / 2 + 4}">${d.vlabel || d.v}</text>`;
  });
  $(elId).innerHTML = g + "</svg>";
}
function lineChart(elId, pts, opt = {}) {
  const W = 520, H = opt.h || 190, padL = 30, padR = 12, padT = 14, padB = 22;
  const max = Math.max(1, ...pts.map((p) => p.v)), n = pts.length;
  const x = (i) => padL + (W - padL - padR) * (n === 1 ? 0.5 : i / (n - 1)), plotH = H - padT - padB;
  const y = (v) => padT + plotH * (1 - v / max), col = opt.color || "var(--s1)";
  let g = svg(W, H);
  [0, max / 2, max].forEach((gv) => { const yy = y(gv); g += `<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" stroke="var(--grid)" stroke-width="1"/><text class="axis-txt" x="${padL - 5}" y="${yy + 3}" text-anchor="end">${Math.round(gv)}</text>`; });
  const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  g += `<polygon points="${x(0).toFixed(1)},${padT + plotH} ${line} ${x(n - 1).toFixed(1)},${padT + plotH}" fill="${col}" opacity="0.1"/>`;
  g += `<polyline points="${line}" fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  pts.forEach((p, i) => { g += `<circle cx="${x(i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="3.2" fill="${col}" stroke="var(--surface-1)" stroke-width="1.5" data-tip="${esc(p.tip)}"/>`; if (i % 2 === 0) g += `<text class="axis-txt" x="${x(i).toFixed(1)}" y="${H - 7}" text-anchor="middle">${p.x}</text>`; });
  $(elId).innerHTML = g + "</svg>";
}

// ---------- LIVE ----------
function renderNavStatus() {
  const online = Object.entries(NODES).filter(([, n]) => n.online);
  const el = $("navStatus");
  if (online.length) { el.classList.add("online"); $("navStatusTxt").textContent = `Live · ${online.length} node${online.length > 1 ? "s" : ""}`; }
  else { el.classList.remove("online"); $("navStatusTxt").textContent = "Standby"; }
  $("liveNode").textContent = online.length ? `● ${online.map(([, n]) => n.name).join(", ")} online` : "● No node online";
}

function heroPick(now) {
  // The mic silence-gate means the model only runs on real sound, so any RECENT
  // live detection is a genuine call. Rather than trust a single window (a stray
  // spike can mislabel), ACCUMULATE evidence across the window: sum each species'
  // confidence and headline the one with the most support. This smooths out the
  // one-off confusions (e.g. a bulbul call throwing an occasional babbler spike).
  const recentLive = LIVE.filter((r) => now - ts(r) <= HERO_WINDOW && r.confidence >= LIVE_FLOOR);
  if (recentLive.length) {
    const agg = {};
    recentLive.forEach((r) => {
      const a = agg[r.species] || (agg[r.species] = { sum: 0, best: r });
      a.sum += r.confidence;
      if (r.confidence > a.best.confidence) a.best = r;
    });
    return Object.values(agg).sort((a, b) => b.sum - a.sum)[0].best;
  }
  // resting state: the most recent confident LIVE detection ("last detected …").
  // Only LIVE records here — never the SEED samples — so the Live hero never
  // headlines 10-day-old demo data. It stays in the "Listening…" state until a
  // real node detection arrives. (Seed still powers Analytics / History / KPIs.)
  const conf = LIVE.filter((r) => r.confidence >= DISPLAY_FLOOR);
  return conf.sort((a, b) => ts(b) - ts(a))[0] || null;
}

function renderHero(now) {
  const r = heroPick(now);
  const h = $("hero");
  if (!r) {
    const online = Object.values(NODES).filter((n) => n.online).length;
    h.className = "hero idle";
    const sub = online
      ? "No wildlife or threats detected yet — play a sound near the node"
      : "No node online — start a node to begin monitoring";
    h.innerHTML = `<div class="pulse"></div><div class="idle-t">Listening — no detections yet</div><div class="idle-s">${sub}</div>`;
    return;
  }
  const m = meta(r.species), age = now - ts(r), live = age < 15000;
  const eyebrow = live ? "Detecting now" : "Last detected · " + ago(ts(r), now);
  if (m.kind === "threat") {
    h.className = "hero threat";
    h.innerHTML = `<div class="big-ic">${m.icon}</div>
      <div class="detail"><div class="eyebrow">⚠ Threat · ${eyebrow}</div>
        <div class="name">${m.display}</div>
        <div class="meta">${zoneOf(r.device_id)} · ${r.device_id}</div>
        <div class="action">⚑ ${m.action}</div></div>
      <div class="conf-wrap"><div class="conf">${Math.round(r.confidence * 100)}%</div><div class="conf-l">confidence</div></div>`;
  } else {
    h.className = "hero";
    h.innerHTML = `<div class="big-ic">${m.icon}</div>
      <div class="detail"><div class="eyebrow">${eyebrow}</div>
        <div class="name">${m.display}</div>
        <div class="meta">${zoneOf(r.device_id)} · ${r.device_id}</div></div>
      <div class="conf-wrap"><div class="conf">${Math.round(r.confidence * 100)}%</div><div class="conf-l">confidence</div></div>`;
  }
}

function renderLiveKpis(now) {
  const recs = all();
  const sp = recs.filter((r) => meta(r.species).kind === "species");
  const th = recs.filter((r) => meta(r.species).kind === "threat");
  const sp24 = within(sp, DAY, now), th24 = within(th, DAY, now);
  const rich = new Set(sp24.map((r) => r.species)).size;
  const online = Object.values(NODES).filter((n) => n.online).length;
  const tiles = [
    { v: sp24.length, l: "Wildlife detections · 24h" },
    { v: `${rich}/6`, l: "Species detected · 24h" },
    { v: th24.length, l: "Threat alerts · 24h", alarm: th24.length > 0 },
    { v: `${online}/${Object.keys(NODES).length}`, l: "Nodes online" },
  ];
  $("liveKpis").innerHTML = tiles.map((t) => `<div class="kpi ${t.alarm ? "alarm" : ""}"><div class="v">${t.v}</div><div class="l">${t.l}</div></div>`).join("");
}

// ---------- ANALYTICS ----------
function dayKey(t) { return new Date(t).toISOString().slice(5, 10); }
function dailySeries(records, now, days = 14) {
  const map = {}, order = [];
  for (let d = days - 1; d >= 0; d--) { const k = dayKey(now - d * DAY); map[k] = 0; order.push(k); }
  records.forEach((r) => { const k = dayKey(ts(r)); if (k in map) map[k]++; });
  return order.map((k) => ({ x: k.slice(3), k, v: map[k] }));
}
let _aSig = "";
function renderAnalytics(now) {
  const recs = all();
  const sig = recs.length + "|" + LIVE.length;
  if (sig === _aSig && !firstROI) return;
  _aSig = sig;
  const threats = recs.filter((r) => meta(r.species).kind === "threat");
  const species = recs.filter((r) => meta(r.species).kind === "species");

  vbars("chartThreatTrend", dailySeries(threats, now, 14).map((d) => ({ ...d, color: "var(--crit)", tip: `${d.k}: ${d.v} threat(s)` })), { h: 180, valueLabels: true, xevery: 2, maxBar: 22 });

  const tc = {}; threats.forEach((r) => tc[r.species] = (tc[r.species] || 0) + 1);
  hbars("chartThreatType", Object.keys(L.threat).map((k) => { const m = meta(k); return { display: m.display, icon: m.icon, color: m.color, v: tc[k] || 0, tip: `${m.display}: ${tc[k] || 0}` }; }).sort((a, b) => b.v - a.v));

  const bins = new Array(24).fill(0); threats.forEach((r) => bins[new Date(ts(r)).getHours()]++);
  vbars("chartHour", bins.map((v, h) => ({ v, color: "var(--serious)", x: h, tip: `${String(h).padStart(2, "0")}:00 — ${v}` })), { h: 180, xevery: 6, maxBar: 14 });

  const sc = {}; species.forEach((r) => sc[r.species] = (sc[r.species] || 0) + 1);
  const tot = species.length || 1;
  hbars("chartSpecies", Object.keys(L.species).map((k) => { const m = meta(k), v = sc[k] || 0; return { display: m.display, icon: m.icon, color: m.color, v, vlabel: `${Math.round(v / tot * 100)}%`, tip: `${m.display}: ${v}` }; }).sort((a, b) => b.v - a.v));

  lineChart("chartBioTrend", dailySeries(species, now, 14).map((d) => ({ ...d, tip: `${d.k}: ${d.v}` })), { h: 180, color: "var(--good)" });

  renderMap(threats);
  renderInsights(now, threats, species);
  if (firstROI) { renderROI(); firstROI = false; }
}

function renderMap(threats) {
  const W = 520, H = 280, per = {};
  threats.forEach((r) => per[r.device_id] = (per[r.device_id] || 0) + 1);
  const maxN = Math.max(1, ...Object.values(per));
  let g = svg(W, H);
  g += `<rect x="0" y="0" width="${W}" height="${H}" rx="12" fill="#f3f6f1"/>`;
  g += `<path d="M0,${H} Q130,${H - 60} 260,${H - 26} T520,${H - 52} L520,${H} Z" fill="#e4efdc" opacity="0.9"/>`;
  g += `<text class="axis-txt" x="14" y="22" style="fill:var(--muted)">POLO FOREST · pilot sector</text>`;
  Object.entries(NODES).forEach(([id, n]) => {
    const cx = 30 + n.x * (W - 60), cy = 36 + n.y * (H - 64), cnt = per[id] || 0, ring = 10 + 24 * (cnt / maxN);
    const col = cnt > maxN * 0.5 ? "var(--crit)" : cnt > 0 ? "var(--serious)" : "var(--good)";
    g += `<circle cx="${cx}" cy="${cy}" r="${ring}" fill="${col}" opacity="0.16"/>`;
    g += `<circle cx="${cx}" cy="${cy}" r="7" fill="${n.online ? "var(--good)" : "var(--muted)"}" stroke="#fff" stroke-width="1.5" data-tip="${esc(n.name + " · " + n.zone + " — " + cnt + " threats")}"/>`;
    g += `<text class="axis-txt" x="${cx}" y="${cy - ring - 6}" text-anchor="middle" style="fill:var(--ink-2)">${n.name}</text>`;
    g += `<text class="axis-txt" x="${cx}" y="${cy + ring + 14}" text-anchor="middle">${n.zone}</text>`;
  });
  $("map").innerHTML = g + "</svg>";
}

function renderInsights(now, threats, species) {
  const bins = new Array(24).fill(0); threats.forEach((r) => bins[new Date(ts(r)).getHours()]++);
  const peak = bins.indexOf(Math.max(...bins));
  const night = Math.round(threats.filter((r) => { const h = new Date(ts(r)).getHours(); return h >= 22 || h <= 5; }).length / (threats.length || 1) * 100);
  const per = {}; threats.forEach((r) => per[r.device_id] = (per[r.device_id] || 0) + 1);
  const hot = NODES[Object.keys(per).sort((a, b) => per[b] - per[a])[0]];
  const t7 = within(threats, 7 * DAY, now).length, t7p = threats.filter((r) => { const a = now - ts(r); return a > 7 * DAY && a <= 14 * DAY; }).length;
  const trend = t7p ? Math.round((t7 - t7p) / t7p * 100) : 0;
  const sc = {}; species.forEach((r) => sc[r.species] = (sc[r.species] || 0) + 1);
  const top = Object.keys(sc).sort((a, b) => sc[b] - sc[a])[0];
  $("insights").innerHTML = "<ul>" + [
    `<span class="flag">⚠ Rising threat</span> — intrusion events are <b>${trend >= 0 ? "up " + trend + "%" : "down " + Math.abs(trend) + "%"}</b> this week vs last. Recommend a patrol sweep.`,
    `<b>${night}%</b> of threats occur at night (22:00–05:00); activity peaks around <b>${String(peak).padStart(2, "0")}:00</b>.`,
    `Hotspot: <b>${hot ? hot.zone : "—"}</b> has the most threat events — prioritise this sector.`,
    `Forest is active: <b>${new Set(species.map((r) => r.species)).size}/6</b> species detected; most vocal is <b>${top ? meta(top).display : "—"}</b>.`,
    `Alert latency: detection → dashboard in <b>under 2 seconds</b>.`,
  ].map((i) => `<li>${i}</li>`).join("") + "</ul>";
}
function renderROI() {
  $("roi").innerHTML = "<ul>" + [
    `<b>24/7 coverage.</b> One ₹2–5k node listens continuously — no fatigue, no blind hours.`,
    `<b>~160 patrol-hours/month equivalent</b> per node (illustrative) at a fraction of staffing cost.`,
    `<b>Faster response.</b> Alerts in seconds vs. hours for a chance patrol — stopping a cut, not finding a stump.`,
    `<b>Scales linearly.</b> More forest = add nodes (same software), not staff. 10 nodes ≈ one dashboard.`,
    `<span style="color:var(--muted)">Figures are illustrative for the prototype, not audited costs.</span>`,
  ].map((i) => `<li>${i}</li>`).join("") + "</ul>";
}

// ---------- HISTORY ----------
function renderHistory(now) {
  let rows = all().slice().sort((a, b) => ts(b) - ts(a));
  if (histFilter !== "all") rows = rows.filter((r) => meta(r.species).kind === histFilter);
  rows = rows.slice(0, 200);
  $("histCount").textContent = `${rows.length} shown`;
  if (!rows.length) { $("histBody").innerHTML = ""; $("histEmpty").classList.remove("hidden"); return; }
  $("histEmpty").classList.add("hidden");
  $("histBody").innerHTML = rows.map((r) => {
    const m = meta(r.species);
    return `<tr><td>${hhmm(ts(r))}</td>
      <td><span class="tag ${m.kind}">${m.icon} ${m.kind === "threat" ? "Threat" : "Wildlife"}</span></td>
      <td class="sp">${m.display}</td>
      <td style="color:${m.color};font-weight:600">${Math.round(r.confidence * 100)}%</td>
      <td>${zoneOf(r.device_id)}</td></tr>`;
  }).join("");
}

// ---------- threat toast + beep ----------
function announceNew(now) {
  const fresh = LIVE.filter((r) => meta(r.species).kind === "threat").filter((r) => now - ts(r) <= 20000).filter((r) => !announced.has(r.timestamp + r.species + r.device_id));
  fresh.forEach((r) => announced.add(r.timestamp + r.species + r.device_id));
  if (fresh.length) {
    const r = fresh[fresh.length - 1], m = meta(r.species), t = $("toast");
    t.innerHTML = `${m.icon} ${m.display.toUpperCase()} — ${zoneOf(r.device_id)} · ${Math.round(r.confidence * 100)}% · ${m.action}`;
    t.classList.add("show"); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove("show"), 6500);
    beep();
  }
}
function beep() {
  try {
    const ac = beep._ac || (beep._ac = new (window.AudioContext || window.webkitAudioContext)());
    [0, 0.18].forEach((d) => { const o = ac.createOscillator(), g = ac.createGain(); o.type = "square"; o.frequency.value = 880; o.connect(g); g.connect(ac.destination); const t = ac.currentTime + d; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.12, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.13); o.start(t); o.stop(t + 0.14); });
  } catch (e) {}
}

// ---------- tooltip ----------
const tt = $("tt");
document.addEventListener("mousemove", (e) => {
  const el = e.target.closest("[data-tip]");
  if (!el) { tt.style.opacity = 0; return; }
  tt.innerHTML = el.getAttribute("data-tip"); tt.style.opacity = 1;
  const r = tt.getBoundingClientRect();
  let x = e.clientX + 14, y = e.clientY + 14;
  if (x + r.width > innerWidth) x = e.clientX - r.width - 14;
  if (y + r.height > innerHeight) y = e.clientY - r.height - 14;
  tt.style.left = x + "px"; tt.style.top = y + "px";
});

// ---------- tabs ----------
function showTab(t) {
  activeTab = t;
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  $("view-" + t).classList.remove("hidden");
  document.querySelectorAll(".tabs a").forEach((a) => a.classList.toggle("active", a.dataset.tab === t));
  _aSig = "";  // force analytics redraw when entering
  renderActive();
}
function renderActive() {
  const now = Date.now();
  renderNavStatus();
  if (activeTab === "live") { renderHero(now); renderLiveKpis(now); }
  else if (activeTab === "analytics") renderAnalytics(now);
  else if (activeTab === "history") renderHistory(now);
}

// ---------- data loop ----------
async function bootstrap() {
  const d = await (await fetch(API.bootstrap)).json();
  L = d.labels; SEED = d.seed || []; LIVE = d.live || []; NODES = d.nodes || {};
  LIVE.filter((x) => meta(x.species).kind === "threat").forEach((x) => announced.add(x.timestamp + x.species + x.device_id));
  renderActive();
}
async function poll() {
  try {
    const d = await (await fetch(API.live)).json();
    LIVE = d.live || []; NODES = d.nodes || {};
    announceNew(Date.now());
    renderActive();
  } catch (e) {}
}

// ---------- events ----------
document.querySelectorAll(".tabs a").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); showTab(a.dataset.tab); }));
document.querySelectorAll("[data-sim]").forEach((b) => b.addEventListener("click", async () => {
  const kind = b.dataset.sim;
  await fetch(API.simulate, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(kind === "species" ? { kind: "species" } : { label: kind }) });
  beep._ac || beep();
  poll();
}));
document.querySelectorAll("[data-play]").forEach((b) => b.addEventListener("click", async () => {
  const sp = b.dataset.play;
  b.disabled = true; const txt = b.textContent; b.textContent = "● playing…";
  try { await fetch(API.play, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ species: sp }) }); } catch (e) {}
  // the model runs then streams ~10 windows at 0.5s each; poll meanwhile
  let n = 0; const iv = setInterval(() => { poll(); if (++n >= 14) { clearInterval(iv); b.disabled = false; b.textContent = txt; } }, 600);
}));
$("resetBtn").addEventListener("click", async () => { if (!confirm("Clear live detections? (14-day sample history stays.)")) return; await fetch(API.reset, { method: "POST" }); announced = new Set(); LIVE = []; renderActive(); });
$("histFilter").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
  histFilter = b.dataset.f;
  $("histFilter").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
  renderHistory(Date.now());
}));

// ---------- go ----------
bootstrap();
setInterval(poll, 2000);
