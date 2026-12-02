# Self-hosting Hiroba

Hiroba is built **self-host first** (NFR-10). The server is a single static binary
that holds no media and needs no database, no SFU, and no external services. A
small VM, a Raspberry Pi, or a spare box is plenty for a team of ~10.

## 1. What you are running

Only the **server** is self-hosted. It:

- accepts WebSocket connections at `GET /ws`,
- holds one org (tenant) with a lobby plus team spaces, and an org-wide roster,
- relays per-space positions (~12 Hz), presence/status (join/leave/away/DND/
  in-call), proximity decisions, cross-space paging, and the WebRTC signaling
  handshake,
- exposes `GET /health` → `ok` for liveness checks.

It runs as a **single configured org in guest mode** by default: anyone who
connects joins that org with the name/color they pick (no accounts, no database).
That is the recommended self-host setup and the rest of this guide assumes it.

The same binary also supports optional pieces when you want them (all off by
default):

- **OAuth/OIDC auth** — set `HIROBA_AUTH=jwt` (shared-secret) or `oidc` (verify
  tokens against a provider's JWKS). See [§6](#6-authentication-optional).
- **Multi-tenant** — once auth is on, a verified token's `org` claim selects (or
  creates) its tenant; tenants are fully isolated. Guest mode is single-org.
- **TURN credential issuance** — `GET /ice` mints short-lived coturn credentials.
  See [§5](#configuring-ice--turn-servers-on-the-client).
- **Org / space catalog / chat persistence** — set `HIROBA_DB` to a
  SQLite path so orgs, space catalogs and the notes pinned to each space's
  board survive restarts (see [§4](#4-configuration)). Live
  presence (online status, positions) is always ephemeral.
- **Chat attachments** — set `HIROBA_FILES` to a directory and members can
  attach files and images to chat messages (see
  [Chat attachments](#chat-attachments)). Off by default.

Org invites, billing, and admin roles are part of the managed hosted edition and
are not included in this repository.

**Audio never reaches your server** — clients connect peer-to-peer (WebRTC mesh).
Your server's job is light-weight control traffic only, so resource use stays tiny
even with everyone connected all day.

Each user runs the **desktop client** themselves and points it at your server URL
(see [Connect the app](#connect-the-app)).

## 2. Get the server

Three ways to the same `hiroba-server`; pick one.

**Container image (recommended).** Built for linux/amd64 and linux/arm64 on
every release, tagged with the release version (`:0.2.2` for v0.2.2) and
`:latest`:

```bash
docker pull ghcr.io/ludo-technologies/hiroba-server:latest
```

**Prebuilt Linux binary.** Every GitHub Release carries
`hiroba-server-linux-x86_64` and `hiroba-server-linux-aarch64` (plus
`SHA256SUMS`). They are statically linked and run on any Linux distribution:

```bash
curl -LO https://github.com/ludo-technologies/hiroba/releases/latest/download/hiroba-server-linux-x86_64
chmod +x hiroba-server-linux-x86_64 && mv hiroba-server-linux-x86_64 hiroba-server
```

**Build from source** (any OS with a Rust toolchain):

```bash
git clone <your-fork-or-this-repo> hiroba
cd hiroba/server
cargo build --release
# => target/release/hiroba-server   (a single self-contained binary)
```

Copy `target/release/hiroba-server` to your host. That one file is the entire
deployment. `docker build -f server/Dockerfile -t hiroba-server .` from the
repository root builds the container image the same way CI does.

## 3. Run it

### Docker, plain `ws://` (LAN, or behind a proxy you already run)

```bash
docker run -d --name hiroba --restart unless-stopped \
  -p 8787:8787 -v hiroba-data:/data \
  -e HIROBA_ORG=acme -e HIROBA_ORG_NAME=Acme \
  ghcr.io/ludo-technologies/hiroba-server:latest
```

Inside the image `HIROBA_DB` is preset to `/data/hiroba.db`, so the volume
keeps orgs, spaces and chat across restarts and upgrades; without one the file
lives in the container and goes away with it. Point clients at
`ws://YOUR_HOST:8787/ws` ([Connect the app](#connect-the-app)). To upgrade, `docker pull` the image, `docker rm -f
hiroba`, and run the same command again.

### Docker Compose with automatic TLS (internet-facing)

[`compose.yaml`](../compose.yaml) runs the server behind
[Caddy](https://caddyserver.com/), which obtains and renews a Let's Encrypt
certificate for your domain, redirects HTTP to HTTPS and proxies the
WebSocket, so none of the nginx setup in [§5](#5-networking) is needed. Your
domain's DNS record must point at the host, and ports 80 and 443 must be open.

```bash
mkdir hiroba && cd hiroba
curl -LO https://raw.githubusercontent.com/ludo-technologies/hiroba/main/compose.yaml
curl -Lo .env https://raw.githubusercontent.com/ludo-technologies/hiroba/main/.env.example
$EDITOR .env          # HIROBA_DOMAIN, HIROBA_ORG, HIROBA_ORG_NAME
docker compose up -d
```

Clients connect to `wss://<HIROBA_DOMAIN>/ws` ([Connect the app](#connect-the-app)). Any variable from [§4](#4-configuration)
to [§6](#6-authentication-optional) added to `.env` reaches the server. Upgrade with
`docker compose pull && docker compose up -d`.

### The binary directly

```bash
# Defaults to 0.0.0.0:8787
./hiroba-server

# Choose a different bind address / port:
HIROBA_ADDR=0.0.0.0:9000 ./hiroba-server
```

Verify it's up:

```bash
curl http://YOUR_HOST:8787/health      # -> ok
```

### Connect the app

The server URL goes into the app's **Server settings**, not into any field on
the sign-in screen itself:

1. Open the app and click the **gear** at the top right of the sign-in screen.
2. Put your URL in **Server** (`ws://YOUR_HOST:8787/ws`, or `wss://…/ws` behind
   TLS) and close the dialog.
3. Type a display name and press **Enter Hiroba**.

Skip the sign-in buttons: they sign in to the hosted service, and a guest-mode
server asks for no account. The app remembers the URL.

### Run as a systemd service (Linux)

```ini
# /etc/systemd/system/hiroba.service
[Unit]
Description=Hiroba presence server
After=network.target

[Service]
ExecStart=/opt/hiroba/hiroba-server
Environment=HIROBA_ADDR=0.0.0.0:8787
Restart=on-failure
DynamicUser=yes
# It needs no disk, no privileges beyond binding its port.

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now hiroba
```

## 4. Configuration

| Variable          | Default        | Meaning                                       |
|-------------------|----------------|-----------------------------------------------|
| `HIROBA_ADDR`     | `0.0.0.0:8787` | Address:port the server binds to.             |
| `HIROBA_ORG`      | `ludo`         | The guest-mode org (tenant) id. With JWT/OIDC auth every token names its own org. |
| `HIROBA_ORG_NAME` | `Ludo`         | The guest-mode org's display name, shown atop the roster. |
| `HIROBA_DB`       | *(unset → in-memory)* | Path to a SQLite file persisting orgs, space catalogs and chat messages across restarts (created on first boot). Unset keeps the fully DB-less profile; spaces created and messages posted at runtime are then lost on restart. The container image presets `/data/hiroba.db`. |
| `HIROBA_FILES`    | *(unset → no attachments)* | Directory for files attached to chat messages. See [Chat attachments](#chat-attachments). |
| `HIROBA_FILES_ORG_MB` | `1024`     | Most disk one org's attachments may use, in MB. |
| `HIROBA_CORS_ALLOW_ORIGINS` | *(unset → any)* | Comma-separated CORS origin allow-list for the HTTP endpoints (`/ice`, `/files`, `/health`). See below. |
| `RUST_LOG`        | `info`         | Log verbosity (`error`/`warn`/`info`/…).      |

Auth and TURN add a few more (all optional, default off) — see [§6](#6-authentication-optional)
and [§5](#configuring-ice--turn-servers-on-the-client).

### Chat attachments

With `HIROBA_FILES=/data/files` (any directory; it is created), the chat's
attach button appears in the clients and the server keeps what members attach
there — up to 10 MB a file, four files a message. With Docker, put it on the
volume:

```bash
docker run -d --name hiroba --restart unless-stopped \
  -p 8787:8787 -v hiroba-data:/data \
  -e HIROBA_FILES=/data/files \
  ghcr.io/ludo-technologies/hiroba-server:latest
```

- **Lifetime.** A file is deleted with its message: when someone deletes the
  message, when it scrolls past the 200 a chat keeps, or when its space is
  deleted. Without `HIROBA_DB` messages do not survive a restart, and neither
  do their files.
- **Disk.** One org's files stop at `HIROBA_FILES_ORG_MB` (1024 MB unless you
  set it); uploads past that are refused until messages are deleted. Size the
  disk for it: on the same disk as `HIROBA_DB`, a full disk stops the server.
- **Access.** Uploading needs what entering the office needs (a valid token,
  or nothing in guest mode). Downloading needs only the file's link, which is
  unguessable and shown only in the chat it was posted to — so on a guest-mode
  server open to the internet, anyone who can enter can also upload.
- **Reverse proxies.** Uploads are `POST /files` on the server's port; raise
  the proxy's request body limit to at least 10 MB (nginx:
  `client_max_body_size 10m;`).
- **Backups.** The directory holds one file per attachment, named by its id.
  Back it up together with the database: the names and types are in there.

### CORS

By default the server answers cross-origin requests from anywhere, which is
right for desktop-only and dev setups. If you also serve a **web** build of the
client, you can pin the allowed origins:

```bash
HIROBA_CORS_ALLOW_ORIGINS="https://hiroba.example,tauri://localhost,http://tauri.localhost"
```

Two things to know before turning this on:

- **Always include the Tauri webview origins** — `tauri://localhost`
  (macOS/Linux) and `http://tauri.localhost` (Windows). The WebSocket itself is
  not CORS-gated, but the desktop client's `GET /ice` fetch is: leave these out
  and desktop clients silently lose TURN credentials (calls still work where
  STUN suffices, then fail behind symmetric NAT).
- The list is **fail-closed**: an entry that doesn't parse as an origin aborts
  startup with an error instead of being silently dropped — so a typo can't
  leave you running open while believing you're restricted.

### Pointing distribution builds at your servers (client)

When you build the app for your users, your server URLs are baked in at build
time so nobody has to open *Server settings* on first run. Both variables are
**required** — the build fails without them (loopback defaults exist only under
`vite dev`, never in a distributed bundle):

```bash
cd client
VITE_HIROBA_SERVER="wss://hiroba.example/ws" \
VITE_HIROBA_AUTH_SERVER="https://auth.hiroba.example" \
npm run tauri build
```

A user's own *Server settings* override (saved in the app) still wins over the baked-in
default.

<a id="auto-update"></a>

**Auto-update**: the app ships with the Tauri updater enabled, and the config
in `client/src-tauri/tauri.conf.json` points at the upstream Hiroba release
feed with the upstream signing pubkey. Two endpoints are listed and tried in
order: `update.hirobaoffice.com`, which serves the feed and counts daily unique
devices (see [Update Checks](../README.md#update-checks) for exactly what is
recorded), and the GitHub Releases URL as a fallback if the first is
unreachable. Bundles download from GitHub either way.

If you distribute your own build, either

- **replace** `plugins.updater.pubkey` / `endpoints` with your own (generate a
  keypair with `npm run tauri signer generate`, host your own `latest.json`,
  and export `TAURI_SIGNING_PRIVATE_KEY` when building) — otherwise your users
  would be auto-updated onto upstream builds and silently lose your baked-in
  server URLs; or
- **disable it**: remove the `plugins.updater` block and set
  `bundle.createUpdaterArtifacts` to `false` (this also lifts the signing-key
  requirement at build time).

> **Note on the webview CSP**: the app ships a CSP that restricts scripts to the
> bundle (`script-src 'self'`), but `connect-src` deliberately allows any
> `ws:`/`wss:`/`http:`/`https:` host — the server URL is user-configurable, so
> the connect targets cannot be enumerated at build time. Script injection is
> the boundary being defended; network egress is not constrained.

Space parameters (world size, `nearRadius`, tick rate, capacity) are
server-authoritative and sent to clients in the `welcome` message — see
[`PROTOCOL.md`](../PROTOCOL.md). The server seeds a lobby plus one team space;
users create more team spaces from the client (the `+` tab).

## 5. Networking

### Server port

Open the chosen TCP port (default **8787**) to your users. For internet exposure,
put the server behind a TLS-terminating reverse proxy and have clients use
`wss://`. The Compose setup in [§3](#3-run-it) does this with Caddy; with
nginx:

```nginx
# nginx: terminate TLS and proxy the WebSocket
location /ws {
    proxy_pass         http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header   Upgrade    $http_upgrade;
    proxy_set_header   Connection "upgrade";
    proxy_set_header   Host       $host;
    proxy_read_timeout 1h;          # presence connections are long-lived
}
location /health { proxy_pass http://127.0.0.1:8787; }
```

Clients then connect to `wss://your.domain/ws`.

### Peer-to-peer audio (the important part)

Voice is direct between clients over WebRTC. To traverse NAT, clients use a public
**STUN** server by default (`stun:stun.l.google.com:19302`). STUN is enough for
most home/office networks.

**Symmetric NAT / locked-down networks** can't be traversed by STUN alone and need
a **TURN** server, which *relays* the media. Self-host defaults to STUN only — add
TURN only if some of your users genuinely can't connect. When you do, self-host
[coturn](https://github.com/coturn/coturn) and either let the server hand out
short-lived credentials (recommended, below) or inject a fixed list on the client.
Note that when TURN is used, that media *does* pass through the TURN relay (the
only exception to "audio never touches a server").

### Configuring ICE / TURN servers on the client

TURN credentials are delivered to the client **out of band** — never over the
signaling WebSocket. The client resolves its ICE list in this order
(`client/src/config.ts::resolveIceServers`):

1. `window.__HIROBA_CONFIG__.iceServers` — an operator override baked into the
   client (below). Use this to pin a fixed list.
2. The server's **`GET /ice`** endpoint — fetched over HTTP(S). When you configure
   TURN on the server it returns STUN **plus** TURN entries carrying freshly
   minted, short-lived credentials. This is the recommended path: no long-lived
   secret ever lives in the client. `/ice` follows the same auth boundary as the
   WebSocket: in JWT/OIDC mode it requires `Authorization: Bearer <token>` (else
   `401`); in guest mode it is open. The client sends the join token automatically.
   Issuance is capped at 20 an hour per account (`sub`) and 100 an hour per
   client address (the `fly-client-ip` header, when the server runs on Fly);
   past either, `/ice` answers `429` and the client carries on with STUN.
3. Public STUN — the default when nothing else is set.

A malformed override or a failed/garbled `/ice` response is ignored and the client
keeps STUN, so it can never be stranded with no servers at all.

**Recommended: let the server mint credentials.** Run coturn with a
`static-auth-secret` and give the Hiroba server the same secret. The server then
issues the coturn REST-API ephemeral credential
(`username = "<unix-expiry>:<user>"`, `credential = base64(HMAC-SHA1(secret, username))`)
on every `GET /ice` — no per-user state, no database.

```bash
# Hiroba server: enable TURN issuance
HIROBA_TURN_URL="turn:turn.your.domain:3478,turns:turn.your.domain:5349" \
HIROBA_TURN_SECRET="the-same-static-auth-secret" \
HIROBA_TURN_TTL=3600 \
HIROBA_STUN_URL="stun:stun.l.google.com:19302" \
./hiroba-server
```

```ini
# coturn (turnserver.conf): match the secret above
use-auth-secret
static-auth-secret=the-same-static-auth-secret
realm=turn.your.domain
```

| Variable            | Default                          | Meaning                                              |
|---------------------|----------------------------------|------------------------------------------------------|
| `HIROBA_TURN_URL`   | _(unset → no TURN)_              | Comma-separated `turn:`/`turns:` URLs.               |
| `HIROBA_TURN_SECRET`| _(unset → no TURN)_              | coturn `static-auth-secret`. Both must be set to enable TURN. |
| `HIROBA_TURN_TTL`   | `3600`                           | Credential lifetime, seconds.                        |
| `HIROBA_TURN_USER`  | `hiroba`                         | Tag embedded in the ephemeral username.              |
| `HIROBA_STUN_URL`   | `stun:stun.l.google.com:19302`   | STUN URL returned by `/ice` (and the client default).|

`/ice` also reports `ttl` (seconds the credentials stay valid); the client
re-fetches at half-life, so a session that stays open all day keeps a working
relay.

**Alternative: Cloudflare Realtime TURN (no coturn to run).** Create a TURN key
in the Cloudflare dashboard (Realtime → TURN) and hand the server its id and
API token. `/ice` then proxies Cloudflare's credential API (one call per
request, so every caller holds a credential of its own that can be revoked
alone; the server logs which went to whom as `relay_user`) and returns
Cloudflare's list, which includes `turns:` on
TCP 443 — the transport that gets through corporate firewalls. This is what
the hosted service uses. Mutually exclusive with `HIROBA_TURN_URL`/`SECRET`;
setting both, or only one of the pair below, aborts start-up.

| Variable                    | Default              | Meaning                                  |
|-----------------------------|----------------------|------------------------------------------|
| `HIROBA_TURN_CF_KEY_ID`     | _(unset → no TURN)_  | Cloudflare TURN key id.                  |
| `HIROBA_TURN_CF_API_TOKEN`  | _(unset → no TURN)_  | That key's API token.                    |
| `HIROBA_TURN_TTL`           | `86400`              | Credential lifetime requested from Cloudflare, seconds. |

**Alternative: a fixed client-side list.** Set the global before the app loads —
e.g. uncomment the block in `client/index.html` — then rebuild
(`npm run tauri build`). This wins over `/ice`:

```html
<script>
  window.__HIROBA_CONFIG__ = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "turn:turn.your.domain:3478", username: "user", credential: "secret" }
    ]
  };
</script>
```

## 6. Authentication (optional)

By default (`HIROBA_AUTH=guest`) the server accepts anyone into the single
configured org — no tokens, no accounts. To require verified logins, set
`HIROBA_AUTH` and have your login edge pass a JWT as the `hello.token` (the join
form's *token* field, or your own shell). The server **verifies** the token; it
does not run the OAuth dance itself — that belongs at your edge (Auth0, Clerk,
Google, or a self-hosted OIDC provider).

| Variable               | Mode      | Meaning                                                        |
|------------------------|-----------|----------------------------------------------------------------|
| `HIROBA_AUTH`          | all       | `guest` (default) · `jwt` (HS256 shared secret) · `oidc` (RS256 via JWKS). |
| `HIROBA_JWT_SECRET`    | `jwt`     | Shared secret the edge signs tokens with (HS256). Required for `jwt`. |
| `HIROBA_JWKS_URL`      | `oidc`    | Provider JWKS endpoint (RS256). Required for `oidc`.            |
| `HIROBA_JWT_ISSUER`    | jwt/oidc  | Expected `iss` claim. Required for `oidc`, optional for `jwt`. |
| `HIROBA_JWT_AUDIENCE`  | jwt/oidc  | Expected `aud` claim. Required for `oidc`, optional for `jwt`. |

Claims consumed: `org` (tenant id — required; a token without one is refused),
`org_name`, `sub`, `name`, `color`, plus standard `exp` (always validated) and
`iss`/`aud`. `oidc` refuses to start without both: a provider's JWKS signs tokens
for every app it serves, and only `iss`/`aud` tell yours apart. A token's `org` claim selects (or lazily creates) its
tenant, and tenants are **fully isolated** — one org never sees another's roster,
positions, or signaling (NFR-12). A `hello` may still override `name`/`color`.

Without `HIROBA_DB`, tenants live **in memory** for the server process lifetime
and reset on restart. With `HIROBA_DB`, org ids, space catalogs and
chat messages are stored in SQLite; live presence (who is online, positions, status) is still ephemeral and
clears on restart.

In guest mode there are no accounts, so anyone in the office can delete any
message from a space's chat; with JWT/OIDC auth only a message's author and
tokens carrying `role: "admin"` can (PROTOCOL.md §Authentication).

### Bringing a login edge

The server verifies tokens but does not run the OAuth dance — pair it with any
OIDC provider (Auth0, Clerk, Google, Keycloak, …). Point `HIROBA_JWKS_URL` at
the provider's JWKS and have your edge mint a JWT carrying the `org` / `sub`
claims described above; the desktop client passes it as `hello.token`:

```bash
HIROBA_AUTH=oidc HIROBA_JWKS_URL=https://your-provider/.well-known/jwks.json \
HIROBA_JWT_ISSUER=https://your-provider HIROBA_JWT_AUDIENCE=hiroba \
make server
```

A turnkey login backend — Google / Microsoft / GitHub sign-in with invites, orgs, and admin
roles, so there's no provider to wire up yourself — is part of Hiroba's hosted
edition and is not included in this repository.

## 7. Resource expectations

The server is designed to be boring and cheap: it does a little work per tick
(~12 Hz) **only for spaces that have someone in them** — empty spaces are skipped
entirely, so an idle floor costs almost nothing. Work scales with the number of
connected peers, not the number of spaces. For an org of a few small team spaces
plus a 10-person lobby, expect negligible CPU and a small, flat memory footprint.
These are the NFR-01/02/06 targets.

## 8. Scaling limits

Hiroba is **presence-first, not a meeting tool** — it deliberately omits
always-on video, recording, and an SFU. Optional screen share is limited to
active 1:1 page calls (not proximity / group voice). The intended ceiling is
**≤10 per space** (lobby and team rooms), with a few dozen people per org. A
WebRTC mesh holds up in that range; each client holds at most nine P2P links.

Past that the mesh becomes the bottleneck (each client
maintaining many P2P links — "the mesh cliff"). That is **out of scope by design**:
if you consistently need denser crowds or video, Hiroba is the wrong tool, not a
tool to be scaled up. Keep spaces small and the experience stays light.
