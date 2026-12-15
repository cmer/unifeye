# Architecture

## Components and data flow

```mermaid
flowchart LR
  B[Browser] -- HTTPS: pages, API, WHEP signalling, HLS, playback --> P[HTTPS reverse proxy]
  P --> A[Unifeye app<br/>Next.js on Node]
  B -. WebRTC media, UDP/TCP 8189 .-> M[MediaMTX]
  B -. WebRTC media via relay, optional .-> T[TURN relay]
  M -. connects out, optional .-> T
  A -- control API, WHEP, HLS (internal) --> M
  M -- auth hook for every reader --> A
  A -- OIDC: discovery, token, JWKS --> Z[OIDC provider]
  Z -- back-channel logout --> A
  A -. Access signing keys .-> CF[Cloudflare Access, optional]
  A -- read-only HTTPS + WebSocket --> N[UNVR Pro / Protect]
  M -- RTSPS pull, on demand --> N
  A --- D[(SQLite /data)]
  A --- C[(bounded cache /cache)]
```

Only the reverse proxy and MediaMTX's WebRTC media port face the network; with a TURN relay
(below), the media port need only face the local network. MediaMTX's API, WHEP,
HLS and RTSP listeners are internal. Protect credentials and RTSPS URLs never leave the server.

| Data | Owner | What Unifeye does |
| --- | --- | --- |
| Cameras, names, capabilities, live video, recordings, events | UniFi Protect | Reads and relays. Stores only a stable reference `(nvr id, Protect camera id)` and a disposable metadata cache. |
| Identity, credentials, MFA, recovery | OIDC provider or Cloudflare Access | Verifies what they assert. |
| Password accounts (only with `local` on) | Unifeye (SQLite) | Usernames, scrypt hashes, one-time password links. |
| Profiles, roles, groups, tags, grants, views, sharing, defaults, sessions, preferences, audit | Unifeye (SQLite) | Authoritative. |

No video, snapshot or recording is stored in SQLite. Playback windows and clips live in a
size- and age-bounded directory.

## Code map

| Path | Purpose |
| --- | --- |
| `src/server/authz/policy.ts` | The one place that decides who may see which camera. |
| `src/server/authz/access.ts` | Standing access: whether access already handed out still holds, and the signal to re-check it. |
| `src/server/authz/views.ts` | Saved views, sanitized resolution, landing precedence. |
| `src/server/authz/preview.ts` | "See as staff". |
| `src/server/admin.ts` | Every change to Unifeye data: validation, transaction, audit, cache invalidation. |
| `src/server/auth/` | Sign-in (`oidc.ts`, `local.ts`, `cloudflare.ts`, shared `provision.ts`), sessions, back-channel logout, lifecycle re-validation. |
| `src/server/mail.ts` | Outgoing email for sign-in codes: the SMTP mailer and the in-memory one used by tests. |
| `src/server/protect/` | Adapter contract, the real `unifi-protect` adapter, the mock adapter. |
| `src/server/media/` | Media gateway and revocation sweep (`gateway.ts`), the relay interface (`relay.ts`) and its MediaMTX adapter (`mediamtx.ts`), playback windows, clip export. |
| `src/server/testing/` | Test fixture and the in-memory relay used by the automated tests. |
| `src/server/api.ts` | All HTTP endpoints, authentication, CSRF, rate limits. |
| `src/ui/` | The React interface. Recorded video (`recorded-video.tsx`) is shared by the player and the wall's rewind (`wall-rewind.tsx`). |
| `drizzle/` | Versioned SQL migrations. |

## Camera permissions

- Deny by default. A new or disabled user sees nothing.
- Staff see the union of cameras granted to them directly and to any group they belong to,
  including the built-in "Everyone" group. Grants are allow-only; there are no deny rules.
- Administrators see every camera through an explicit rule in the policy.
- Tags and view sharing never grant a camera.
- A newly discovered camera has no grants, so only administrators see it.
- A forbidden camera returns exactly what a non-existent one does (404), on every route.

| Capability | Admin | Staff |
| --- | --- | --- |
| Cameras and media | All | Granted cameras only |
| See which cameras are recording right now (REC mark) | Yes, but not while previewing as staff | No |
| Open views | All curated views and their own | Their own private views and views shared with them |
| Create private views | Yes | When an administrator allows it |
| Save clips from recordings | Yes | When one of their groups allows it (see below) |
| Create, edit and share curated views | Yes | No |
| Set other people's starting view | Yes | No |
| Tags, people, groups, grants | Yes | No |
| See as staff | Yes | No |
| Change Protect | No | No |

The policy caches results in memory and drops the cache on every change to users, groups, grants
or the camera inventory.

### Saving clips

Saving a clip is a permission on groups (`groups.can_export_clips`), decided by
`Policy.canExportClips`: administrators always may; staff may when at least one group they belong to
allows it, and the built-in "Everyone" group counts for all of them. New groups start with it off.
Migration `0006` keeps the earlier behaviour (everyone could save clips) by creating the "Everyone"
group if there was none (a demo database's "All Staff" group is renamed to it) and turning it on
there, so an administrator narrows it by turning "Everyone" off and a smaller group on.

The camera is checked first, so a hidden camera still answers like a missing one; only then is a
person without the permission refused (403, `clips_not_allowed`). During "See as staff" the
subject's setting applies. Clip jobs carry `needs: "clipExport"` in their grant, so `Access` also
re-checks the permission: taking it away stops clips being prepared and removes finished ones, like
losing the camera. The player hides "Save clip" when `/me` says the subject may not.

## Standing access

The policy answers for one moment. Live streams, WHEP resources, clip downloads and the event feed
outlive the request that authorized them, so each keeps a small grant record: session, effective
subject, preview (when made during "See as staff") and camera (none for the event feed). Clip
exports store theirs in `export_jobs`; the others keep it in memory.

`Access` (`src/server/authz/access.ts`) is the only place that decides whether a grant still holds:

- the session is live: not revoked, inside its idle and absolute limits, its user active, and
  re-validated with the provider recently enough;
- the preview, if there was one, is live: not ended or timed out, the administrator still an
  administrator, the subject still active staff;
- the subject can still see the camera according to the policy;
- the subject still has any permission the grant needs (`needs`; clip jobs need "save clips").

Anything that cannot be resolved denies. A grant can only be used by the session and subject it
was made for.

`Access` also owns the one "access may have changed" signal. It fires on:

| Source | When |
| --- | --- |
| Policy | Any cache invalidation: a change to users, roles, groups, memberships, grants, tags or views, or a camera appearing, going missing or returning. |
| Sessions | A session is revoked, replaced at sign-in, or found past its idle or absolute limit. |
| Previews | A preview is exited, times out, or its administrator or subject stops qualifying. |

Time limits pass without an event, so a timer (`REVOCATION_SWEEP_SECONDS`) records due session and
preview expiries, which fires the signal, and sweeps the relay regardless. The camera sync runs
every 30 seconds and signals only when the inventory changed; a new name or recorder metadata
refreshes the description cache without a signal, because neither is an input to any decision.
The inventory holds only cameras adopted by this recorder: one Protect merely sees on the network, or
one adopted by another NVR, is left out, so a camera that is un-adopted goes missing like a removed
one. Missing cameras keep their grants, tags and view slots but are hidden from the camera wall;
administrators still see them, marked removed, in the access matrix and view editor.

A session suspended because the provider could not be reached is not ended and produces no signal. Its
requests fail at once and the timer's relay sweep stops its streams; an open event feed closes at
the next event or signal.

Three holders subscribe. The relay and clip exports are wired in `buildServices`
(`src/server/services.ts`); the event feed subscribes per open connection.

| Holder | On the signal |
| --- | --- |
| Media gateway | Sweeps: kicks relay readers and drops WHEP and HLS state whose grant no longer holds. |
| Clip exports | Aborts and deletes jobs and files whose grant no longer holds. |
| Event feed | Closes the connection if its session or preview is gone. Cameras are filtered per event. |

## Views

- **Follows tags (dynamic):** stores tag IDs in `view_predicate_tags`. A camera matches when it has
  every tag. Membership is recomputed on each request, sorted by name then ID.
- **Fixed list (static):** stores camera IDs and positions in `view_cameras`. Tags do not affect it.

The two kinds are stored separately and converting between them is an explicit, confirmed action.
A tag used by a view cannot be deleted until it is removed from that view.

What anyone sees is `view selection ∩ their camera grants`, computed every time. Staff receive a
sanitized view: no IDs, names or counts for cameras they cannot see. Sharing with a person and a
group at once lists the view once; removing one share keeps access if another remains.

### Starting view

The first match the person can still open wins:

1. A view an administrator picked for that person.
2. A view picked for one of their groups: highest `default_priority`, ties to the lower group ID.
3. The person's own choice, if personal views are enabled for them.
4. The view for everyone.
5. All their cameras, or a "no cameras yet" message.

Assignments are validated when set (the target must be able to open the view) and again at every
sign-in. A deleted or unshared default is skipped. A default that resolves to zero cameras opens
empty with a way to other views; nothing is borrowed to fill it.

## Sign-in and sessions

`SIGN_IN_METHODS` turns on any of three ways in. `oidc` and `cloudflare` cannot be combined.

| Method | Who proves identity | Identity `(issuer, subject)` | Who creates the profile |
| --- | --- | --- | --- |
| `oidc` (default) | The identity provider | Provider issuer, ID token `sub` | First admitted sign-in |
| `cloudflare` | Cloudflare Access | `https://<team>.cloudflareaccess.com`, Access token `sub` | First request through Access |
| `local` | Unifeye (password) | `unifeye:local`, the profile's own id | An administrator, or `unifeye create-admin` |

Rules that hold for all of them:

- Each profile records its method (`users.auth_method`), fixed when it is created. A profile is
  only ever matched for its own method, so two methods can never share or take over a profile, even
  with the same issuer and subject. Nothing links profiles across methods, by email or otherwise;
  the same human with a work account and a password account is two people.
- `Policy.activeUser` treats a person whose method is turned off as inactive. Every session, grant,
  preview and admin check goes through it, so removing a method from `SIGN_IN_METHODS` locks its
  people out everywhere on the next request, and their media stops at the next sweep.
- A sign-in always creates a new session and revokes the one the browser held before.
- Signed-out browsers go to `GET /api/auth/login`, which picks the way in: Cloudflare (when the
  request carries an Access token), straight to the identity provider (when it is the only method
  besides Cloudflare), or the `/sign-in` page (when passwords are on; it also offers the provider).

### Rate limits

Fixed one-minute windows in `src/server/api.ts`. Signed-in requests count per session, so people
behind one address (an office, a VPN) do not share a limit. Sign-in routes, and requests to
signed-in routes that fail to authenticate (`unauth`, such as a wall left open after signing out),
count per client address; a valid session is never refused because of its address.

| Class | Per minute | Counted per |
| --- | --- | --- |
| `auth` (sign-in routes) | 30 | address |
| `unauth` (failed authentication) | 600 | address |
| `read` / `write` | 1,200 / 240 | session |
| `media` (WebRTC set-up, playback, thumbnails, exports, the diagnostics speed test) | 600 | session |
| `stills` (camera snapshots, live and from a recording) | 60 × the stream limit, 3,120 by default | session |
| `speedtest` (the diagnostics download sample, on top of `media`) | 10 | session |
| `hls` (playlists and segments) | 120 × the stream limit, 6,240 by default | session |

An HLS stream on Protect cameras polls a video and a sound playlist and fetches a segment of each
every 4 seconds, about 60 requests a minute (measured 2026-11-17: 29 playlist requests per tile per
minute in Chrome). HLS has its own budget, sized from the stream limit, so a full wall on HLS
fits beside its still-image refreshes.

The client address is the last `X-Forwarded-For` entry: the one the nearest proxy appends. Earlier
entries are whatever the client sent. Next fills the header from the connection when a request
arrives without one, so a client that reaches Unifeye directly, with no proxy, can still choose it.

### Company sign-in (`oidc`)

- Authorization Code with PKCE (S256), state and nonce, in a single-use transaction that expires in
  ten minutes. The code is exchanged on the server.
- The ID token is checked by `openid-client` and its signature is verified again explicitly against
  the issuer's JWKS, because the library skips the signature check for tokens that arrive directly
  from the token endpoint.
- Admission: the ID token claim named by `OIDC_ADMIT_CLAIM` must carry one of
  `OIDC_ADMIT_VALUES` (or just be non-empty when no values are listed). Production requires a
  claim unless `OIDC_ADMIT_ANY` is set.
- Identity is the exact `(issuer, subject)` pair. Email is a display attribute and is never used to
  find or link a profile.
- First sign-in creates a profile with no cameras and no administrator rights.
- Group sync: when a group lists values for the group claim (`OIDC_GROUPS_CLAIM`, default
  `OIDC_ADMIT_CLAIM`), people whose ID token carries one of them are added to it. These memberships
  are marked `provider` and are removed when the value goes away, checked at sign-in and on every
  refresh-token re-check (only from an ID token verified against the issuer's keys for the same
  subject). Manual memberships are never removed by the sync. The values last seen for each person
  are stored, so a mapping change applies immediately.
- The first administrator is the `(issuer, subject)` named in deployment configuration, promoted
  once on a normal sign-in, and audited.
- Sessions are random opaque tokens, stored hashed, in an HttpOnly cookie (Secure over HTTPS,
  SameSite=Lax), rotated at every sign-in. A session lasts `SESSION_DAYS` (30 by default) from sign-in; an
  idle limit (`SESSION_IDLE_MINUTES`) is off unless set. Writes need a per-session
  CSRF token and a same-origin request.
- Provider tokens are encrypted with `TOKEN_ENC_KEY` (AES-256-GCM). Only the ID token (for logout)
  and a refresh token (for re-validation) are kept.

### Password accounts (`local`)

- Only administrators create them (`POST /api/admin/users`, through `Admin`), plus the operator
  from the command line (`unifeye create-admin`, `unifeye password-link`). There is no sign-up.
- The administrator chooses how each account signs in (`local_credentials.password_allowed` and
  `code_emails`): with a password, with email codes, or both, and at least one. Email codes need
  outgoing mail (`SMTP_URL` and `MAIL_FROM`). Only an administrator changes these
  (`PUT /api/admin/users/:id/sign-in`), so nobody at a shared code-only account can add a password
  that would skip the code. `unifeye password-link` turns the password on, as the operator's way back
  in when mail is down.
- An account with password sign-in starts with no password. Creating it returns a one-time link to
  `/set-password#<secret>`, valid 24 hours. Only the SHA-256 of the secret is stored, the secret sits
  in the URL fragment so it never reaches server or proxy logs, and the page removes it from the
  address bar. Making a new link invalidates earlier unused ones. A link is consumed inside the write
  transaction that sets the password, so it works exactly once. Using a link ends all of the person's
  sessions. A forgotten password is the same flow: an administrator makes a new link. The current
  password keeps working until the link is used.
- Links point at `LOCAL_APP_URL` when set (the address these people use), otherwise `APP_URL`.
- Passwords: at least 10 characters, at most 200, not a well-known password, not containing the
  username. No composition rules. Stored as `scrypt$N$r$p$salt$hash` with N=2^15, r=8, p=3 (32 MB,
  one of OWASP's equivalent settings) and a 16-byte salt; verified with a constant-time compare. Two
  checks run at a time (libuv's four worker threads are shared with file I/O), up to twenty more
  wait in line, and beyond that a sign-in is refused with "try again in a moment" before it is
  counted.
- Sign-in (`POST /api/auth/password`) gives the same answer, after the same scrypt work, for an
  unknown username, a wrong password and an account with no password yet. Each username (real or
  not) is locked after five failed tries, for 30 seconds doubling to 15 minutes; the count is taken
  before the slow check so parallel guesses cannot slip past it. Counts are in memory, forgotten
  after 30 quiet minutes, and at most 100,000 usernames are tracked; when full, the oldest idle
  entries go first and a running lock is never dropped, so flooding junk usernames cannot clear one.
  Every lock is audited. The per-address sign-in rate limit also applies. A correct password for
  a disabled account says so.
- Password routes take small JSON bodies only (a `Content-Length` of at most 4 KB).
- Return addresses (`returnTo`) must be same-site paths in printable ASCII: no `//`, backslashes,
  spaces or control characters (URL parsers drop tabs and newlines), and they must resolve to the
  same origin.
- The password routes exist only while `local` is on. They carry no session, so instead of the
  CSRF token they require a JSON body and an `Origin` naming `APP_URL` or `LOCAL_APP_URL`.
- People change their own password with the current one (`POST /api/me/password`, CSRF as usual);
  their other sessions end and any unused password link is cancelled. Wrong guesses there have
  their own lock, so they cannot lock the person out of signing in. Not available while previewing.
- Turning the password off removes the stored hash and any unused link. Taking a way in away (the
  password, or an address) ends the person's sessions. Any change cancels pending email codes.
- Password accounts have no admission claim and no group sync. Groups are manual.

#### The sign-in page

- Two steps. First the username (and the identity provider's button, when `oidc` is on too). Then
  `POST /api/auth/start` says what comes next: an account that signs in only by email code gets a
  code sent at once and the code step; every other username, real or not, password or both, gets
  the same password step. So the answer reveals only that a username is a code-only account, which
  gives nobody a way in: the code still goes to that account's addresses.
- The password step offers "Email a code instead" when outgoing mail is set up. Going back and
  continuing again in the same browser reuses a live code rather than sending another.
- Domains that must use the identity provider (`OIDC_EMAIL_DOMAINS`, needs `oidc` and `local`):
  step one answers `sso` for any username whose part after the last `@` is exactly one of them, and
  the page sends the browser to `GET /api/auth/login?with=oidc&hint=<address>`. The hint goes to the
  provider as `login_hint`, only when it is an address at one of those domains. The answer depends
  on configuration alone, so it reveals nothing about accounts. Password sign-in, email codes and
  password links refuse these usernames (`403 use_sso`), including for an account made before the
  setting, and administrators cannot create one. Sessions such an account already holds are not
  ended.
- On a device where someone signed in by code, the username is remembered (in the browser only) to
  fill in step one: the shared front-desk computer case.

#### Email codes

- The person types their username (never an email address; addresses are delivery targets only and
  are never looked up) and asks for a code (`POST /api/auth/email`). The answer is always the same
  and always sets a cookie holding a fresh random secret (`unifeye_email_code`, HttpOnly,
  SameSite=Strict, scoped to the `/api/auth` sign-in routes, 10 minutes). A 6-digit code is emailed to every
  address on the account only if it exists, is active and has addresses; otherwise the browser holds
  a request no code can complete. The email goes out after the answer, so its timing reveals
  nothing, and a failure is audited and flagged on Admin › People.
- The stored row (`email_codes`) has the SHA-256 of the secret as its id and the SHA-256 of
  secret plus code, so the database holds neither. A code therefore works only in the browser that
  asked: whoever reads the email (for a shared account, often a manager) passes the code on, and it
  signs in the asking browser, never the reader's.
- Entering the code (`POST /api/auth/email/verify`) counts a try before checking. Five tries per
  code, after which the request is dead; the same applies to requests for unknown usernames, so the
  answers never reveal which exist. A right code is consumed in the same write, re-checks that the
  account still has addresses and is active, and starts a session (`auth.login` with
  `via: "email"`).
- At most one code a minute and five an hour per username (real or not), in memory. Asking again
  replaces the account's earlier code. Expired rows are removed by housekeeping.
- The email names the account, the device and the time, and keeps the code out of the subject so
  lock screens don't show it. It contains no link: links would point at an address the reader may
  not be able to reach (`LOCAL_APP_URL` is often local), and mail scanners open links.
- These routes follow the password routes' rules (JSON body, own `Origin`, refused through
  Cloudflare) and exist only while outgoing mail is set up.

### Cloudflare Access (`cloudflare`)

- Access sits in front of Unifeye and adds `Cf-Access-Jwt-Assertion` to every request it lets
  through. Unifeye verifies it on every request: RS256 against
  `https://<team>/cdn-cgi/access/certs`, issuer `https://<team>`, audience in `CF_ACCESS_AUD`, not
  expired, and a non-empty `sub` (service tokens have none and are refused). The `CF_Authorization`
  cookie is never read.
- A valid Access token does not prove the request came through Cloudflare: its holder can attach it
  to a request sent straight to the server, for example from the local network, and keep using it
  after Cloudflare has revoked them until the token expires. So Cloudflare also adds a secret
  request header at its edge (a Transform Rule setting `X-Unifeye-Origin-Secret` to
  `CF_ACCESS_ORIGIN_SECRET`). When the secret is configured, which is required alongside `local`, a
  request carrying an Access token but not the secret is refused outright (`forged`), never treated
  as local. So is a request carrying the secret header without an Access token: Cloudflare forwarded
  something Access did not cover, and that must not reach password sign-in from the internet.
- The request's path decides which identities it may carry:
  - With an Access token (and the secret) it came through Cloudflare. Only the session of exactly the identity in
    that token is accepted; a different identity, a password session or an invalid token is a 401.
    Password sign-in and password links are refused.
  - Without one it reached Unifeye some other way. A Cloudflare session is never accepted there.
    With `local` on, password sessions and password sign-in work, which is how local-network
    access is meant to be used; with `local` off, nothing works without the header.
- `GET /api/auth/login` with a valid token creates the session (and the profile on first use). An
  invalid token goes to the signed-out page; it never falls back to the password page.
- Revocation: Cloudflare stops forwarding requests for a person whose Access session ended or was
  revoked, but sends no notice. Every valid request refreshes the session's validation time, and a
  session not seen through Cloudflare for `CF_ACCESS_RECHECK_SECONDS` (default 300) is suspended,
  which stops its media at the next sweep. The app reloads `/me` every 30 seconds, so an open page
  keeps an active session fresh.
- Sign-out ends the Unifeye session and sends the browser to `/cdn-cgi/access/logout`.
- First administrator: sign in once, read the issuer and subject from `unifeye users`, set
  `BOOTSTRAP_ADMIN_ISSUER` and `BOOTSTRAP_ADMIN_SUBJECT`, restart and sign in again.

### How revocation reaches Unifeye

| Event | Mechanism | Delay until Unifeye knows |
| --- | --- | --- |
| Sign out in Unifeye | Session revoked directly | Immediate |
| Provider session ended or user signed out | Back-channel logout, if the provider sends it | The provider's delivery time |
| User disabled or deleted at the provider | Refresh-token check on a schedule; providers usually send no back-channel logout for these | Up to `OIDC_RECHECK_SECONDS` (default 5 minutes) |
| Access session ended or revoked in Cloudflare | No request carries a valid Access token any more; the session is suspended | Up to `CF_ACCESS_RECHECK_SECONDS` (default 5 minutes) |
| Password set from a link, or changed | Person's sessions revoked directly (all, or all but the current one) | Immediate |
| Sign-in method turned off | Its people are inactive in `Policy` (after the restart that applies the setting) | Immediate |
| Disabled in Unifeye, grant or group change | Policy invalidation | Immediate |
| "See as staff" exited or no longer allowed | Preview ended directly | Immediate |
| Session or preview time limit passes | Noticed by the next request, or by the timer | Up to `REVOCATION_SWEEP_SECONDS` |

Every row ends in the access signal described under [Standing access](#standing-access). Once
Unifeye knows, pages and API calls fail at once and playing media stops within
`REVOCATION_SWEEP_SECONDS` (default 10, maximum 30). Clip downloads and the event feed stop on the
same signal. If the provider is unreachable, no one can sign in,
existing sessions are not extended, and a session that could not be re-validated for
`OIDC_MAX_STALE_SECONDS` is suspended until the provider answers again.

## Media enforcement

1. The browser asks a Unifeye route for live video. The route authenticates the session, resolves
   the effective subject and checks the camera with the policy.
2. Unifeye calls MediaMTX itself with a random ticket bound to session, subject, camera, path and
   transport, valid for 30 seconds and single-use for WebRTC.
3. MediaMTX runs with `authMethod: http` and asks Unifeye's hook before serving any reader. A
   request without a valid ticket is refused even if it reaches MediaMTX directly. The only RTSP
   reader admitted is the relay's own FFmpeg (publisher credentials, internal address), and only on
   the internal `_src` paths described under Sound; no ticket ever names one of those.
4. Each admitted MediaMTX session is recorded with its grant. A sweep re-checks all of them with
   `Access` and kicks failures through the control API. It runs on every access signal and on a
   timer; a signal that arrives during a sweep triggers another one straight after. Readers Unifeye
   does not know about are kicked.
5. HLS is proxied entirely by Unifeye, so every playlist and segment request is authorized again.
   MediaMTX asks the hook only when an HLS session starts (the top playlist, `index.m3u8`); the
   media playlists and segments that follow are served to that session through its cookie. Unifeye
   keeps one relay reader, and so one cookie, per session, subject, preview and stream, and renews
   its ticket every 25 seconds (re-checking the stream limit) without replacing the reader. A new
   reader would have no cookie, and MediaMTX refuses a playlist or segment from one with 401.

WebRTC signalling is proxied; media flows from MediaMTX to the browser over ICE on port 8189
(`WEBRTC_PORT` in Compose), or through a TURN relay (next paragraph). If no media arrives within 4 seconds, the player tears the WebRTC session
down and switches to HLS, and the tab skips WebRTC for 10 minutes (`src/ui/live.tsx`). To test a
network, the camera page takes `?stream=webrtc` or `?stream=hls`: HLS then never tries WebRTC, and
WebRTC never falls back to HLS (it keeps retrying) and does not start the 10-minute pause. It
changes only how the browser receives video; permission checks are the same either way. Tearing down a WHEP session frees its slot at
once, before Unifeye asks the relay to close it, so tiles opened in the same moment (changing views)
are not refused. A tile that stops while its offer is still on its way tears the session down as soon as the
answer arrives, and an offer that fails after the hook admitted its reader frees that slot at once. The per-session limit, 2 × (`MAX_WALL_STREAMS` + 2) (52 by default), is room for two tabs, each with a
full wall plus the player and handovers; it also covers a reload whose old streams are still being
released. Tiles release their streams on `pagehide` too, with `keepalive`, because React does not
unmount on a reload or a closed tab. The limit counts distinct streams (camera and quality),
not relay readers, because an HLS player opens a new relay session each time it loads the top playlist. HLS has no teardown of its own,
so when a tile stops an HLS stream the player sends `DELETE /api/media/live/:id/hls/:q`; Unifeye
kicks that session's readers for the stream and frees the slot at once. Without it the slot stays
taken until the relay closes the idle reader and a sweep notices (30 to 60 s), and changing views on
HLS refused the new tiles. A tile refused for now (429, the stream limit or the rate limit) waits
5 seconds and tries again without counting it as a failed attempt.

**TURN relay (optional, `TURN_HOST`; setup in [turn.md](turn.md)).** coturn with a secret shared with
Unifeye (`TURN_SECRET`). Before opening a WebRTC connection the browser asks `GET /api/media/ice`
(`src/ui/ice.ts`, reused across tiles until 30 minutes before expiry) for relay logins, which
`CoturnProvider` (`src/server/media/turn.ts`) makes from the secret in coturn's `use-auth-secret`
format, valid 12 hours, labelled with a hash of the session, never its id. Someone who can see no
camera gets an empty answer, so a login is never handed out for anything but watching. MediaMTX gets
the relay from Compose (`webrtcICEServers2`, `AUTH_SECRET` mode: it makes its own logins) and
gathers relay candidates too, so the two ends can meet at the relay with no inbound port at
either. The relay forwards encrypted media only; tickets, the hook and the sweep are unchanged, and
kicking a reader ends its relayed stream like any other. `TURN_RELAY_ONLY` sets the browser's
`iceTransportPolicy` to `relay`. Unifeye sends the relay a STUN Binding request every 30 seconds
(`stunPing`); while it does not answer, `/api/media/ice` says `relayDown` and relay-only browsers go
straight to HLS. The diagnostics window's Video relay row asks for a relay address from the browser through each
relay URL with `iceTransportPolicy: "relay"` and no stream, so it tests only this network's path
to the relay and the login; with relay-only it skips the direct TCP test, and skips WebRTC
altogether while the relay is down. Without relay-only, a dead relay makes MediaMTX wait about 8 seconds for its relay
candidates before answering each offer (measured with MediaMTX 1.21.4). MediaMTX's relay setting is
fixed at start-up because changing it through the control API restarts its WebRTC listener, which
drops every WebRTC reader.

**Starting quickly.** A cold start is a chain of waits: MediaMTX connects to the recorder, the
retiming FFmpeg (below, under Sound) probes until the first keyframe and only then publishes, and
the browser waits for the next keyframe, since FFmpeg used the first before the viewer joined.
Production logs (2026-12-07) put FFmpeg's part at 1 to 5 s, 2 s median. Several things shorten it:

- Streams stay open 60 seconds after their last viewer (`KEEP_OPEN` in `mediamtx.ts`), so going back
  to a camera or the wall waits only for a keyframe. A viewer waits up to 15 s for a stream to start
  (`START_TIMEOUT`), longer than FFmpeg's 10 s probe: at MediaMTX's default of 10 s a slow first
  keyframe lost that race and the player fell back to HLS.
- The browser sends its offer at once and its network addresses after the answer, as it finds them
  (trickle ICE: `PATCH` with `application/trickle-ice-sdpfrag`, `openLive` in
  `src/ui/live-connect.ts`). It used to wait up to 1.5 s for all of them first.
- Opening a camera from the wall keeps the wall's playing WebRTC connections for 60 s
  (`handOffLive` and `WALL_KEEP_MS` in `src/ui/live.tsx`) instead of closing them. The camera page
  shows that camera's until its own full-size stream has a picture (at most 20 s), and going back
  to the wall reattaches them all, already playing, instead of starting every tile again. Until
  then they keep arriving in the background, so the wall's bandwidth stays in use for that minute. Unclaimed wall streams are dropped as soon as another wall settles or the viewer leaves live pages. Resting the mouse on a wall tile for 300 ms, or pressing it, opens
  that camera's full-size stream ahead of the page (`prepareLive`); unclaimed, it is closed (or aborted if still starting) after
  8 s or when the pointer leaves. Only one is prepared at a time, and never on touch or while scrolling, where a scroll
  would start streams for nothing. While scrolling a wall, off-screen tiles stop and abort in-flight offers at once, and newly visible rows wait 250 ms after scrolling pauses before starting (`src/ui/wall-streams.ts`). Both are ordinary WHEP sessions with their own tickets, opened
  and counted like any other, so access checks and the stream limit apply unchanged. A connection a
  player took but did not use goes back for 1.5 s, because React may mount the player again at once.

Over WebRTC the player asks the browser to hold `LIVE_BUFFER_MS` of video and sound before playing
them (`holdLive` in `src/ui/live-buffer.ts`, 1000 by default, 0 off, sent to the player in
`/api/me`). Neither MediaMTX nor the retiming FFmpeg paces what it forwards, and cameras send in
bursts: a pause around each keyframe, then the backlog at once. A browser's own buffer is about
50 ms, so every pause showed as a freeze and a jump. The target is set once the first frame is on
screen; set from the start it held back the first picture by the same amount. Both tracks get the same target so they stay
together. It hides pauses shorter than the buffer; longer ones, and video the camera never sent,
still show. HLS is unaffected: its player already holds several seconds. Diagnostics shows how long
each playing stream is actually held.

HLS plays through hls.js wherever it runs, and through the browser's own player only in Apple's
browsers (it uses less battery there, and older iPhones cannot run hls.js) or where hls.js cannot
run. Chrome now offers its own HLS player, but that player can wait forever on a stall without
reporting an error. Either way, a stall watchdog (`src/ui/live-stall.ts`) checks the tile once a
second: if playback has not moved for 3 seconds it jumps to the live edge, and if it is still stuck
5 seconds later it reconnects the tile. Reconnecting for a stall is not counted as a failed attempt,
because a stream that played can stall any number of times. Both steps are logged in diagnostics.

### Sound

Video starts muted, and sound plays only after a viewer clicks the speaker (or presses M in the
player), so browsers' autoplay rules never block a stream. One camera plays sound at a time across
the wall and the player (`src/ui/sound.tsx`); turning one on turns the previous one off.

Whether the viewer wants sound is remembered in the browser (local storage): turning a speaker on
or off sets it. Opening a camera while it is on moves the sound to that camera, so a viewer turns
sound on once rather than for every stream; jumping around the timeline keeps it. If the browser
still refuses to play with sound (typically right after a reload, before any click), the video plays
muted and the sound comes back on the viewer's next click or key press. Only that refusal mutes; a
play interrupted by a seek does not.

Whether a stream has sound is decided in the browser once it plays:

- WebRTC: MediaMTX carries Opus, G.711 and LPCM, not AAC. For a stream without any of those it
  still answers with a placeholder audio track that never sends a packet, so sound counts only when
  packets arrive (the track unmutes). Still muted three seconds after connecting means no audio.
- HLS: the playlist's codecs (hls.js), or the browser's own report for native HLS.
- Recorded video: the browser's report for the MP4.

A camera without sound shows a greyed-out speaker that explains "No audio". While sound is on, a
small meter shows the level actually arriving, so a viewer can tell a quiet room from a problem with
their own speakers. The meter is missing where the browser cannot expose an element's audio
(Safari for HLS and recordings).

Protect stamps its live audio in milliseconds while declaring a 16 kHz (AAC) or 48 kHz (Opus)
clock, so its timestamps run 16 to 48 times too slow. Browsers play the first fraction of a second
and then discard nearly every packet as late: a moment of garbled sound, then silence. For a camera
with a microphone (`featureFlags.hasMic`), the relay therefore takes two paths (`mediamtx.ts`):
MediaMTX pulls the camera into `<path>_src` as before, keeping the certificate fingerprint check,
and an FFmpeg it starts on demand reads that path over loopback RTSP, copies the video, decodes the
camera's first audio track and re-encodes it to AAC (for HLS) and Opus (for WebRTC) with timestamps
counted from the samples, then publishes `<path>`, which is what readers get tickets for. FFmpeg
probes until it has seen the first video frame (up to 4.5 s) inside a small retry wrapper that waits
0.5 s between tries. `<path>_src` closes 200 ms after FFmpeg stops reading it (`SRC_CLOSE_AFTER`),
not after `KEEP_OPEN`: the recorder sometimes answers a new connection with sound and no video at
all, and a lingering `_src` handed that same dead connection to every retry. Closing at once and
retrying in the wrapper (instead of waiting for MediaMTX's 5 s restart delay) lets up to four fresh
recorder connections run inside one 20 s start timeout (`START_TIMEOUT`). It adds one small FFmpeg
process per stream being watched. Cameras without a microphone are pulled directly, as before.

MediaMTX lists both sound tracks in its top HLS playlist as choices in one group, and adds "opus"
to the stream's codecs. Apple's player (Safari, iPhone) refuses such a playlist outright, so the
relay leaves only the default track, the AAC one, in the playlist it hands back
(`onlyDefaultAudio` in `mediamtx.ts`). HLS players only play the default track anyway.

### Video straight from the camera

Protect re-streams cameras made by someone else (adopted over ONVIF) with a broken sound track: its
Opus timestamps run about 48 times too slow, and on Reolink cameras the recorder's live stream then
drops every other two-second group of pictures. Recordings are not affected. For those cameras, an
administrator can switch live video to come from the camera itself (Admin > Live video):

- Protect's camera record keeps the camera's own stream addresses without a login
  (`thirdPartyCameraInfo.rtspUrl` for the focused player, `rtspUrlLQ` for wall tiles). Only cameras
  with a plain `rtsp://` address offer the switch (`ProtectCamera.direct`, cached in the camera meta).
- The login is `DEFAULT_CAMERA_USERNAME` / `DEFAULT_CAMERA_PASSWORD`, or the camera's own from the
  `camera_direct` table, whose password is encrypted with `TOKEN_ENC_KEY` and never sent to a browser
  or written to the audit log.
- Turning it on (or saving a login while on) first asks the camera to describe both streams
  (`checkRtsp` in `src/server/protect/rtsp-check.ts`: one RTSP DESCRIBE per stream, answering a
  Basic or Digest challenge, on one connection; no video is read). A wrong login, an unreachable
  camera or video other than H.264 is refused with a plain message instead of becoming a blank tile.
- `Media.issue` asks `DirectVideo` (`src/server/media/direct.ts`) for the login and the adapter for
  `directSource`; the relay sets up the same two paths as for the recorder, with the camera address
  in `<path>_src`. Sound always goes through the retiming FFmpeg, which also turns the camera's AAC
  into Opus for WebRTC. Permission checks, tickets and the sweep are unchanged: only the source moves.
- If a stream read from the camera fails (a WebRTC offer that finds no stream, or an HLS playlist
  that does not load), that camera goes back to the recorder's stream for two minutes, so the
  player's retry plays. Saving the camera's settings again tries the camera at once.
- The WebRTC offer and every HLS response carry `x-video-source`: `camera`, `recorder`, or
  `fallback` (switched to the camera but using the recorder right now). The player's "Live" popup
  shows it as the source. It is sent only after the camera check, so it reveals nothing extra.
- One MediaMTX pull per stream is shared by every viewer and closes ten seconds after the last one
  leaves, so a camera serves at most two extra connections however many people watch it.

Not every camera can do this: UniFi cameras, and any camera whose record has no plain RTSP address,
only ever stream through the recorder, and the switch is not offered for them. This is decided per
camera on every sync, not by brand. If a camera that was switched on stops offering it (replaced,
re-adopted, or moved to a recorder-only connection), `directSource` returns nothing and viewers get
the recorder's stream; Admin keeps listing it so it can be switched off.

Talking to the camera reads video only; Unifeye never changes camera settings.

### The relay seam

Everything Unifeye says to MediaMTX goes through one interface, `Relay` (`src/server/media/relay.ts`):
set up a stream, create, trickle and close a WHEP session, fetch an HLS file for a reader, list and
kick readers, report health. The gateway (`Media`) receives a relay through its constructor and
keeps the decisions:

| State | Owner | Why |
| --- | --- | --- |
| Tickets | Gateway | They are the capability the hook checks. |
| Admitted readers (relay reader id and grant) | Gateway | The sweep re-checks them with `Access`. |
| WHEP resource and its grant | Gateway | Only the session that created it may trickle or close it. |
| HLS entry per session, subject, preview and stream: grant, expiry, the relay's reader | Gateway | Re-issued every 25 seconds; dropped by the sweep when its grant stops holding. |
| HLS session cookie, redirect following | MediaMTX adapter, inside that reader | MediaMTX mechanics. The cookie lives exactly as long as the ticket it was obtained with. |
| Which paths are already configured | MediaMTX adapter | Saves a control API call per request. |

The adapter (`src/server/media/mediamtx.ts`) is the only file that knows MediaMTX's URLs, the
Bearer-ticket convention, the WHEP `location` format, and the auth hook's body, usernames and
internal `_src` paths. It remembers how each path was configured. MediaMTX 1.21.4 answers a path
it no longer has with HLS 500 or WHEP 400 whose body says "is not configured" (never 404). That
answer drops the one stream, creates it again through the control API and retries the request
once. The same happens for any control API response with that text. The health check, run at
startup and on each revocation sweep, reads `started` from `GET /v3/info` and the names from
`GET /v3/config/paths/list` (configured paths, including on-demand ones nobody is watching). A new
start time, or a remembered path missing from that list, creates it again. The whole cache is
still dropped when a request cannot connect or the health check fails, and one stream is dropped
when MediaMTX answers 404 to a WHEP offer or an HLS playlist (the path exists but nothing is
publishing, or a segment aged out). A dropped path is configured again the next time a ticket is
issued for it.

In the other direction, the relay asks the gateway before admitting a viewer, as a relay-neutral
`ReaderRequest` (reader kind, stream, ticket, reader id) answered by `Media.admit`. MediaMTX asks
through its auth hook, which arrives at `POST /mediamtx-auth` on a separate listener
(`src/server/media/hook-server.ts`, `HOOK_HOST` and `HOOK_PORT`, 3001 by default).
`authorizeHook` in the MediaMTX adapter checks the hook secret, answers MediaMTX's own traffic (its
control API, and the FFmpeg it runs, with the publisher login from a loopback or private-network
address, which may publish a camera path and read only its internal `_src` path over RTSP), refuses every other protocol and action, and hands viewers reading
over WebRTC or HLS to the gateway. The hook is not served on the web
port at all, so it cannot be reached through whatever reverse proxy or tunnel is in front of
Unifeye; the hook port is never published. Every call must still carry `MEDIAMTX_HOOK_SECRET`.
Production refuses to start unless both MediaMTX secrets are at least 32 characters. If the hook
port cannot be opened, start-up aborts, since no video could play without it.

Tests use an in-memory relay (`src/server/testing/relay.ts`). It admits no reader without asking
`Media.admit`, tracks readers so listing and kicking work, and can be switched to unreachable. It
is a model of what Unifeye can observe, not of MediaMTX itself.

## Diagnostics

When the app hits an error it can't recover from, `src/app/[[...slug]]/error.tsx` shows "This page
couldn't load" (the same words as Next's own page) and sends the error's message, stack, page and
browser to `POST /api/client-error` (signed-in, CSRF-checked, `write` rate class), which writes them
to the server log as `browser error` with the user id, cut to size. Nothing is stored.

A live tile that gives up on WebRTC (no connection within the time limit, the connection failed,
the offer got no answer, or the relay is down) sends what it saw to `POST /api/client-webrtc`
(same checks), logged as `webrtc failed`: the reason, ICE and connection state, how long it waited
after the answer, whether the page went to the background meanwhile (phones pause it there), the
kinds of address the browser found and the relay offered (`udp relay`, `tcp host`, …), the network
type when the browser tells, the page and the browser. A tab sends at most three a minute, since a
wall fails many tiles at once. These failures otherwise only reach the person's own Diagnostics.

Every signed-in person can open Diagnostics from the menu on their name in the sidebar
(`src/ui/diagnostics-dialog.tsx`). It checks how live video reaches this browser and can copy a
plain-text report. Two routes serve it, both signed-in only:

- `GET /api/diagnostics`: the server's clock, the recorder's state (as `/me` already shows), whether
  the media relay answers, the caller's session's open live streams (counted as the stream limit
  counts them, split by WebRTC and HLS, against the stream limit), the session's use of each
  per-minute rate class with its limit and seconds to reset, the app version from `package.json`, the
  commit the build was made from (`GIT_SHA`, set by the image build; outside production, the
  checkout's HEAD) and whether a newer version exists. That last answer comes from
  `src/server/version.ts`: at start-up and every six hours it asks GitHub for the newest release
  and how the running commit compares with it (with `main` while there are no releases; by version
  number when the commit is unknown). The route only reads the remembered answer and never goes to
  the network. `UPDATE_CHECK=off` turns the check off.
  Only the caller's own session: nothing about other people, no configuration values beyond the limits
  that apply to the caller. The stream list names a camera only if the effective subject may see it
  (`Media.sessionStreams`, filtered through the policy). It is a read, so it works during "See as
  staff"; the counts are then the administrator's session's, which the preview shares, while the
  camera list is the previewed person's view of them.
- `GET /api/diagnostics/download?bytes=N`: random (incompressible) bytes for a download-speed sample,
  `no-store`. The size is capped at 4 MB whatever is asked; each request counts as `media` and also
  against `speedtest` (10 a minute per session).

The window's tests use the normal media routes, so they go through the same authorization and limits
as tiles:

- WebRTC is tested twice, over UDP and over TCP, by filtering the WHEP answer's ICE candidates to one
  transport before applying it. Each test session is released (`DELETE` on its WHEP resource) when it
  ends, fails, or the window closes.
- HLS fetches the top playlist, the first video playlist and its newest segment. It prefers a stream
  the session already holds (so no extra slot is taken), and releases the stream
  (`DELETE /api/media/live/:id/hls/:q`) only if the test opened it and no tile in the tab has started
  it since, because that release ends every HLS reader the session has for the stream.
- The Browser row (`browserRow` in `src/ui/diagnostics.ts`) is green when the browser can play live
  video here: it has WebRTC or a way to play HLS (Media Source or native HLS), muted video may start
  on its own, and it is no older than `MIN_BROWSER` (judged by the system version on iPhone and iPad,
  where every browser runs on Safari). The autoplay test (`src/ui/autoplay-probe.ts`) asks Firefox's
  `getAutoplayPolicy`, and elsewhere plays an embedded one-frame clip muted; only a `NotAllowedError`
  counts as blocked. A refusal (iOS Low Power Mode, Safari's "Never Auto-Play") leaves every tile
  waiting, so the verdict names it.
- The tab keeps, in memory only (`src/ui/diagnostics.ts`), the last 50 problems (failed API requests
  with their `x-request-id`, WebRTC timeouts and switches to HLS, HLS player errors, tiles that gave
  up), the 429s of the last 10 minutes, and a registry of the live tiles with their peer connection or
  HLS player for statistics. "Try now" ends the tab's 10-minute WebRTC pause (`resumeWebrtc` in
  `src/ui/live.tsx`); tiles use WebRTC again on their next connection.

## "See as staff"

The administrator stays the authenticated actor. A preview is a server-side record tied to the
administrator's session, with a token held per browser tab and sent explicitly on each request. All
reads use the subject's permissions through the normal policy, including media. Streams and clip
exports started during a preview carry its id and stop when it ends. All writes are refused. Entry, exit, timeout and denied attempts are audited with both identities. A forged,
foreign or expired token fails the request; it never falls back to the administrator's access.

## Recorded playback

Time is cut into fixed windows (`PLAYBACK_WINDOW_SECONDS`, default 60, aligned to the epoch). A seek
loads only the window containing the chosen moment and starts at the right offset. The player first
asks for the window's description (`GET /api/cameras/:id/playback/info`), then loads its video
(`GET /api/cameras/:id/playback`, and `?layer=high` for an adaptive window's high-resolution file). While a window plays, the player buffers the next one in hidden
video elements and swaps it in, so playback continues without a black gap (the next window is
buffered only once it is fully recorded; near live, the old load-on-end path still applies). Windows
are cached on disk within a size and age limit. A window built while the recorder failed part of the
way (an export failing, or a segment list or the stamps missing although this recorder has given
them since start-up: `Recorded.degraded`) is kept for two minutes only, then fetched again by the
next request for its description; until that succeeds the old one is served. Requests for a window's
files never fetch it again, so a player's files match the description it has (a second viewer
asking for the description after the two minutes can still replace the files under the first). A seek that is abandoned cancels its export if nobody
else is waiting for it. Clicking an event starts `EVENT_PREROLL_SECONDS` (default 5) before it.
Playing a window (fetching descriptions, buffering the next one, stepping through entries, handing
over) lives in `RecordedVideo` (`src/ui/recorded-video.tsx`), which the player and the wall share;
a seek mounts a fresh one.

The recorder exports a plain run of GOPs (a keyframe and the frames that follow) with no times
inside, starting with the last keyframe at or before the requested time: the window's lead, which
the window before ends with. The description's `entries` say in what order to play the window's
files and which wall-clock time each stretch shows (`src/server/media/timeline.ts`):

- `base`: the base file plays.
- `over`: the base plays and the high-resolution file runs in step over it (an adaptive window).
- `insert`: the high-resolution file plays on its own while the base waits: a moment the base lacks.

Every frame of both files appears in exactly one entry, so nothing recorded is left out. Lead entries
come first and are flagged. Wall-clock times come from the recorder's segment lists (see below); a
seek picks the entry that shows the chosen moment, and the time on screen is read from the entry
playing. The description also carries `seams`, the keyframe hashes of each file's first and last
GOP. The recorder exports the same GOP byte for byte every time, so when a window's first base GOP is
the last GOP of either of the window before's files, playing on skips the leads; otherwise the base
lead plays too (`startAfter` in `src/server/media/timeline.ts`, which saved clips share). The next
window's files wait in hidden elements at that entry. These decisions live in
`src/ui/recorded-playback.ts`: one state object (`Playback`: the window playing, the cursor in its
entries, whether it began with a seek, whether the high-resolution order is still to come) is stepped
on every animation frame by `stepPlayback`, which starts a new window with a seek, swaps in the full
order when it arrives (from where the base is, or from the moment asked for if only the high file has
it and less than 10 seconds have been shown since the seek), and plays the entries (`stepEntries`). A hand-over (`handOver`) records the window it came
from, so a frame of that window that runs before the player catches up does nothing. `RecordedVideo`
(`src/ui/recorded-video.tsx`, shared by the player and the wall) only wires them to its video elements. Choosing a clip's ends on the timeline follows the rules in `src/ui/trim.ts`.
Dragging along the timeline does not seek: the video pauses and a full-size still from the recording
follows the playhead (`StillFeed` in `src/ui/scrub-still.tsx`: one request at a time, at most one every
250 ms, always for the latest moment). Letting go seeks once, and the still stays up until the video
plays from there. A spot the timeline knows was not recorded says so instead of showing a still.
Resting on one window while dragging for `SCRUB_PRELOAD_MS` (default 500, 0 off) asks for its
description (`WindowWarmer`), which starts the export; moving to another window cancels it. After
letting go it is kept for three seconds, so the seek joins the same export instead of starting over.

The timeline's recorded ranges (`GET /api/cameras/:id/recordings`) come from the adapter's
`recordingRanges`. The real adapter builds them from the recorder's segment lists for both channels,
so they are `exact` for gaps of about 20 seconds and more; shorter holes are only known from the
windows the player has loaded. Since entry times are exact, a gap between one entry's end and the next
one's start is a hole: the recorder has nothing there, and playback runs straight on past it.
`RecordedVideo` reports both. `windowHoles` (`src/ui/recorded-playback.ts`) lists a window's holes
(gaps of 1.5 seconds or more between the entries that play, and at its edges; a window with nothing
is one hole) once its final description arrives, and the player cuts them out of the timeline's bar
(`cutHoles` in `src/ui/timeline.ts`), skipping those narrower than half a pixel. It keeps them only
for windows within six hours of the latest one, and never asks for a description just to learn its
holes, since that makes the recorder export video. `skipped` notices, step by step, when the time on
screen moves on two seconds or more beyond what playing on at the current speed accounts for (never
at the start, after a seek, when the high-resolution order arrives or while paused). The player then
shows a short note ("8 seconds not recorded"); a skip of a minute or more pauses playback on a screen
saying nothing was recorded until then, with Keep playing and Go live. When a whole window has
nothing while playing on and the timeline shows footage starting within a minute, the player seeks on
to it with the same note, but only once in a row: landing on nothing again shows the screen. Footage
a minute or more away is offered as "Skip to". The wall leaves both callbacks out.

### Rewinding the wall

The wall's Rewind button opens a timeline in place of its dock (`src/ui/wall-rewind.tsx`). It shows
when any camera on screen recorded (their ranges joined) and their events. Every tile plays the same
moment: one seek remounts every tile's `RecordedVideo` at that moment. As live, the first
`MAX_WALL_STREAMS` tiles on screen play (the rest show a still until someone points at them),
from the low-resolution recording alone (`low=1` on both playback routes, `lowOnly` in
`fetchRecorded`): an adaptive camera's window is then one low-channel export with its stamps, with no
high-resolution export, placement or second video to keep in step, and is cached apart from the full
window. Channel 0 is exported only where the low channel has nothing; moments only the high channel
holds are left out on the wall. Opening a tile plays the full recording. Tiles within a screen above
or below are got ready ahead (`src/ui/wall-warm.ts`): once every tile on screen plays, the four
nearest that do not play have their window's low-resolution description asked for (and the next
window's, within 20 seconds of its end), which has the server export and cache it without the browser
downloading anything, so scrolling to them starts them from the cache. A tile that moves away has its
request cancelled. The timeline's drag preload warms them too. On the live wall and when rewinding, pointing
at a tile that is not playing (one past `MAX_WALL_STREAMS`, or one the visibility check missed)
starts it; the two most recent stay started until no part of them is on screen, within the two
streams per tab the session limit leaves beside the wall. The wall's time is
the median of the playing tiles' times, and a tile more than three seconds off is moved back to it, at
most once every ten seconds. A tile that starts playing later (scrolled into view, a filter changed)
starts at the wall's time. Dragging works as in the player, with stills on every tile on screen, paced
to about ten a second across the wall; the stills stay up until each tile plays. The wall has no Save
clip. Opening a tile opens that camera at the wall's moment, and the moment is kept in the wall's
address (`at`) so coming back carries on from it. Switching views keeps the timeline open at the same
moment: each view remounts the wall, and the new one picks up the state the old one left. Go live closes
the timeline; dragging to its right edge goes live and leaves it open.

Adaptive recording (Protect records the low channel, and the high channel around motion) is handled
in one module, `src/server/media/recorded.ts` (`fetchRecorded`), which playback windows and clip
pieces share; the Protect adapters only export one channel as asked and list its segments. It hands
the times and the order to the placement module, `src/server/media/placement/`, whose one function
`placeStretch` takes the window and each file's GOPs, segment list and thumbnails, and returns the
entries and a trace of what it found (keyframe times, picture jumps, matches). Every weight and
threshold it uses is in one settings object, `PLACEMENT`. Its other files (`pictures.ts`, `clock.ts`,
`order.ts`) are its implementation; nothing else imports them, and its tests and
`scripts/adaptive-eval` go through `placeStretch` too.

- **The recorder's own times (stamps).** An export has no times inside, but Protect's playback
  stream (the websocket its own timeline player uses, `/proxy/protect/ws/playback`) sends the same
  GOPs, almost always one fragment each, and every fragment says when its first frame was recorded
  and how long each frame runs. `recordedStamps` (`src/server/protect/playback-stream.ts`) reads only
  those times; the media still comes from the export, whose GOPs they are matched with one to one (a
  fragment that starts without a keyframe continues the GOP before it; a keyframe further into a
  fragment, where a camera started a GOP early, is a GOP of its own in the export and is timed from
  the frames before it). The stream is not part of Protect's published API: when it
  fails, or its count does not fit the export, everything below marked "without stamps" applies
  instead. The mock recorder gives stamps too.
  - The low channel's stamps follow the camera to within about a second and show every hole in the
    recording, so they are the timeline: base times are exact, and a hole is a hole.
  - The high channel's stamps cannot be used as they are. On third-party cameras the recorder's clock
    for that channel can run ahead of the camera (seen while the recorder was losing packets; one that
    keeps up stamps within a second), so a GOP is stamped late (its lag): the lag grows as
    footage is written and across stalls, and at about 32 seconds the recorder starts again near
    zero, after leaving out about half a minute (measured with `scripts/adaptive-eval`; see
    `docs/verification.md`). Protect's own player lays the high channel over the low one by these
    stamps, so it shows high-resolution pictures from up to half a minute earlier.
  - The high channel's stamps are not always in order: the recorder now and then stamps a GOP a
    little before the one ahead of it. A step back of up to `PLACEMENT.lag.stepBackSec` is used
    anyway (a break in the search below); only the low channel's must be in order. Where channel 0
    has no GOPs of its own (its export is the low pictures), the stream sends no stamps for it, and
    that is no failure.
  - Placement with stamps (`placement/stamped.ts`) therefore finds one thing: how late each high
    GOP's stamp runs. A search over the GOPs in order treats a run of GOPs that follow on as one rigid
    piece, allows breaks, stalls and the recorder starting again as measured, and scores each GOP's
    keyframe against the low frame at the time its lag gives it (or a fixed score where the low
    channel has a hole). Two rules keep that search from inventing a lag. A hole never scores above
    the GOP's own best match, and a GOP that matches nothing (a still scene) is left to its stamp and
    neighbours. And the stamps are taken to be on time (within `PLACEMENT.lag.onTimeSec`) unless
    running late fits the pictures clearly better (`clear`). The order is then built by time alone: `over` where both channels have the
    moment, `base` or `insert` where one does.
  - A GOP recorded inside a window can be stamped after it, so the high channel is exported up to
    `highReachMs` (the largest lag searched) past the window's end, and the pictures are compared
    with a longer low-channel export reaching as far before and after (the context, only looked at).
    High GOPs recorded before or after the window are left to the windows there, so each moment is
    played by exactly one window. Only the part of the base's first GOP before the window is flagged
    as its lead.
- **Video clock.** Some cameras' low channel exports with a video clock that runs fast (a 60-second
  window holds about 38 seconds of video beside 60 seconds of audio), which made the picture race
  ahead and then freeze. The base export is retimed before anything reads it: the video frames are
  spread evenly across the audio's span with an FFmpeg stream copy (`retimeVideoToAudio` in
  `src/server/protect/ffmpeg.ts`). Files that are already consistent are left alone. The
  high-resolution file is never retimed: its sound is stored apart from its picture and drifts from it.
- **Which channels.** The two channels take turns, with gaps in both, and overlap in places. A
  channel 0 export where high resolution is missing returns the low pictures instead, joined, with
  nothing saying where time is missing. Unifeye asks the recorder which stretches each channel holds
  (`recordedSegments`: Protect's `playback-history`, each segment from the first keyframe of a
  recorded run to its last, with gaps shorter than about 20 s left out) and exports only what is
  needed (`channelsFor`): channel 0 alone when the low channel lists nothing in the window, the low
  channel alone when the high one lists nothing within a minute of it, and both otherwise. The rule
  leans towards both because the high lists are off by many seconds: trusting them to say the high
  channel covers the window lost low-only seconds at the edges of motion. When a segment list is
  missing from a recorder that has given lists and stamps since start-up (a list failing for a
  moment), both channels are exported and placed by the stamps. Without segment lists or stamps, channel 0 is exported first and the low
  channel added only when channel 0 comes back more than a second short and the low one is longer
  and smaller.
- **Times, without stamps.** The base's keyframes get wall-clock times by fitting its GOPs into the low channel's
  segments: a small search over which GOPs belong to which segment, with time hidden inside a
  segment placed where the picture jumps, or spread evenly when nothing says where.
  The high channel's segment lists are not reliable (off by 6 to 30 seconds on the recorder tested),
  so they serve only where pictures say nothing.
- **Placing the high-resolution file, without stamps.** Each high GOP is placed on the base by its picture:
  small grey thumbnails of every base frame and every high keyframe,
  without the top and bottom bands where cameras draw their clock and name, compared both as they
  are and minus each channel's usual picture. A search keeps placements moving forward, rewards runs
  of GOPs that agree, and leaves a GOP unplaced unless it clearly beats every other moment. Placed GOPs
  become `over` entries. Unplaced ones become `insert` entries in a hole of the base (a picture jump
  or a skip in its times), chosen by how well the GOPs match the frames at the hole's edges and by
  their own recorder times. Placed GOPs also pin the high file's times where its segment list hides
  a gap. No burned-in clock is read: cameras need not show one.
- **Early answer.** The high-resolution export is larger and placing it takes a moment, so
  `info?early=1` answers as soon as the base is ready, with entries for the base alone and
  `pending: true`. The player starts on the base and asks again for the full order; when it arrives,
  playback carries on from where the base is, so nothing plays twice. Only shortly after a seek to a
  moment the high file alone has does it restart there.

The player shows the high-resolution file only once it has the right frame; sound comes from the base
alone, so inserts are silent. Without a usable high-resolution file, inserts are skipped and overs
play as the base.

Saved clips can be up to `CLIP_MAX_SECONDS` long (default two hours). The UniFi adapter streams
every export (playback windows and clips) from the recorder straight to disk over a second
sign-in of the same Protect account, because the library's transport holds whole responses in
memory. A clip job may run for ten minutes plus the clip's length before it is dropped; once ready it
stays downloadable for ten minutes. Each session prepares at most two clips at a time.

The recorder builds a whole export before it sends the first byte, so one request gives no progress.
A clip longer than five minutes is therefore exported in five-minute pieces,
`CLIP_EXPORT_PARALLEL` at a time (default 3), and joined with an FFmpeg stream copy
(`exportPieces` in `src/server/media/recordings.ts`). Each piece starts with its lead, which the
piece before ends with. Where a piece carries on is decided as playback decides it (`startAfter`),
from what the piece just before really was: past its leads when its first base keyframe is the same
GOP as the last one of either of that piece's files (by keyframe hash), else from its base lead; the
high lead is never kept, as it can be a moment from long before. A plain piece is joined from that
point. An adaptive piece is rendered from it, which needs the piece before to be fetched (not
rendered), so pieces still render side by side; only base keyframes count there, since the piece
before may yet fall back to its low channel. A piece with nothing recorded, or one the recorder kept
failing, is left out, and the piece after it then keeps its lead.

The recorder can fail an export without meaning "nothing recorded": the UniFi adapter reports a 5xx,
408 or 429 answer as `RecorderBusyError` and keeps 404, other refusals and near-empty bodies as
`NoRecordingError`. A clip piece whose export fails for any reason other than "nothing recorded" is
tried twice more, after 10 s and then 30 s (`exporter` in `recordings.ts`); playback windows are not retried. A
piece the recorder still fails is left out rather than failing the whole clip, and a clip where no
piece could be exported fails with "The recorder is busy". When the job finishes, the clip's real
length is stored (`duration_ms`). If the time its pieces cover (from their entries, `coveredMs`) is at
least 5 s (or 1%) less than asked, `gap` says why: `busy` when a piece was lost to recorder failures,
otherwise `unrecorded`. The dialog then says that part of the time is missing, and gives the real
length when the file is shorter than asked (moments only the high resolution has can make it longer). The job reports the share of pieces
done, and the status route adds a rough time left (average piece time, times the pieces left, divided
by the parallel count). When the job is ready the browser starts the download on its own, and the
dialog stays open with a way to download it again.

With adaptive recording, each piece is fetched as playback windows are (`fetchRecorded`). A clip
needs one file, so `fetchRecordedFile` renders the entries in order (`renderEntries` in
`src/server/protect/ffmpeg.ts`): base stretches scaled up and repeated to the high frame rate,
high-resolution stretches as they are, in one FFmpeg run, with the base's sound under base and over
entries and silence under inserts. This re-encodes the whole piece at full size. If rendering fails,
the piece is saved as the low channel alone, so only the moments the low channel lacks are missing.
If channel 0 has nothing for a piece, the low channel is tried before the piece is left out.

Pieces can still differ in size: one recorded only in low resolution (640x480 at 7 fps on the camera
tested) sits next to combined or high-resolution ones, and a player resizes its picture at every change. With
`CLIP_MATCH_RESOLUTION` (on by default), `SizeMatcher` (`src/server/media/match-size.ts`) reads each
piece's picture sizes as it arrives (keyframes only: a size can change only there) and keeps the
largest seen as the target. A piece with any smaller picture is re-encoded to the target, scaled to
fit with black bars when the shape differs, one piece at a time while the others download. If a
later piece is larger still, the resized ones are redone from their originals. Each frame keeps its
time and the video its timescale, so a resized piece takes the original's place in the join and the
cut points do not move. The encoder is chosen once per process (`src/server/protect/encoders.ts`):
a GPU that passes a short test encode (VAAPI, NVENC, VideoToolbox), else libx264 or libx265 to
match the camera's codec. A GPU encode that fails is retried on the CPU, and a piece that cannot be
resized is joined at its own size, so the clip still saves. Progress counts the resizes, and the time
left is the larger of the downloads' estimate and the queued resizes'.

Times are UTC in storage and transport and shown in a selectable zone. Day boundaries follow the
zone, so a day is 23, 24 or 25 hours long around daylight-saving changes.

## Events and detections

Events come from the recorder: history through the private `/events` query, new ones through the
realtime packets (`src/server/protect/unifi.ts`). Unifeye asks for motion, doorbell rings, zone and
line detections, sound detections and lingering (`smartDetectLoiterZone`). If the recorder refuses
lingering or the camera filter with a 400, Unifeye tries without each, remembers what it refused and
logs it once.

Each event carries `types`, everything the recorder detected, and `type`, the most telling of
them. The order is fixed (`EVENT_TYPES` in `src/server/protect/types.ts`): doorbell, alarms (smoke,
carbon monoxide, glass breaking, burglar alarm, siren), licence plate, face, package, person,
vehicle, animal, other sounds, unknown sound, lingering, motion, other. A person seen with a package
is `["package", "person"]`; a person lingering is `["person", "loiter"]`. The timeline and the
activity card's dot use `type`; the card's title lists the first two.

Detection names are read loosely: lower case, letters only, without the `alrm` prefix sound
detections carry, so `alrmSmoke` and `smoke` are both a smoke alarm. A sound Unifeye does not know
becomes `audio` ("Sound"), any other unknown detection `other`, and each unknown name is logged once,
so it can be added. A camera's `eventTypes` come from its `smartDetectTypes` and
`smartDetectAudioTypes` feature flags (plus `audio` when it detects any sound) and its lingering
zones.

A type filter matches an event when any of its types is wanted; `audio` means any sound. Filtering
never changes which cameras are asked about, so counts and "has more" still reflect only cameras
the subject may see.

Face recognition names and licence plate numbers are not read yet.

## Known risks

- Timeline previews (a still from the recording under the pointer) depend on Protect's
  `recording-snapshot`, which on Protect 7.3.74 answers "Recording not found" for most third-party
  cameras even where a recording exists (37 of 42 on 2026-11-17). Unifeye stops asking for a camera
  that has never given one after three misses, for 30 minutes, and the player then shows only the time
  (and, while dragging, the paused video, dimmed).
- Recorded video, historical events and thumbnails use Protect's private HTTP API, which the
  `unifi-protect` library does not cover and Ubiquiti does not document. They may change between
  Protect releases. Adaptive playback also relies on `playback-history` (each channel's recorded
  segments); without it, the files alone decide which channels to export, and wall-clock times run on
  from the lead, so time missing inside a window is not skipped on the timeline.
- Placing an adaptive recording's high-resolution GOPs depends on their pictures. In a still scene,
  where every moment looks alike, GOPs stay unplaced and play as inserts where their recorder times
  point, which can show a moment a few seconds out of order (never leave one out). See
  `docs/verification.md` for measured rates.
- The names the recorder uses for sound detections, and the lingering event type, come from
  community clients, not the `unifi-protect` library, and are unconfirmed. A wrong name shows the
  event as "Sound" or "Other" and logs the name once; it never hides or adds an event.
- No endpoint for recording gaps is known. On a real UNVR the timeline shows the overall recorded
  period, and a gap shows up as "Nothing recorded" when you seek into it.
- Live video needs an RTSP stream already enabled on the camera in Protect. Enabling one would be a
  write, so Unifeye does not do it.
- Live sound depends on rebuilding Protect's audio timestamps (see Sound). If a Protect release
  fixes them, the rebuild is still correct but no longer needed. Audio timing counts samples from
  the start of each stream, so sound and video may drift apart slightly over a long session. H.265
  cameras play only in browsers that support it.
- With `cloudflare` alone and no `CF_ACCESS_ORIGIN_SECRET`, someone who can reach the server
  directly can replay their own Access token until it expires, even after Cloudflare revoked them.
  Set the secret, or make sure the server is reachable only through Cloudflare.
- With `cloudflare` and `local` both on, password sign-in is open to anyone who can reach Unifeye
  without going through Cloudflare. Keep the server reachable from outside only through Cloudflare
  (Tunnel or firewall rules), so that path is the local network. The sign-in rate limit is keyed on
  the last `X-Forwarded-For` address, which a client that reaches Unifeye directly can still set;
  the per-username lockout does not depend on it.
- Password lockouts are kept in memory. A restart clears them. Anyone who knows a username can keep
  it locked by guessing wrong once every 15 minutes; locks are audited, and the operator can always
  issue a password link from the command line (using it clears the lock). Someone can also fill
  the password-check queue to make sign-in answer "try again in a moment" for everyone; the
  per-address rate limit (spoofable by a client that reaches Unifeye with no proxy in between) is the only
  brake on that.
- SQLite means one application instance on local disk. Running replicas or placing the database on
  a network filesystem is not supported.
