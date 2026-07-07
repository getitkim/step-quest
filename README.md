# Step Quest

A phone-first PWA StairMaster workout checkpoint tracker. 30 minutes, six
5-minute segments, cumulative flight totals in, per-segment splits out. Bright
8-bit NES daytime theme. Vanilla HTML/CSS/JS — no frameworks, no build step.

## Run locally

```
cd /Users/kim/Projects/step-quest
python3 -m http.server 4179
```

Then open `http://localhost:4179/` in a browser (use your phone on the same
Wi-Fi and your computer's LAN IP to test the install/PWA/wake-lock behavior
on an actual iPhone, since some features like Wake Lock only fully behave
over HTTPS or localhost).

## Deploy

Push this folder to the `getitkim/step-quest` GitHub repo (GitHub Pages
serves it at `https://getitkim.github.io/step-quest/`). Before every deploy,
**bump the `CACHE` version string at the top of `sw.js`** (e.g. `step-quest-v1`
→ `step-quest-v2`), or the service worker will keep serving stale cached
files to your phone instead of picking up your changes.

## Notes / decisions

- All data lives in `localStorage` under `kimhq.stairmaster.v1`; an
  in-progress workout is drafted separately under
  `kimhq.stairmaster.draft.v1` and only cleared when you log the workout (or
  call the `window.__stepQuestQuit()` escape hatch from the console). Simply
  navigating home mid-workout does NOT discard your progress — a RESUME
  button appears on the home screen instead.
- `CHECKPOINTS = 6` is a single constant at the top of `app.js` — bump it if
  the workout structure ever changes and all labels/defaults follow.
- The countdown is timestamp-based (`Date.now() - startedAt`), so it stays
  accurate even if the phone locks or the tab is backgrounded; it also
  requests a Screen Wake Lock while a segment is running.
- `icon-180.png` is referenced by the manifest and as the apple-touch-icon
  but is not included here — generate a 180x180 PNG from `icon.svg` and drop
  it in this folder before deploying (e.g. via any SVG-to-PNG tool, or
  `rsvg-convert -w 180 -h 180 icon.svg -o icon-180.png`).
- No accounts, no settings screen, no network calls other than the Google
  Font — everything else works fully offline once cached.
