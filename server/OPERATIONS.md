# Bloodlet operator guide

**Experimental publisher:** Blood 0.0.23 marks its cryptography and TLS
implementations as unaudited and unsuitable for production. The native
publisher uses them for Argon2id, SHA-256 and HTTPS requests carrying the
operator token. The Worker verifies passwords independently. Linux and
Android listeners use their platforms' TLS implementations.

## Cloudflare installation

1. Use a private working copy for [station configuration](#configuration).
   The example stations are for local playback. Keep your library, playlists,
   account settings, environment files and backups outside public Git history.
2. Copy `wrangler.example.jsonc` to `wrangler.jsonc` and replace the example
   Worker names, bucket names and production domain. Git ignores the local
   copy. Both environments use `PRIVATE_ONLY` by default, which rejects
   public stations. Keep R2 private even if you enable public stations.
3. [Build and publish](#build-and-publish) with a separate operator token
   per environment. Check `.local/publisher status` and take a
   [backup](#recovery-and-backups) before changing an existing deployment.

## Checking a player rollout

The Durable Object serves the listener HTML, scripts and Wasm after checking
access. Cloudflare's [default update strategy](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)
can keep its previous code active for up to five minutes after Wrangler
reports 100% deployment. `/health` and the catalog revision do not identify
the player build. Keep the default deferral to avoid forcing active streams
to reconnect early.

For an isolated staging deployment using `preflight()` from `station.blood`,
set `BLOODLET_STAGING_ORIGIN` to its HTTPS origin without a trailing slash.
Supply `STAGING_LISTENER` and `STAGING_MONITOR` through the test environment.
Keep the deployed build locally. Run `node --test tests/deployed-player.mjs`
to check authenticated markup and asset bytes without starting a stream.
`tests/console.mjs` checks independent console login. `tests/cloudflare.mjs`
requires the two silent 48 kHz stereo test files at 320 and 192 kbps.
Run it on a dedicated test instance: it opens and disconnects sessions.

If only a signed-in browser is available, check a fresh station page and
its loaded assets in that browser. Existing tabs retain the loaded player
as they browse; refresh once after the rollout when ready to rejoin.

## Browser playback and BRP publication

The player at `/play/{id}` automatically tries BRP/1 on supported devices.
It uses native MP3 if the station or browser lacks support, or BRP fails
to start or recover. An access denial or administrative disconnect stops
playback. **Open in player** continues to give MP3 URLs and
M3U playlists. WebCodecs and Web Audio decode stereo Opus at 48 kHz,
160 kbps. Music responses are private and marked `no-store`. The browser
keeps up to about eight seconds of scheduled audio in RAM. It starts at the
live position and refills when five seconds remain, rather than waiting for
a full buffer before starting. If the music connection drops before headers,
the browser may retry once within the original timeout on the same session.

For regular file stations set `brp: true` in Blood to encode companions
from the indexed MP3 frames during local publication. Install FFmpeg with
libopus and libsoxr on the publisher. The setting defaults to false.
The Worker verifies all companions before switching catalogs. Adding
only companions or covers preserves the station clock.

## Artwork and history

The publisher extracts embedded covers and checks for adjacent artwork.
Review the tags and images in your source files before publication. Station
listeners can see those images and the title, album and artist metadata.

Select the cover to enlarge it. The player samples its color locally.
Missing covers use a record sleeve with the available album and artist.
The player shows the next three scheduled tracks and up to three recently
played tracks, with times in the listener's time zone. The lists update at
track boundaries and when the rotation changes. Playback stays live.

## Waveforms

The offline BRP publisher measures the recording's RMS level in 144
equal time windows. Current-track JSON includes `waveform`, 144 normalized bytes in
base64. Upcoming and recent entries omit it. Stations without waveform
data use a time scale. The indicator follows live time and cannot seek.

## Changing credentials

Visit `/admin` in a browser. Sign in with an operator account, then use
**Accounts → Edit login**. Choose a unique username (no colon, control
characters or leading/trailing whitespace). Leave both password fields
empty to keep the current password. Saving disconnects that account's
streams and console sessions. Editing your own login requires signing in
again. The original Blood ID stays attached to grants and disabled status.

Browser administration uses an eight-hour Secure, HttpOnly, SameSite=Strict
cookie scoped to `/admin`. The console ignores cached listener Basic Auth.
Sign out to revoke the session. A publication also ends console sessions.
The standalone `/api/admin/` endpoints still use Basic Auth; editing a
login requires the console session and `manage`. SQLite stores login
overrides as names, salts and Argon2id hashes. Operator snapshots include
them; restoring an earlier snapshot restores its credentials. Take a new
backup after changing logins. A catalog rollback keeps current overrides
for retained accounts.

## Configuration

The trusted source of station, account and role configuration is `station.blood`.
Keep secrets in the publisher environment. Replace the **body of `radio()`**
with a `Radio` value such as:

```blood
Radio {
    stations: [
        Station {
            id: "archive", name: "Archive", epoch_ms: 1_767_225_600_000,
            directory: "/music/archive", rotation: "album", seed: 42,
            fallback: "/music/standby.mp3", limit: 20,
        },
        Station {
            id: "requests", name: "Requests", epoch_ms: 1_767_225_600_000,
            playlist: "/music/requests.m3u8", rotation: "shuffle", seed: 9,
        },
    ],
    users: [
        User { name: "friend", secret: "RADIO_FRIEND", groups: ["friends"], limit: 2 },
        User { name: "owner", secret: "RADIO_OWNER" },
    ],
    roles: [
        Role { name: "listener", permissions: ["listen"] },
        Role { name: "operator", permissions: ["monitor", "manage", "disconnect"] },
    ],
    grants: [
        Grant { group: "friends", role: "listener", stations: ["archive", "requests"] },
        Grant { user: "owner", role: "operator", server: true },
        Grant { user: "owner", role: "listener", stations: ["archive"] },
    ],
    limit: 30,
}
```

1. `files` preserves explicit order, `directory` walks regular MP3 files
   recursively in lexical order, `playlist` accepts local M3U, M3U8 and PLS
   track lists. Playlist paths resolve relative to the list. Other paths
   resolve from the project root. URLs and HLS are rejected. The optional
   fallback is one compatible MP3. Embedded JPEG, PNG or WebP covers take
   precedence over adjacent cover/folder images and `artwork` on the station.
2. `sequential`, `shuffle` and `album` use a past Unix epoch in milliseconds.
   The last two use a deterministic permutation per cycle. Album order uses
   album artist or artist, album name, disc number, then track number.
   Tracks without album names form single-track groups. Default history: 100;
   configurable from 1 to 1000. Timing in the API is Unix time in 48 kHz ticks.
3. Use lowercase letters, digits and hyphens in IDs, beginning with a
   letter. `listed: false` removes a station from discovery. `public`
   permits anonymous use, `authenticated` accepts any active account,
   `restricted` requires `listen`. Direct and group grants add together.
   Server-level permissions apply across stations. The console requires
   `monitor` at server scope. `manage` controls accounts and recovery,
   `disconnect` controls sessions. Add `listen` separately for private audio.
4. Bootstrap accounts by setting each named password variable in the
   publisher's environment. Publish again to rotate bootstrap passwords, change
   groups, assign roles or remove accounts. Passwords never enter the
   catalog. Private releases contain salted Argon2id hashes (19 MiB, two
   passes, one lane). Keep release objects, backups and local state private.
   The coordinator caches a successful keyed credential check for 60 seconds,
   checks current policy on each request and invalidates the cache on change.
   `failures_per_minute` defaults to 8 per account; unknown names share a
   bucket. Failed-login counters are in memory. Use Cloudflare rate limiting
   as additional protection before opening a public origin.
5. Limits apply to concurrent MP3 and BRP tune-ins together. Server, station and user
   `limit` values default to 0 (unlimited). Metadata and artwork are free
   of session charges. `burst_seconds`, `lag_seconds` and `stall_seconds`
   default to 3, 30 and 15. A stall is observable only when the runtime stops
   requesting output. A client can finish bytes already sent after revocation.
   A BRP session is released on close, revocation or 35 seconds without a probe.

## Build and publish

For a deployed server, build the standalone operator from `server/` using
Blood 0.0.23. Install ffprobe and FFmpeg with libopus and libsoxr.
The operator needs no Node.js installation. Set the account variables named
in your private `radio()` configuration before validation.

```sh
mkdir -p .local
blood pkg fetch
blood build --release -o .local/publisher
.local/publisher validate
```

Validation uses existing files. For the bundled demo, run the local runner
once to prepare those files. Only the loopback runner supplies test
rotations and demo data over stdin. Remote publication uses `radio()`
compiled into the executable. Treat that executable as private.

1. To build the Worker too, install the dependencies in [README.md](README.md)
   and run `npm run build`. This also builds the operator. The first build
   fetches the locked official Blood `ui.web` package.
   `.local/publisher validate` reads and validates the sources offline.
   Validation includes frame structure and source format. BRP stations also
   exercise offline encoding. No audio encoder runs in the Worker.
2. `npm run package:worker` dry-runs staging and production builds using the
   example bindings. Review your local `wrangler.jsonc` before deploying.
   The default target is staging; `--env production` selects production.
   Each deployment has its own SQLite Durable Object.
3. Create the private staging bucket with `npx wrangler r2 bucket create`
   followed by the name configured in `wrangler.jsonc`. Run
   `npx wrangler deploy --env=""` and provision a high-entropy secret with
   `npx wrangler secret put PUBLISH_TOKEN --env=""` via its interactive prompt.
   Use a separate production secret, bucket and environment. Keep public R2
   access disabled. The operator endpoints remain closed without the secret.
   Enforce HTTPS at the edge; never put credentials in URLs. Use a paid plan
   and confirm CPU, storage and subrequest budgets before a real broadcast.
4. Set `BLOODLET_ORIGIN` to the Worker HTTPS origin without a trailing slash,
   `BLOODLET_PUBLISH_TOKEN` to the matching secret (at least 32 characters)
   and the configured password variables. For loopback, set the token before
   starting the runner and use `http://127.0.0.1:8787`. Use fresh secrets per
   environment. `.local/publisher publish` accepts non-demo stations only.
   `.local/publisher status` reports the active revision and station health.
   The operator reads the bearer token from its environment. Blood's HTTP
   client verifies HTTPS peers against system roots and refuses redirects.
   The target needs IPv4 and TLS 1.3; plain HTTP is limited to loopback.
   The codec processes receive no account variables. Allow scratch space
   under `.local/` for media preparation.
5. Publishing uses immutable SHA-256 object names. It checks uploaded objects,
   stores indexes separately, validates references and mirrors the fallback
   into the Durable Object before activating the revision. A failed candidate
   leaves the active configuration intact. Rebuild the publisher after a
   Blood edit. Publishing audio and policy requires no Worker deployment.
   Changed rotations start after the last committed track. Unchanged stations
   keep their clocks. Policy changes take effect immediately.

## Optional BRP playback diagnostics

Off by default, independent of aggregate `analytics`. Before enabling for real
listeners, agree on collection, retention and access. Set `BRP_DIAGNOSTICS`
to the boolean `true` in the intended environment's Worker `vars` only.
This requires a Worker deployment, not a catalog change. A client must also
send `X-Bloodlet-Trace` (16 lowercase hex digits, freshly random per attempt)
on the control upgrade and each music request. Missing or malformed values
never affect playback. This untrusted label is not a credential. Never derive
it from an account, device or session. A retry uses a new label: use the
client report to identify related attempts, not timing alone.

The existing publish-token gate protects `GET /internal/brp-diagnostics`.
Use the matching operator environment above; never put the token in a URL,
command-line argument or report. For example, inspect just one attempt on
an authorized terminal with shell tracing off (Bash, curl and jq):

```sh
trace=0123456789abcdef  # replace with the report's attempt label
printf 'Authorization: Bearer %s\n' "$BLOODLET_PUBLISH_TOKEN" |
  curl --proto '=https' -fsS -H @- "$BLOODLET_ORIGIN/internal/brp-diagnostics" |
  jq --arg trace "$trace" '.[] | select(.trace == $trace)'
```

The private, no-store JSON array covers **all** tagged attempts on the
coordinator. Keep any approved export outside Git, separate from credentials.
Every row contains only `trace`, `at` (Unix ms at completion), `event`, `code`,
`bytes` (Opus payload prepared), `elapsed` (music processing including R2, ms)
and `idle` (ms from previous matched read completion to this read start;
zero when unavailable). No addresses, station or song details, audio, user
identifiers, session values or error text. Interpret rows as follows:

1. `control`: HTTP result, including 101 for upgrade and 429 for capacity.
   Authentication and routing failures before admission aren't recorded.
2. `music`: admission failures or, for a matching control trace, response
   status. Look for 409 (revision change), 416 (outside timing window), 502
   (storage or payload failure). Ordinary successes are sampled on the first
   read and after 30 seconds; errors, processing ≥500 ms or idle ≥5 seconds
   bypass sampling. A 200 proves response preparation, not receipt or playback.
3. `close`: server-side classification, 1000 peer close, 4000 socket error
   or idle timeout, 4001 protocol/send failure, 4002 rotation, 4003 aborted.

Private coordinator SQLite retains up to 16,384 fixed-field rows (under 10 MB
of record data) for seven days, outside application backups. Reads exclude
expired rows; a Durable Object alarm prunes them even after capture is disabled.
Platform recovery retention may differ. Capture is best effort, capped at 240
writes per minute per coordinator instance; gaps alone do not prove an outage.
`DELETE /internal/brp-diagnostics` with the same operator authorization clears
**all** records, even with collection disabled. Disable collection separately
by removing the variable or setting it to `false` (GET then returns 404).

## Listener and admin HTTP API

Use Basic Auth over HTTPS for protected paths. Missing or invalid credentials
return 401, missing permission returns 403, and throttled sign-ins or full
stations return 429. Use `X-Bloodlet: admin` on mutations. The browser
console makes same-origin requests. Avoid cross-origin management.

| Method and path | Result |
| --- | --- |
| `GET /`, `/login`, `/play/{id}` | Directory, sign-in challenge, player |
| `GET /{id}`, `/{id}.mp3` | Continuous audio; send `Icy-MetaData: 1` for interleaved titles |
| `GET /{id}.m3u`, `/{id}.mp3.m3u` | Playlist for the corresponding stream |
| `GET /brp/1/{id}/join` | With `X-Bloodlet: brp`, get a single-use browser upgrade ticket valid for 15 seconds |
| `WSS /brp/1/{id}/control` | Clock probes, session ID and current revision. Browser offers subprotocols `brp1` and `ticket.{ticket}` on the same origin |
| `GET /brp/1/{id}/music?at=…&rev=…&count=…&warm=…` | Basic Auth plus `BRP-Session` from the open socket; 1–150 packets (at least 9 requested for a warm start), `BRP-Cue` and raw Opus |
| `GET /api/me`, `/api/stations`, `/api/stations/{id}` | Current account capabilities, visible stations, station info |
| `GET /api/stations/{id}/now`, `/now?schedule=1`, `/history?limit=20`, `/events`, `/art/{track}` | Station metadata, upcoming and recent plays, history, SSE and private revalidated artwork |
| `GET /health`, `/ready` | Process health and readiness of at least one rotation |
| `GET /admin` | Console for station health, connected listeners and account controls |
| `GET /api/admin/stats`, `/api/admin/stats/stations` | Totals, active count, trailing ten-second bandwidth and station health |
| `GET /api/admin/sessions`, `/api/admin/users` | Current sessions or account status, subject to permissions |
| `DELETE /api/admin/sessions/{id}` | Disconnect one listener |
| `POST /api/admin/users/{name}/disable` or `/enable` | Revoke access and disconnect, or re-enable an account |
| `POST /api/admin/stations/{id}/retry` | Recheck unavailable recordings and schedule recovery |

`analytics: false` suppresses aggregate counters. Operational sessions still
exist for enforcement. Counters track bytes passed to the response stream;
they cannot measure playback at the speaker. Totals checkpoint at tune-in,
disconnect and roughly every ten seconds of delivery. The most recent
uncheckpointed bytes and in-memory bandwidth window can be lost on restart.

## Recovery and backups

One Durable Object coordinates admission, disconnects, recovery and
activation. It persists account policy, timelines, previous plays and
catalogs in SQLite. An interruption discards active sessions. Reconnect
to resume at current station time. Unavailable audio or indexes trigger
a brief retry and shared exclusion. The console reports degraded, fallback
or offline status. Restore missing objects or reindex corrupt sources, then
retry. Recovered primary audio takes over at a track boundary.

1. `.local/publisher backup /private/path/radio.backup` creates a new
   mode-0600 file containing the compiled configuration, password hashes,
   aggregate counters, timeline state and media references. Archive the
   trusted Blood source separately. Keep backups encrypted and outside Git.
2. Back up the private R2 `mp3/`, `opus/`, `index/` and `art/` objects separately,
   retaining checksums and keys. Include old objects referenced by retained
   history. Do not delete unreferenced objects until rollback and backup
   retention requirements are settled.
3. Restore the private objects to the destination with their SHA-256
   checksums. Run `.local/publisher restore /private/path/radio.backup`.
   Preserve the backup bytes: the operator checks each catalog and release
   against its original digest before uploading anything.
   The tool republishes the catalogs and policy and verifies referenced
   objects before activation. Restore replaces policy and disabled accounts
   with those in the backup. Review access after restoring.
4. `.local/publisher rollback` restores the previous active snapshot,
   including its policy and disabled accounts. It preserves current login
   edits for surviving accounts and keeps cumulative counters. Check
   `status` and confirm audio and permissions.

## Release checks

The tests run locally in workerd with Miniflare and Chromium. Dry runs
check bundling only. Test live Cloudflare limits, bandwidth, session length,
backpressure and failure recovery in staging. One coordinator handles all
streams and password checks. Measure fan-out and memory before planning
capacity. Large publications are subject to Worker request sizes, per-request
R2 operations and Durable Object storage limits. The publisher currently
holds one source file in memory and sends each object in one HTTP request.
