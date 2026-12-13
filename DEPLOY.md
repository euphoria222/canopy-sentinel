# Deploying the Forest Command dashboard (Render)

The dashboard (`app/server.py`) is a tiny standard-library Python web server. It
keeps a live feed of detections that your laptop node POSTs to `/ingest`. That
needs a **long-running host** (not serverless), so we use **Render** — free, no
credit card.

> The heavy ML detector still runs on your **laptop** (it needs the mic + models).
> Hosting only moves the **dashboard** so anyone can watch it from a link, and the
> laptop node posts detections to the public URL instead of `localhost`.

## One time: push the code to GitHub

A repo and first commit are already created locally (big folders like `venv/` and
`training_output/` are excluded via `.gitignore`). Publish it:

```bash
gh repo create canopy-sentinel --public --source . --push
```

(If `gh` isn't logged in yet, run `gh auth login` first and follow the prompts.)

## Deploy on Render

1. Go to **https://render.com** and sign in with your GitHub account.
2. **New +** → **Blueprint** → pick the `canopy-sentinel` repo.
   Render reads `render.yaml`, creates the web service, and builds it (~1 min).
3. When it's live you get a URL like `https://canopy-sentinel.onrender.com`.

That URL is your shareable dashboard. The built-in **Play real recording / Play
real threat** buttons work on it (demo mode). Analytics/History show the seeded
sample data.

## Point your laptop node at the hosted dashboard

Instead of `http://localhost:8008`, pass the Render URL:

```bash
cd "/Users/paritachettiyar/data collection/polo-forest-ai" && PYTHON=venv/bin/python3 ./node/run_node.sh https://canopy-sentinel.onrender.com node-01 1
```

Now play a sound on your laptop and it shows up live on the public dashboard for
anyone watching the link.

### Notes
- **Free tier sleeps** after ~15 min idle; the first hit then takes ~50 s to wake.
  For a live demo, open the URL a minute before you start so it's warm.
- The live feed resets whenever Render restarts/redeploys the service (it's kept
  in a file on the instance, not a database) — fine for a demo.
