# Restaurant Reservation MCP Server

A stdio MCP server for searching and booking restaurant reservations via Resy and OpenTable.

Credentials are entered by you in a terminal and stay on your machine. No tool accepts or returns them, so they don't pass through the agent or the model behind it.

## Setup

```bash
git clone https://github.com/aaymeloglu/restaurant-mcp.git
cd restaurant-mcp
npm install
npm run setup
```

`npm run setup` asks for your Resy API key, email and password, logs in, and stores the result (see [Security](#security) for where). It needs a real terminal and refuses to read credentials from a pipe, so run it yourself; don't hand it to an agent.

Then add the server to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "restaurant-reservations": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/restaurant-mcp/dist/index.js"]
    }
  }
}
```

No credentials go in this file. If your agent reports that a platform is not set up, the error tells it to send you back to `npm run setup`.

| Command | What it does |
|---------|--------------|
| `npm run setup` | Resy, then optionally OpenTable |
| `npm run setup -- resy` | Resy API key and login |
| `npm run setup -- opentable` | Paste an OpenTable browser session |
| `npm run setup -- status` | Show what is stored, never the values |

## Platform Setup

### Resy

Resy works via their unofficial API, which needs an API key and a login. To find the API key, open resy.com in a browser while signed in, open the developer console and run:

```js
angular.element(document.body).injector().get('Config').apiKey
```

`npm run setup -- resy` prompts for that key, your email and your password, and logs in to get an auth token. It then asks whether to keep the password; if you do, the server logs in again by itself when the token expires. If you don't, re-run setup when Resy calls start failing.

### OpenTable

OpenTable's API is behind Akamai Bot Manager, which only answers requests that carry a real browser's session. This server uses [impit](https://github.com/apify/impit) to match Chrome's TLS fingerprint, but it still needs cookies from a browser you opened yourself. Akamai blocks automated browsers (a Playwright-driven Chrome gets "Access Denied"), so the session has to be copied by hand:

1. Open `https://www.opentable.com` in your browser and open the developer console.
2. Run `copy(document.cookie)`, then `npm run setup -- opentable` and paste it at the cookie prompt.
3. To book, not just search: sign in to OpenTable, find the `authCke` cookie under developer tools > Application > Cookies, and paste its value at the last prompt. Press Enter there to skip.

Input is hidden as you paste. OpenTable used to require a CSRF token from the page as well; its pages no longer set one, and its own frontend sends the literal string `undefined` in that header, so the server does the same.

**What works right now.** Tested on 2026-12-10 with a session copied this way: restaurant search and availability both work. Booking is untested.

**Go easy on it.** OpenTable's bot protection rejects availability calls that lack Chrome's client-hint headers (the client sends them) and it blocks sessions that call too often. In testing, about ten availability calls in a few minutes, one of them malformed, got every further availability call refused with a 403 for several hours, while search kept working. The server therefore limits itself to 8 OpenTable calls a minute and never retries a 403. To check several restaurants, use `check_availability_many`: it fetches all the OpenTable ones in a single call. If you see a 403, wait a few hours and run setup again with fresh cookies.

The client sends a Chrome user agent. To send the one from the browser your cookies came from, set `OPENTABLE_USER_AGENT` (Chrome only; anything else is ignored).

**Session expiry:** the cookies last hours to days. When they expire, OpenTable calls fail with an error that says to re-run `npm run setup -- opentable`.

**Persisted query hashes:** OpenTable identifies its GraphQL queries by sha256 hashes that change when it deploys new frontend code. If searches fail with "hash expired", read the current hashes from the browser's network tab and pass them to the `set_opentable_hashes` tool. They are public identifiers, not credentials, so this one goes through the agent:

```
set_opentable_hashes(hashes: {"Autocomplete": "<new-hash>", "RestaurantsAvailability": "<new-hash>"})
```

### Environment variables (hosted deployments)

On a host that injects secrets for you, the server also reads `API_KEY`, `RESY_AUTH_TOKEN`, `RESY_EMAIL`, `RESY_PASSWORD`, `OPENTABLE_COOKIES` and `OPENTABLE_AUTH_COOKIE`, and these take precedence over the local store. Don't put them in `.mcp.json`: that file usually lives in a project folder, in plain text, and is easy to commit.

## Booking Flow

### 1. Search

```
search_restaurants(name: "Odd Duck", location: "Austin", date: "2026-04-04", party_size: 2)
```

Returns restaurants from both Resy and OpenTable with IDs like `resy-136` or `opentable-31468`.

### 2. Check Availability

```
check_availability(restaurant_id: "resy-136", date: "2026-04-04", party_size: 2)
```

Returns time slots. For Resy, each slot has a `token` field (the `rgs://` config token). For OpenTable, each slot has a `slotId` (the slotHash) and `token` (the slotAvailabilityToken).

### 3. Book

**Resy:**
```
make_reservation(
  slot_token: "rgs://resy/136/2973287/2/2026-04-04/2026-04-04/17:30:00/2/Dining Room",
  date: "2026-04-04",
  party_size: 2
)
```

**OpenTable:**
```
make_reservation(
  platform: "opentable",
  restaurant_id: "opentable-31468",
  slot_token: "<slotHash from availability>",
  slot_availability_token: "<slotAvailabilityToken from availability>",
  date: "2026-04-04",
  party_size: 2
)
```

## One-Shot Booking

```
find_table(restaurant: "Odd Duck", location: "Austin", date: "2026-04-04", time: "6pm", party_size: 2, book: true)
```

Searches, checks availability, and books the best matching slot in one call.

## All Tools

| Tool | Description |
|------|-------------|
| `find_table` | One-shot: search, check availability, and book |
| `search_restaurants` | Search by name/location across Resy and OpenTable |
| `check_availability` | Get available time slots |
| `check_availability_many` | Time slots for several restaurants on one date (one OpenTable request for all of them) |
| `get_booking_options` | Get book token and payment methods for a Resy slot |
| `make_reservation` | Book via Resy (default) or OpenTable (pass `platform: "opentable"`) |
| `list_reservations` | View upcoming Resy reservations |
| `cancel_reservation` | Cancel a Resy booking |
| `get_restaurant` | Details for one restaurant ID |
| `get_restaurants` | Details for several restaurant IDs |
| `set_opentable_hashes` | Override OpenTable persisted query hashes (not credentials) |
| `check_auth_status` | Show which credentials are configured and how they are stored |
| `refresh_token` | Manually refresh Resy auth token |
| `get_platform_status` | Check platform health and rate limits |
| `snipe_reservation` | Schedule auto-booking |
| `list_snipes` | View scheduled snipes |
| `cancel_snipe` | Cancel a scheduled snipe |

## Architecture

- `src/setup.ts` -- The `npm run setup` terminal script. The only place credentials are entered.
- `src/credentials.ts` -- Local credential store (see Security)
- `src/index.ts` -- Server entry point (stdio transport). Registers all tools with the MCP SDK's `registerTool` (titles, annotations, `isError` on failures).
- `src/platforms/resy.ts` -- Resy client: search, availability, booking via unofficial REST API (axios)
- `src/platforms/opentable.ts` -- OpenTable client: search, availability, booking via GraphQL persisted queries ([impit](https://github.com/apify/impit) for TLS fingerprint spoofing)
- `src/platforms/tock.ts` -- Stub (Tock has no public API)
- `src/sniper/` -- Scheduled booking attempts (SQLite-backed)
- `dist/` -- Compiled output, checked in so the server runs without a build step. Regenerate with `npm run build`; `npm test` builds first.

## Security

**What reaches the model.** No tool takes a credential as input or returns one. `check_auth_status` reports what is configured, with the email masked. Restaurant names, availability and your reservations do go to the model, as with any tool result.

**How credentials are stored.** They live in `~/.restaurant-mcp/credentials.json` (mode 0600), encrypted with AES-256-GCM. The key is random, generated on first use, and kept in the operating system's keychain: macOS Keychain, Windows Credential Manager, or the Secret Service on Linux (GNOME Keyring, KWallet), via [@napi-rs/keyring](https://github.com/Brooooooklyn/keyring-node).

**When there is no keychain.** On a machine without one, such as a headless Linux server with no Secret Service running, the file is written **unencrypted**, still mode 0600, and the server says so on stderr. `npm run setup -- status` and `check_auth_status` both report which mode is in use. Set `RESTAURANT_MCP_KEYCHAIN=off` to force this mode.

**What this does and doesn't protect against.** Encryption with a keychain-held key protects the file if it is copied off the machine: a backup, a synced folder, a stolen disk image. It does not protect against other software running as you. Anything running under your user account, including a coding agent with shell access, can ask the keychain for the key the same way this server does.

**If the store can't be unlocked.** A store whose key is missing or unreadable is left untouched, and every call fails with an error that says so. Nothing overwrites it.

Also:

- No credit card data is handled; bookings use payment methods saved in your Resy/OpenTable account
- HTTPS only, rate-limited (20 req/min Resy, 30 req/min OpenTable)

## Limitations

- Uses unofficial APIs (Resy REST, OpenTable GraphQL) that could change
- OpenTable requires browser session cookies that expire periodically and must be re-pasted by hand
- OpenTable persisted query hashes change on OT deploys and need manual updating
- Tock has no public API and is not supported
- For personal use only
