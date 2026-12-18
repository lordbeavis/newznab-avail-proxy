# Newznab Avail Filter

A small Newznab proxy that merges several usenet indexers (e.g. NZBgeek +
Usenet Crawler) into one Newznab feed, and drops releases that
[AvailNZB](https://snzb.stream) reports as unavailable for your configured
Usenet provider.

It is meant to sit in front of your existing indexers and be registered in
[Prowlarr](https://github.com/Prowlarr/Prowlarr) as a single custom Newznab
indexer (which then syncs to Sonarr/Radarr), so community availability
verdicts filter search results before anything is grabbed. A launch like the
2026-12-17 uncached-torrent incident is exactly what this is meant to ride
out with zero code changes in the *arrs themselves.

## How it works

- Merges results from every configured upstream Newznab indexer, deduped by
  GUID, newest first (like a normal indexer would return).
- For the first N results (default 40), checks AvailNZB
  (`GET /api/v1/status/url?url=<nzb-link>&provider=<your-provider-host>`)
  with a small concurrency pool. Verdicts are cached on disk
  (known-bad 7 days, unknown 1 day).
- Drops a release only on a *positive* bad verdict for your provider
  (AvailNZB `available: false` with a non-empty summary/Warden verdict).
  Unknown, erroring, or unconfigured AvailNZB = fail-open: the release is
  kept, exactly as the direct indexer would have returned it.
- Caps/search/movie-search/tv-search are served in the usual Newznab/Torznab
  XML shape, including `torznab:attr` metadata passthrough.

Limitations, honestly:

- AvailNZB coverage starts at zero and grows from community reports — a
  release nobody has reported has no verdict and always passes. Warden
  takedown fingerprints are the other source of verdicts.
- Checks send the NZB download URL to AvailNZB. Reporting play/download
  outcomes back is optional and not done by this proxy (clients such as our
  Phase-B grabber do that separately). Treat the AvailNZB key as opt-in
  local config, like any indexer key.

## Management GUI

Open `http://<host>:9338/ui`. On first run (no admin account yet) a setup
wizard appears: create the admin username/password (stored scrypt-hashed in
`config.json`), then generate the proxy API key there and copy it into
Prowlarr/Sonarr/Radarr. After that the GUI asks for admin login (session
cookie, 7 days, in-memory — a restart logs you out). The proxy API key does not
grant admin access - admin login uses only the admin
username/password. Rotating the key in the GUI immediately invalidates
the old one for searches. The main GUI also has a
Proxy API key panel like Sonarr/Radarr's: masked field with Show/Hide,
Copy, and Regenerate (with confirmation). From there
you can:

- add/remove/replace upstream indexers (name, base URL, API key) — changes
  apply immediately and persist to `config.json` (mode 600),
- set the AvailNZB provider hostname, API key, and max checks per search,
- run a test search.

Admin endpoints require the proxy API key (`x-admin-key` header or
`?apikey=`); search/caps require the same key as `?apikey=` (this is the
key you give Prowlarr/Sonarr/Radarr).

### Presets and daily limits

The Add upstream form has a preset dropdown (NZBgeek, Usenet Crawler,
DogNZB, NZBFinder, DrunkenSlug, NZBPlanet, GingaDADDY, NZBsRus — names and
base URLs taken from Prowlarr's indexer definitions and verified against
their live caps endpoints) plus a Custom option where you type the name and
base URL yourself. Selecting a preset fills name + base URL; you only add
the API key.

Per-upstream daily limits work like Prowlarr's: set queries/day and
grabs/day per indexer (0 = unlimited), with settings-level defaults for new
indexers. Query counts increment on every search the proxy fans out;
grab counts increment when a rewritten grab link is fetched (enclosure
URLs are rewritten through the proxy's `/get` endpoint so grab limits are
actually enforceable — turn it off in settings if you prefer direct links).
Counters persist to `usage.json` and reset at UTC midnight; the GUI shows
today's usage per indexer and can reset it.

## Quick start (Docker)

```bash
mkdir newznab-avail-proxy && cd newznab-avail-proxy
cp config.example.env env   # fill in keys (see below)
docker run -d --name newznab-avail-proxy --network host \
  --env-file ./env -v "$PWD":/app node:22-alpine node /app/server.js
```

No npm dependencies — plain Node 18+ `fetch`.

### Upstreams

Set `UPSTREAMS` as comma-separated `name|baseUrl|apiKey` triples, e.g.:

```
UPSTREAMS=NZBgeek|https://api.nzbgeek.info/api|YOUR_NZBGeek_KEY,Usenet Crawler|https://www.usenet-crawler.com/api|YOUR_UC_KEY
```

Or just add them in the GUI after first start (config file then wins over
env on later restarts).

### AvailNZB key

Roll a free anonymous key:

```bash
curl -X POST https://snzb.stream/api/v1/keys/roll_key \
  -H 'Content-Type: application/json' -d '{"name":"my-proxy"}'
```

Put the returned token in `AVAILNZB_KEY` and your enabled provider’s
hostname in `AVAIL_PROVIDER` (e.g. `news.frugalusenet.com`). Leave the key
empty to run as a plain merging proxy with no filtering.

## Registering in Prowlarr (then Sonarr/Radarr)

1. In Prowlarr: **Indexers → + → Torznab** (or Newznab), name it e.g.
   “Usenet Avail Filter”, set Base URL to `http://<host>:9338` (apiPath
   `/api`), API Key = the proxy `API_KEY` from your env, categories
   2000s + 5000s (the proxy serves both).
2. Let Prowlarr sync it to Sonarr/Radarr (full sync), then disable the
   direct NZBgeek/Usenet Crawler indexers *for those apps* (uncheck the
   apps on those indexers in Prowlarr, or set them to not sync) — otherwise
   the *arrs can still grab the same releases unfiltered straight from the
   direct indexers.
3. Keep the proxy’s own priority in the usenet range (25); torrent/Cached
   indexers are a separate protocol/client and are not affected.

Downloading still goes through your existing download client
(SABnzbd/nzbget) in each *arr — the proxy only shapes search results.

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `9338` | Listen port |
| `API_KEY` | — | Key Sonarr/Radarr/Prowlarr must present |
| `AVAILNZB_KEY` | — | AvailNZB token (empty = filtering off) |
| `AVAIL_PROVIDER` | `news.frugalusenet.com` | Provider hostname verdicts are scoped to |
| `AVAIL_MAX_CHECK` | `40` | Max candidates checked per search |
| `UPSTREAMS` | — | `name\|base\|key` triples, comma-separated |
| `CACHE_FILE` | `/app/cache-store.json` | Verdict cache path |
| `CONFIG_FILE` | `/app/config.json` | GUI-persisted config path |

## Why not a plugin in the media server?

Ether (and similar servers) resolve releases internally; their plugin APIs
expose content/sources/hints, but not a usenet-availability pre-check hook
in candidate ranking. A Newznab proxy is the integration point those apps
already support today, with zero changes to Sonarr/Radarr/Prowlarr beyond
indexer registration. A native resolver hook (the equivalent of Ether’s
`debrid_cache_hints`, but for usenet availability + outcome reporting) would
be the cleaner long-term shape — this proxy exists to prove the filtering
value until then.

## License

MIT — see `LICENSE`.
