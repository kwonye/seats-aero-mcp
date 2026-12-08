# Seats.aero MCP v2 Server

An MCP v2 server for the Seats.aero partner API. It supports local stdio and Streamable HTTP transports.

Published package: [`@kwonye/seats-aero-mcp`](https://www.npmjs.com/package/@kwonye/seats-aero-mcp)

## Requirements

- Node.js 20+
- A Seats.aero commercial partner key or eligible Pro API key

## Configuration

```sh
export SEATS_AERO_API_KEY='your-key'
export SEATS_AERO_PLAN='pro' # pro or commercial
```

Optional settings:

```sh
export SEATS_AERO_REQUEST_TIMEOUT_MS=30000
export MCP_HTTP_HOST=127.0.0.1
export MCP_HTTP_PORT=3000
export MCP_HTTP_BEARER_TOKEN='required-for-non-loopback-http'
```

Pro mode supports cached search, bulk availability, trips, routes, destinations, and cached refresh. Commercial mode supports all of those except cached refresh and adds Live Search. Seats.aero controls eligibility, quotas, and commercial-use permissions.

## Run

```sh
npm install
npm run build
npm start
```

Or run the published CLI directly:

```sh
npx @kwonye/seats-aero-mcp
```

The default transport is stdio. To run Streamable HTTP:

```sh
npm run start:http
```

The MCP endpoint is `/mcp`.

## Tools

- `seats_aero_cached_search`
- `seats_aero_bulk_availability`
- `seats_aero_get_trips`
- `seats_aero_get_routes`
- `seats_aero_get_destinations`
- `seats_aero_refresh_cached_data` — Pro only
- `seats_aero_live_search` — commercial only
- `seats_aero_compare_availability` — local only; available in every plan

Refresh calls return the upstream asynchronous status. Repeat the same availability IDs to poll; do not use IDs returned by Live Search with other endpoints.

`seats_aero_compare_availability` takes availability objects you already have
(for example the `data` array from cached search or bulk availability) and
groups them per cabin by mileage program, with plain-language notes (nonstop vs
connecting, seats reported, mixed carriers, extra miles versus that program's
lowest option) plus caveats. It runs entirely in the MCP server, makes no
Seats.aero request, and does not consume API quota.

- Options are ranked only within one program; points from different programs
  are never ranked against each other or called "best".
- Tax values come from the cached summary fields (`YTotalTaxes`,
  `WTotalTaxes`, `JTotalTaxes`, `FTotalTaxes`), whose units are not
  documented. They are always returned raw with their currency and
  `unitsConfirmed: false`, never converted. When tied options in one program
  share a single known currency, the raw provider-reported values are used to
  order them; raw values are never compared across different or unknown
  currencies.
- A reported remaining-seat count of `0` may mean unknown and is returned as
  `null`. With `minSeats`, `options` holds only verified matches, and options
  with unknown counts are listed separately in `unknownSeatCountOptions`.

## Test

```sh
npm test
```

## Publishing

Releases are published by GitHub Actions using npm Trusted Publishing (GitHub
OIDC), matching the `kwonye/yahoo-fantasy-mcp` setup. The workflow requires no
long-lived npm token and publishes the version represented by the GitHub
release tag.

Bootstrap the initial package publication once with an npm-authenticated
publish. After the package exists, configure its npm trusted publisher with
GitHub owner `kwonye`, repository `seats-aero-mcp`, and workflow filename
`release.yml`; then remove any temporary npm token and use Trusted Publishing
for subsequent releases.

Version `0.1.0` is already published and cannot be published again. To verify
the release workflow without publishing, run the Release workflow manually
with an existing tag and leave `dry_run` enabled. A published GitHub release
always attempts publication; a manual run publishes only when `dry_run` is
disabled. To publish changes, create a new, unused version tag and release.

With npm CLI 11.15 or newer, the trusted publisher can be configured with:

```sh
npm trust github @kwonye/seats-aero-mcp \
  --repo kwonye/seats-aero-mcp \
  --file release.yml \
  --allow-publish
```
