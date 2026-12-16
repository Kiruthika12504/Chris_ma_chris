# Chris Ma Chris

A secret gift exchange for teams (Chris Mom / Chris Child). The organiser creates a game with a private PIN and shares an invite link; colleagues join with their name and gift hints; the server draws names so nobody gets themselves; each person opens only their own card; the organiser reveals everything on the last day.

## How it is built
- `public/index.html`: the whole page (design, animations, client logic).
- `netlify/functions/api.mjs`: the API on Netlify Functions, at `/api/*`.
- `netlify/lib/core.mjs`: game rules, draw and access checks. Data lives in Netlify Blobs.
- `tests/run.mjs`: API unit tests plus end-to-end runs of the real page for teams of 3, 10 and 30.

## Good to know
- The organiser can close joining, remove people (one or several), and remove a fake even after the draw: only the person who drew them gets a new match.
- Names must be unique within a game. One network can add at most 60 new names in 10 minutes.
- Open pages check for news every 5 seconds while things change, slowing to every 5 minutes when quiet, to save Netlify credits.
- Every push to `main` publishes the site and uses 15 Netlify credits, so group changes together.

## Commands
```
npm install
npm test
```

Netlify runs `npm test` on every deploy (see `netlify.toml`), so a version with failing tests is never published.
