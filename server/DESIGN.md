# Bloodlet design decisions

**Bloodlet v0.1.0 runs on Cloudflare Workers with recorded BRP/1 and continuous MP3.**
The [implementation plan](PLAN.md) describes private R2 storage. Earlier
notes use “v1” as the name of the first design milestone. The published
software version is v0.1.0; BRP/1 is the protocol version.

Start with the [protocol experiments](../brp/lab/README.md),
[v1 scope](#v1-scope), [first prototype](#first-prototype)
and [post-v1 priorities](#post-v1-priorities). The decisions below describe
the plan. Proposals and open questions remain separate.

## Accepted

| Date | Decision | Reason |
| --- | --- | --- |
| 2026-12-23 | Build **Bloodlet**, an internet radio server written in Blood. | Serve radio stations and explore Blood's suitability for streaming. |
| 2026-12-23 | Support **HTTP Basic Auth** for listeners. | A listener can open a protected stream in a compatible player such as VLC and enter credentials directly. |
| 2026-12-23 | Use **role-based access control (RBAC) with custom roles and groups**. | Delegate specific tasks on selected stations and manage access for several users at once. |
| 2026-12-23 | Set station access and directory visibility independently. Default to **restricted** and **listed**. | Let authorized listeners discover new stations without exposing them publicly. |
| 2026-12-23 | Apply the same listening rules to administrators. | Server management alone grants no playback rights. |
| 2026-12-23 | Support immediate revocation and per-user connection limits. Defer account expiration and temporary station links. | Keep control over active access while postponing time-limited permissions. |
| 2026-12-23 | Use Argon2id password hashes, configurable login throttling and HTTPS. Defer OAuth, LDAP and authentication webhooks. | Protect credentials while keeping the initial authentication setup local. |
| 2026-12-23 | Serve continuous MP3 at `/{id}` and `/{id}.mp3` and the web player at `/play/{id}`. | Keep radio presets stable and support players that use file extensions. |
| 2026-12-23 | Publish tracks from local directories, playlists and file lists to Worker-accessible storage. | Keep library preparation offline and reuse tracks across stations. |
| 2026-12-23 | Ship a shared station clock, three rotation modes, deterministic shuffle and uninterrupted playlist updates in v1. | Listeners can join a broadcast in progress even after downtime or a period with no listeners. |
| 2026-12-23 | Preserve existing MP3 frames and avoid runtime transcoding. | Keep FFmpeg out of the Worker. |
| 2026-12-23 | Use Blood as the sole configuration language. Drop TOML. | Express configuration rules in types, reuse functions for presets and catch mistakes before deployment. |
| 2026-12-23 | Use one track metadata model for player updates, artwork, now playing and station history. | Keep track information consistent across existing players and future protocols. |
| 2026-12-23 | Count playback sessions for listener limits and statistics. Bound buffering per connection. | Count each tune-in once and isolate slow listeners across Worker instances. |
| 2026-12-23 | Include station isolation, one fallback source per station, health reporting, atomic reloads and restart recovery in v1. | Keep working stations on air through source failures and configuration mistakes. |
| 2026-12-23 | Develop against the latest official Blood release. Check the [active toolchain](README.md#development) before implementation. | Keep up with changes to the compiler, language and standard library. |
| 2026-12-23 | Persist state across Worker instances. Ship basic operational statistics and defer historical analytics. | A Worker instance can disappear between requests. |
| 2026-12-23 | Make HTTP the primary API and ship the Blood WebAssembly player and admin console as Worker assets. | Keep the UI and API on one origin. |
| 2026-12-23 | Replace the native v1 deployment with Cloudflare Workers. Reconsider a native server after v1. | Focus on one platform for deployment, storage and testing. |
| 2026-12-23 | Limit v1 integrations to the HTTP API and SSE. Defer Prometheus. | Let external tools use the existing interfaces and reserve development time for playback and protocol research. |
| 2026-12-23 | Keep HLS out of scope. | Continuous MP3 covers the initial playback requirements. |
| 2026-12-23 | Design the future protocol for resource-constrained clients with no persistent audio cache. | Playback must work with little RAM, CPU and storage, even when tracks repeat. |
| 2026-12-23 | Research and agree on the protocol before building the application. | Resolve the highest-risk timing, audio and network questions first. |
| 2026-12-24 | Begin local implementation with the BRP/1 candidate 2 timeline and conventional MP3 compatibility. | Exercise both clients on one shared rotation before deciding how to publish paired recordings for production. |
| 2026-12-24 | Implement v1 locally with one SQLite Durable Object for the server and private R2 for immutable objects. | Serialize admission and revocation across Worker instances, keep aggregate counters and restore the timeline on replacement. Cloudflare capacity testing remains open. |
| 2026-12-24 | Keep an independent SQLite copy of each configured fallback and a bounded frame-index window per listener. | Continue backup playback during R2 failures and avoid loading all frame offsets with the catalog. |
| 2026-12-24 | Automatically choose recorded BRP/1 when supported and keep MP3 for fallback and external players. | Listeners can press play without choosing a protocol. |

### How role assignments work

Basic Auth identifies a user. Bloodlet checks the user's permissions for
the requested action and station.

1. Administrators can define a role by choosing a set of permissions.
2. A grant assigns a role to a user or group for selected stations or the
   server. Group members share the group's grants.
3. Add the permissions from all applicable grants. Roles do not inherit
   from one another, and there are no explicit deny rules. Removing one
   grant leaves permissions from other grants intact.

**Example:** The Friends group can listen to After Hours and Daybreak.
Alice belongs to Friends and also has a custom Curator role that lets her
edit After Hours's playlist. She can't edit Daybreak's playlist. Removing
her Curator grant ends her editing access while preserving both streams
through Friends.

### Station access and visibility

| Access | Who can listen |
| --- | --- |
| `public` | Anyone, including anonymous listeners. |
| `authenticated` | Any signed-in user. |
| `restricted` (default) | Users with listening permission through a direct or group grant. |

| Visibility | Where listeners can find the station |
| --- | --- |
| `listed` (default) | In the station directory, only if they can listen. |
| `unlisted` | By direct URL only. The station stays out of the directory even for authorized listeners. |

An ordinary station URL always uses the station's access rules. For example,
anyone with the URL can play an unlisted public station. For an unlisted
restricted station, even a server administrator needs permission to listen.

### Accounts and active connections

1. Store password hashes using Argon2id. Apply a configurable rate limit
   to failed sign-ins. Require HTTPS at Cloudflare's edge.
2. Allow unlimited concurrent connections by default. Operators can set a
   limit per user.
3. When access changes, recheck affected listeners immediately. Stop sending
   audio to anyone who has lost access.
   Keep playback running if another applicable grant still permits listening.
   A player may finish audio it has already buffered.

### After v1: account expiration and temporary share links

Allow optional account expiration and disconnect sessions that lose access
when the account expires.

A share link grants a guest playback access to one station until it expires.
It opens directly in a compatible player such as VLC or a browser without
requiring an account. Each link can be revoked independently. Expiration or
revocation ends active playback authorized by that link.

Example CLI usage:

```sh
bloodlet share after-hours --expires 24h
```

The command returns a URL for After Hours. Revoking it leaves other links to
After Hours and listeners using their own accounts unaffected.

## Under discussion: built-in roles and playback

[Icecast](https://icecast.org/docs/icecast-trunk/auth/) can protect individual
stream URLs (mountpoints), verify listeners locally or through an external
service, and authenticate broadcasters separately. Bloodlet could put access
rules on the [station](GLOSSARY.md) so they apply across playback formats.

### Proposed built-in roles

| Proposed role | Scope | Actions |
| --- | --- | --- |
| Listener | One station | Listen and read its now-playing information. |
| Broadcaster | One station | Publish live audio and update metadata if live sources are supported. |
| Station manager | One station | Listen and change that station's programming and settings. |
| Server admin | Whole server | Manage accounts, assign roles and configure all stations. |

### Proposed listener behavior

1. Use the same access rule for audio, playlists, artwork and
   now-playing information.
2. For a protected stream, challenge missing or invalid credentials with
   HTTP `401` and `WWW-Authenticate: Basic`. Return `403` for a valid
   account without permission.
3. Keep passwords out of URLs and redact credentials and share links in logs.

### Open questions

1. Which built-in roles and individual permissions should ship by default?
2. Who can create and revoke share links for a station?

## Accepted: station URLs

### Icecast comparison

In [Icecast's mountpoint model](https://icecast.org/faq/#what-is-a-mountpoint),
the source chooses a path for each stream. `/after-hours`, `/after-hours.mp3`
and `/after-hours.opus` can be separate mounts. The source's `Content-Type`
identifies the format. Changing the suffix does not request transcoding.

Icecast can [generate a playlist](https://icecast.org/docs/icecast-trunk/basic_setup/)
by appending `.m3u` to the full mount path. `/after-hours.mp3.m3u` points
to `/after-hours.mp3`. `/after-hours.m3u` points to `/after-hours`. Bloodlet follows
this convention.

### Bloodlet routes

Each station has a stable ID independent of its display name. Both audio
URLs serve the same `audio/mpeg` response. V1 has no format selector.

| Example URL | Purpose |
| --- | --- |
| `/` | Station directory |
| `/after-hours` | Continuous MP3 audio |
| `/play/after-hours` | Web player |
| `/after-hours.mp3` | Explicit MP3 alias |
| `/after-hours.mp3.m3u` | Icecast-style playlist pointing to `/after-hours.mp3` |
| `/after-hours.m3u` | Playlist pointing to `/after-hours` |
| `/api/stations/after-hours`, `/api/stations/after-hours/now`, `/api/stations/after-hours/history` | Station information, now playing and history |

## Accepted: audio sources

### Version 1

| Source | Behavior |
| --- | --- |
| `directory` | Recursively index a local music directory. |
| `playlist` | Read ordinary track lists in M3U, UTF-8 M3U (`.m3u8`) or PLS format. |
| `files` | Play an explicit list of audio files. |

Resolve these sources locally at publication time. Only verified MP3s
enter the catalog. Stations can share tracks and indexes while maintaining
independent rotations. A running Worker needs no access to the uploader's
filesystem.

### Early priority after v1: live broadcasting

Accept incoming broadcasts from Icecast-compatible source clients such as
Mixxx. A DJ can take over a station's automated rotation by connecting.
When the DJ disconnects, automated programming resumes. Keep listeners
connected across both transitions when audio formats are compatible.

This is the first priority after launch.
Decide how the rotation advances during a takeover before implementing it.

### Later

1. Generic S3-compatible storage such as MinIO remains deferred. Using
   Cloudflare's R2 binding for v1 does not require a general S3 client.
2. `relay`: rebroadcast an upstream stream, following its timing and available
   metadata. Decide how to handle audio incompatible with the configured output.
3. `stdin`: receive audio piped from another process.
4. `http`: play individual audio files from remote URLs.

## Accepted: scheduling and rotation

### Version 1

Each automated station has a shared clock. A listener joining mid-song
starts at the current position, subject to player buffering. The timeline
advances through restarts and periods without listeners. Idle file-based
stations need no audio processing.

| Rotation mode | Behavior |
| --- | --- |
| `sequential` | Play tracks in order, then repeat. |
| `shuffle` | Play each track once per cycle, then reshuffle. |
| `album` | Shuffle albums and preserve track order within each album. |

Shuffle is deterministic: the same inputs, seed and cycle reproduce the
same order. When a playlist changes, finish the current track before
applying the update. Keep connected listeners on the same timeline.

### After v1

1. Scheduled programming, including time-of-day and day-of-week rules.
2. Jingles and station identification between tracks.
3. Manual controls, including queuing a track and skipping for everyone.
4. `random` mode for independent picks with repeats and `weighted` mode
   for mixing sources in relative proportions, such as 80:20.

### Still open

1. Minimum intervals between plays of the same artist, album or track.

## Browser administration and account names (2026-12-24)

Listeners and conventional clients use HTTP Basic Auth. Browsers reuse
credentials across paths, so the console has a separate sign-in form and
revocable session scoped to `/admin`. Blood IDs identify accounts for
roles, grants and limits. Operators can override the login name and password
in SQLite without editing those IDs. A credential change revokes active
connections for the affected account. Snapshots include the overrides.

## Accepted: recorded BRP/1 and MP3 playback

1. **Import:** operators supply MP3 files. Check the actual audio, reject
   renamed, corrupt or incompatible files with a useful diagnostic and
   never convert them automatically. Preserve the originals.
2. **Index:** extract metadata and artwork separately. Record frame timing,
   duration and seek offsets. Store reusable MP3 audio frames without
   file-level tags. Indexing must preserve the encoded audio.
3. **Delivery:** send one continuous MP3 stream at the source quality.
   For `brp: true` also publish aligned 48 kHz stereo Opus at 160 kbps.
   All encoding happens offline. Keep the MP3 connection open across
   tracks. Test gapless playback where source and player support it.
4. **Compatibility:** MP3 bitrate can vary.
   Keep one sample rate and channel layout per station. Alternating
   44.1 and 48 kHz files caused Chromium stalls and VLC decoder errors.
   The publisher rejects mixed inputs. Prepare compatible copies offline
   and preserve the original masters.
5. **Browser:** prefer BRP when WebCodecs supports stereo Opus and Web
   Audio is available. Fall back to native MP3 if the decoder, control
   connection or companion is unavailable. Reevaluate at each tune-in.
   Keep protocol names out of listener controls and messages. A revoked session stops.
   Each control socket counts as one listener. Authenticated audio reads
   must match the admitted account, station and active socket.
6. **Player display:** use the recording's offline amplitude envelope
   as the timeline, with an explicit playhead and a time scale for older
   catalogs. Show the album beside the artist. Keep station selection
   keyboard-accessible and provide a larger view of the current sleeve.
   Extract the background tint locally from the cover. Use a typographic
   vinyl sleeve when original artwork is unavailable.

## Protocol research: delivering audio and metadata

The [BRP/1 candidate](../brp/lab/BRP-1.md) and
[experiments](../brp/lab/README.md) informed the first application
prototype. Production uses the recorded profile. Live takeover remains
experimental.

Explore whether a new protocol could deliver music and synchronized
metadata more efficiently. A dedicated client is acceptable, even if VLC
and other radio players cannot use the new protocol. Preserve standard
MP3 playback alongside it.

**Source quality:** preserve lossless masters when available. They can
serve as the source for offline encoding experiments.

**Offline encoding constraint:** any experimental format for recorded
music must be encoded and indexed before upload to R2. The operator can
spend extra CPU time examining the complete song. The Worker reads the
published bytes and the listener decodes them in bounded memory. Live
microphone input needs a separate real-time path. See the [codec
experiments](../brp/lab/CODEC.md); they leave BRP/1 unchanged.

**Join experiment:** for recorded Opus only, periodically disabling
prediction improved the agreement between uninterrupted and mid-song
playback on the local decoder. This can be done at publication time
with no change to the client or packet size. Keep the existing eight
warm-up packets and ordinary encoder as the reference. The experiment
does not guarantee sample identity across devices. Review fidelity
before adopting the setting.

**Research direction, 2026-12-24:** focus on BRP and standard Opus.
The [whole-song comparisons](../brp/lab/CODEC.md#results-on-twelve-held-out-songs)
did not justify developing a separate codec or adding variable packet
lengths. Keep continuous MP3 for existing radio players.
Publish a separate Opus copy from the original master for BRP clients,
starting at 160 kbps. A track can use 192 kbps for difficult material or
128 kbps for economy. Each listener receives one encoding. Both endpoints
share the track identity, station timeline and metadata. The current
browser and publisher use the fixed 160 kbps profile.

**Proposed specialization:** BRP/1 uses fixed-duration, constant-size
Opus packets within each track. This allows arithmetic seeks into a private
object with no per-packet music headers, index downloads or negotiation.
The R2 trial uses Blood/Wasm for time and packet calculations. Ordinary
HTTP carries recorded music. A WebSocket carries the clock, transitions
and timestamped live audio.

**BRP/1 candidate 2:** the station retains a shared, volatile window of
up to 32 live messages (13,184 bytes before runtime overhead). After the
first clock reply it sends the useful decoder history and audio already
scheduled for output, then forwards new messages. This reduces the wait
for someone joining mid-show. The DJ still has a 400 ms capture-to-output
target. The listener retries interrupted reads and sockets independently,
checks the current revision, and never plays through a clock correction
twice. See the [recovery measurements](../brp/lab/README.md#joining-a-show-already-in-progress).

**Accepted client constraint:** native clients must work without writing
music to disk. Keep only a small, bounded playback buffer in memory and
discard consumed audio. Joining, reconnecting and hearing a repeated track
must work with no saved audio from earlier playback. The buffer budget
and minimum device specifications remain open.

**Accepted initial policy: strict synchronization.** The station clock
determines what plays. During an outage, play buffered audio while it
matches the scheduled position. If the buffer runs out, pause output while
the clock advances. On reconnect, discard stale audio, rejoin at the current
position and update metadata to match. Skip missed audio. Resuming behind
live and speeding up to catch up are outside the initial protocol.

**Why:** future live shows need listeners close to the broadcaster as
well as close to each other. A roomful of listeners who all hear the same
thing 30 seconds late would still miss that goal. Treat time from live
capture to audible playback and the difference between listeners as
separate measures. Avoid accumulating delay during a long session.

**Proposed offline rule:** only play prefetched audio through the last
confirmed schedule deadline. The station honors this deadline even when
an unscheduled DJ requests airtime. Use long commitments during automated
programming and short ones when live entry is likely. Announce a cut and
stop extending the commitment before the DJ starts capturing live audio.
The lab demonstrates both modes and the unavoidable wait when leaving a
long commitment. Explicit access denial stops a connected client immediately.

Compare against continuous MP3 using the same audio
and no persistent cache. Measure audio bytes separately from metadata,
artwork, transport overhead and discarded prefetch. Also measure client
peak RAM, CPU, time to first audio, recovery time and metadata timing.
Release timing and application integration remain open.

Keep station timing and metadata independent of how each client receives
them. The [v1 scope](#v1-scope) leaves room for
protocol research and client work.

## Accepted: metadata and track information

### Version 1

1. **Indexing.** Read title, artist, album, album artist, release year,
   genre, track and disc numbers, duration, artwork, codec, bitrate and
   sample rate when available. Leave the source files untouched.
2. **Now playing.** `GET /api/stations/{id}/now` returns the station ID,
   track ID, track details, artwork URL and absolute start and end times
   when known. Clients can calculate station progress locally. With
   `?schedule=1`, the response also includes the next three scheduled
   plays (`upcoming`, soonest first) and up to three completed plays
   (`recent`, newest first). SSE includes both lists from the same clock
   snapshot. Rotation changes can update predictions during a track.
3. **Artwork.** Prefer embedded art, then a cover image such as `cover.jpg`
   or `folder.jpg` alongside the track, then station artwork. Deduplicate
   identical images and support HTTP caching that respects access rules.
4. **Updates.** Use the same metadata for optional ICY titles in MP3
   streams, the JSON API and Server-Sent Events (SSE)
   for web clients. Keep the track model independent of delivery format.
5. **Station history.** `GET /api/stations/{id}/history?limit=20` returns
   recent plays. Retain the last 100 tracks per station by default, with
   configurable retention. Include tracks that aired while nobody was
   listening. For automated stations, derive those plays from the timeline
   without processing idle audio.

### After v1

1. Artwork resizing and thumbnails.
2. Metadata overrides in Blood configuration and custom title formatting.
3. Personal listening history.
4. External metadata enrichment, MusicBrainz IDs and additional credits.
5. Lyrics, including synchronized lyrics.

## Accepted: listener connections and buffering

### Version 1

Count one logical playback session per tune-in for listener limits and
statistics. Requests for metadata and artwork do not count as additional
listeners. A user playing on two devices has two sessions.

1. Support independent limits for the server, station and user. All default
   to unlimited.
2. Reject a new session when a limit is reached.
3. Pace bounded reads for each listener. Cancel upstream reads on disconnect.
   One slow client must not delay another. Cross-instance limits and active
   revocation require coordination beyond Worker-local memory.
4. Authorized administrators can list sessions, see duration, station,
   format and bytes transferred, disconnect a session or revoke access.
   Exclude usernames and IP addresses from public statistics.

| Setting | Default |
| --- | --- |
| Initial audio burst for continuous streams | 3 seconds |
| Maximum listener lag | 30 seconds |
| Stalled delivery timeout | 15 seconds where observable by the Worker |

Cloudflare handles incoming HTTP headers and socket timeouts. Test which
delivery delays the Worker can observe before promising a hard deadline.

### Later scope

Defer per-IP and per-share-link limits and the option to replace the oldest
session. Move listeners between compatible stations, support seamless catch-up
and add bandwidth quotas after v1. Geographic restrictions are out of scope.

## Accepted: resilience and recovery

### Version 1

Make each recovery decision once per station so all listeners stay on
the same timeline. A failing station must leave other stations running.

| Failure | Response |
| --- | --- |
| Missing or corrupt track | Log and skip it. Flag corrupt tracks for reindexing. |
| Unavailable storage or empty playlist | Switch to the station's fallback source. |
| Temporary object read failure | Retry briefly, then apply the shared skip or fallback decision. |
| No playable source | Mark the station offline. |

Each station can configure one fallback source. Keep its original URL and
access rules while playing backup audio. By default, finish the current
fallback track before returning to a recovered primary source.

Expose station health through the web console and administration API with a reason
and timestamp: `healthy` for normal operation, `degraded` for recoverable
problems, `fallback` for backup playback and `offline` for no broadcast.

**Atomic reloads:** Validate the entire candidate configuration, verify
required resources and prepare changed stations before activating it in
one step. On failure, retain the previous configuration. Preserve unaffected
listener connections throughout.

**Worker replacement:** recover timelines, rotation cycles and seeds,
track history, indexes, accounts and permissions from durable data.
Reconnecting listeners join at the current position, including elapsed downtime.

### After v1

When relays land, switch to fallback on disconnection and periodically retry.
Restore unexpired share links and persistent analytics when those ship.
Add ordered fallback chains, cross-station fallback and automatic failure
notifications. Multi-server failover remains a research topic.

## Accepted: statistics and monitoring

### Version 1

Use persistent Cloudflare storage for accounts, permissions, library
indexes and station revisions. Derive station history from those revisions.
Bloodlet sends no built-in telemetry to third
parties. Operators can disable analytics entirely.

Report active listeners, tune-ins, current bandwidth and bytes delivered
for the server and each station. Keep listener IP addresses in memory only.
Exclude usernames, raw user-agent strings and personal listening history
from analytics.

| Path | Purpose |
| --- | --- |
| `/health` | Process health |
| `/ready` | Readiness to serve requests |
| `/api/admin/stats` | Current server statistics |
| `/api/admin/stats/stations` | Current statistics by station |

### After v1: historical analytics and expanded monitoring

1. **Monitoring:** add `/metrics` for Prometheus, peak concurrency,
   failed connections, slow listener disconnections, station uptime,
   Worker CPU usage and cache utilization.
2. **History:** extend the statistics API to report listening
   hours, tune-ins, mean and median session
   duration, popular stations and listening hours, bandwidth over time,
   and breakdowns by player application. Estimate listening
   time from audio delivered. Buffering and disconnects affect the estimate.
3. **Periods:** support today, the last 7, 30 or 90 days and custom ranges
   within available data. Retain the data needed for each statistic or
   report when the requested range lacks sufficient detail.

### Post-v1 analytics privacy defaults

| Data | Default policy |
| --- | --- |
| Aggregate statistics | Keep indefinitely |
| Anonymous playback session records | Keep for 90 days |
| Listener IP addresses | Memory only |
| Usernames in analytics | Disabled |
| Raw user-agent storage | Disabled |
| Personal listening history | Disabled |

Retention is configurable. Derive player categories without storing raw
user-agent strings. Keep listener identifiers out of public statistics
and Prometheus labels.

### Later scope

Defer the visual analytics dashboard, track and artist popularity reports
and personal listening history until after v1. Geographic analytics are
out of scope.

## Accepted: Blood configuration

Operators write configuration in `.blood` files. Bloodlet will not support
TOML configuration. Ordinary Blood functions return typed station values,
and shared functions can define presets for multiple stations.

### Proposed configuration API and deployment

Bloodlet could publish the types and validation rules as a versioned package.

This illustrative sketch configures an import and its rotation. The path
is used on the publisher's machine. The Worker receives a catalog reference.
The full configuration API is open.

```blood
namespace radio
enum Rotation { Sequential, Shuffle { seed: u64 }, Album }
struct Station { id: str, directory: str, rotation: Rotation }

fn after_hours() -> Station {
    Station {
        id: "after-hours",
        directory: "/music/after-hours",
        rotation: .Shuffle { seed: 42 },
    }
}
```

1. **Compile:** the rotation type defines valid modes and their fields.
2. **Validate the assembled configuration:** check for duplicate station
   IDs, conflicting routes and invalid MP3 inputs.
   In a local experiment, two stations with the same ID compiled and the
   validator rejected the pair.
3. **Publish:** create a versioned catalog and verify every referenced
   object before switching the active revision. If
   validation fails, keep serving the previous configuration. Apply rotation
   edits at track boundaries and access revocations immediately.

Treat Blood source as trusted operator code. Use a package with `caps: []`
for station definitions and a separate writer to emit data. Keep credentials
outside the generated file. This approach requires the Blood toolchain
where configuration is built; the Worker reads the published data.

Open question: should Bloodlet also offer a local command that builds and
reloads trusted configuration in one step?

### Other station proposals

URL aliases, station metadata and artwork, maintenance mode and no fixed
station count limit.

## Accepted: HTTP API first and a Blood web client

Design the HTTP API as the common interface for the web client, scripts
and any future management CLI. Keep authentication, authorization and
validation on the server. Direct stream URLs remain usable by radio players.

Share Blood packages for API types, permission definitions and validation
between Worker and client. Deploy compiled WebAssembly, the browser host
and other public assets with the Worker. Keep private catalogs and artwork
behind server-side access checks.

### Version 1

1. **Listener interface:** build the station directory and player in Blood
   using [`ui.web`](https://github.com/anomalyco/blood/tree/v0.0.20/pkg/ui/web)
   compiled to WebAssembly. Let the browser play the stream directly with
   an audio element. Bridge playback events, HTTP requests, SSE and media
   controls through JavaScript. Keep the audio element alive across redraws.
2. **Administration:** start with a small web console for station health,
   connected listeners and disconnection. Keep management routes private
   by default even if the player is public. Reuse the same permission
   checks for every client. Defer the full analytics dashboard.
3. **Local tools:** focus on configuration, MP3 validation, publication,
   account bootstrap, diagnostics and backup/restore. Use the Worker
   development runtime locally. Provide day-to-day operations through the API.

### Open design details

Proposed ownership: Blood source defines stations and policies. The API
manages mutable state in durable storage, such as accounts, grants and temporary
overrides. The web client never needs to rewrite or execute Blood source.

### Browser implementation

The Worker and browser load separate instances of the same compiled Blood
module. Each browser document owns a listener and fixed drawing buffers.
Each BRP connection owns a receiver, released when playback stops. The
JavaScript host reads the exported fields through fresh typed array views
so memory growth cannot leave a detached view in use.

1. `listener.blood` handles station selection, history navigation, media
   actions and volume. Station handles index the authorized list from one;
   zero means no station. `web/player.js` reconciles the displayed and audible
   handles with the DOM, metadata subscriptions and active stream. The host
   also reads and validates stored volume before the first gesture, since
   native playback can start while Wasm is downloading.
2. `receiver.blood` selects clock samples, plans bounded reads, validates
   cues, chooses decoder resets and calculates the Web Audio start time,
   offset and duration once per block. It also distinguishes access denial
   from technical failure and computes retry delays. `web/brp.js` owns HTTP,
   sockets, cancellation and device calls. Decoded samples stay in browser
   audio buffers. The older `bl_playable` export remains available to open
   directory tabs that fetch Wasm on their first selection.
3. `visuals.blood` produces the waveform bars and playhead, liquid level,
   drop outline and splash coordinates. The host supplies frame timestamps,
   canvas dimensions and motion preferences and applies Canvas and SVG
   updates. CSS animates the meter bars.

A `ui.web` surface provides accessible labels for station and playback controls. The build
renders the static Blood layout once. The Worker fills the directory with
authorized, listed stations and their current tracks at a single clock tick.
Links work before JavaScript loads. The browser keeps those cards in place
and refreshes them at track boundaries. The station directory and player
share a document and browser history. Browsing docks the existing player;
returning to the current station keeps its audio, control session and volume.
Explicit station selection starts playback when idle. While listening, a
card or station selector changes the displayed station and schedule only.
The drop switches the stream, and the Listening to link returns to the
audible station. Only the displayed and playing stations need metadata feeds.
The compact player and system media controls follow the audible station.
Direct page loads and history navigation never start a stopped stream.
The first selection opens audio during the user gesture before Wasm loads.
The icon-only drop has accessible Tune in / Tune out labels in both views.
It fills on tune-in, pulses while listening and drains in 432 ms before a
drop falls and splashes. Playback never waits for the animation. Reduced
motion switches directly between the empty outline and filled waveform.
Mute keeps the session open. The browser stores only the volume and last
nonzero level for this preference, shared across stations. Read both before
first playback so a muted listener stays muted even while Wasm loads. When
storage is unavailable, the controls continue to work within the tab.
Keyboard Pause releases audio and the listener slot. Play rejoins the last
station live, even when previewing another station. Chromium drops media keys
when the MP3 source is removed, and Web Audio alone can leave it reporting
Stopped. A detached media element uses a 292-byte FLAC of digital silence
from the silent test fixture for BRP and the paused state. The element is
paused while disconnected and holds no music or station connection.
Directory rows emphasize station names and show the current title and artist
beside the cover. The player can reuse these details until the scheduled
track boundary while the feed connects. It measures the title in the loaded
font and reserves space for two lines to keep playback controls steady.
Very long titles can grow beyond this space to stay legible.
Chromium tests
switch protected stations with the keyboard while retaining the same native
audio element. Mobile background audio, lock-screen controls, accessibility
and deployed performance still need real-device checks.

### Native Linux listener (2026-12-24)

The separate desktop project compiles the same Blood
clock, player, receiver, listener and visuals as a native static library.
Its desktop Blood module schedules a fixed six-second PCM ring and clears
consumed samples. The receiver requests up to three seconds when two or
fewer remain. No audio cache or history is written to disk.

The Linux adapter uses a Qt Quick window, Qt Network, libsoup WebSockets,
libopus, libmpg123, PipeWire and D-Bus. Blood 0.0.22's native Linux UI
dependency fails to compile with GNU inline assembly disabled. Keep the
platform layer separate so another UI or operating system can use the
same engine. The client follows the existing station API, authenticates
the WebSocket upgrade directly, and uses Secret Service for optional
password storage. Discovery starts with an anonymous `/api/stations` request
even for a remembered account. A Basic challenge allows sign-in for that
origin. Public directories open immediately; `login: true` from `/api/me`
enables optional sign-in for additional stations. Explicit denial, revocation and connection limits end
playback. Technical BRP failures can fall back to MP3. Media controls
always address the audible station during previews.

Both listeners show album artwork and local start times for the next three
tracks and up to three recent plays. The desktop reuses authenticated cover
requests as tracks move through the schedule and discards artwork when it
leaves the displayed station. The player shows connection and retry messages
only while needed.

See the desktop README for the build, testing and performance measurements.
This client requires no server deployment changes.

## Accepted: deployment and distribution

### Version 1

1. **Runtime:** deploy to Cloudflare Workers. Compile the Blood station
   engine to WebAssembly. A small host adapter handles platform APIs.
2. **Publication:** build configuration and index MP3s offline. Publish
   revisions independently of Worker code. Keep the previous revision
   usable if validation or upload fails.
3. **Storage:** private R2 holds immutable objects. A SQLite Durable Object
   coordinates admission, revocation, listener limits and station state.
4. **Operations:** use HTTPS, redact secrets and credentials in logs, and
   keep development, staging and production resources separate.
5. **Backups:** support manual export and restore of configuration, durable
   state and catalog references. Exclude music by default. Verify referenced
   objects before restoring a revision.

### After v1: optional native server

Reassess demand for self-hosting after the Worker release. If pursued,
reuse the Blood clock and catalog model. The earlier options were Linux
x86-64, systemd, local files, SQLite, a shared output buffer and an OCI
image built with [bpack](https://github.com/anomalyco/bpack) for rootless
Podman. Portable mode remains low priority. No native release is promised.

## Accepted: integrations and extensibility

The HTTP API and Server-Sent Events cover v1. No
additional integrations are required for launch.

1. **Post-v1:** Prometheus, outbound webhooks, station collection exports (M3U, PLS
   and XSPF), external metadata and artwork enrichment, scrobbling,
   notifications and home automation integrations.
2. **Low priority:** opt-in public directory registration and station
   discovery feeds.
3. **Future research:** evaluate sandboxed Blood plugins for custom
   sources, rotations, scheduling, metadata and authentication.

## V1 scope

Publish several private MP3 stations to Cloudflare Workers. Listeners can
tune in through VLC or a browser and rejoin the shared timeline after a
disconnect or Worker replacement.

| Area | Keep for launch | Move after launch |
| --- | --- | --- |
| Sources | Publish indexed MP3s from directories, file lists and playlists to Worker-accessible storage | Generic S3 providers and upstream relays |
| Rotation | Shared clock, sequential, seeded shuffle, album mode and graceful edits | Weighted mixes and independent random picks |
| Playback and metadata | Recorded BRP/1, continuous MP3, frame indexes, artwork, now playing, SSE and schedule | Live takeover |
| Access | Basic Auth, groups, custom roles, station access, throttling and revocation | Expiring accounts and temporary share links |
| Connections | Bounded streaming, server, station and user limits with rejection | Per-IP and per-link limits, replacing the oldest session |
| Recovery | Isolation, one fallback, health reporting, atomic publication and timeline recovery | Fallback chains |
| Statistics | Active sessions, tune-ins, bandwidth, bytes delivered, health and readiness | Historical analytics, player breakdowns and Prometheus |
| Operations | Blood configuration, HTTP API, Blood web player, basic admin console, local publisher and backups | Historical dashboard |
| Distribution | Cloudflare Workers and static assets | Evaluate native hosting, bpack and Podman |

## First prototype

The [local prototype](README.md#run-locally) is in progress. See the
[implementation status](PLAN.md#first-prototype) for tested behavior.

1. Define one station in Blood.
2. Validate existing MP3s, publish a small private test catalog and seek indexes.
3. Run the Blood clock in Worker Wasm to compute track and position.
4. Tune in mid-track with VLC over a paced MP3 response from the Worker.
5. Join the same broadcast from a Blood/WebAssembly player.
6. Verify that both players follow a track transition with synchronized metadata.
7. Protect playback with HTTP Basic Auth and test both clients.
8. Replace the Worker instance and verify that reconnecting listeners join at the
   expected position, including elapsed downtime.

Measure delivery cost and bytes per listening hour at the source bitrate
as a baseline for protocol research.

## Post-v1 priorities

1. Live broadcasting with automatic DJ takeover and return to rotation.
2. Reconsider additional storage providers. Private R2 is already proposed for v1.
3. Temporary share links.
4. Remote stream relaying.
5. Historical analytics.

Assess the optional native server separately after v1. Its priority is open.
