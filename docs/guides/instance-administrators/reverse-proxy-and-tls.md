---
description: Put a TLS-terminating reverse proxy in front of Pavillion — when to use the bundled standalone Caddy and when to bring your own nginx, Caddy, or Traefik.
---

# Reverse proxy and TLS

> Status: in progress. The section on [read timeouts for calendar imports](#read-timeouts-for-calendar-imports) is complete. The rest of this guide is still to be written.

Pavillion's app container listens on plain HTTP. Something else has to terminate TLS and pass traffic in. The two practical options are running your own reverse proxy (the usual choice if your server already hosts other things) or enabling the bundled standalone Caddy that ships with the Compose file. This guide names the choice and walks through both.

## Read timeouts for calendar imports

If you bring your own proxy, set its read timeout longer than your calendar owners' largest ICS imports take.

An ICS import, whether a file upload or a **Sync now** on a feed, holds its request open until it has finished. After it saves its events, it waits up to `database.pool.acquire` plus 15 seconds for the follow-up work on those events before it responds: 45 seconds with the default 30-second acquire timeout. Your proxy's read timeout has to exceed that wait plus the time the import itself takes. If it doesn't, the proxy closes the connection first. The import still finishes on the server, but the calendar owner sees an error instead of the result.

Pavillion's web client sets no timeout on these requests, and the bundled Caddy sets no response timeout, so on the standalone setup there's nothing to change. nginx's `proxy_read_timeout` defaults to 60 seconds, which leaves an import that hits the full 45-second wait only 15 seconds for its own work. Raise it, and raise it again if you raise `database.pool.acquire`.

The [troubleshooting guide](./troubleshooting#an-import-says-events-may-not-have-finished-processing) covers what the wait reports.

## Planned scope

- When standalone Caddy is the right pick: a dedicated server for Pavillion, you don't already run a proxy, you want automatic Let's Encrypt, you're willing to give Caddy ports 80 and 443
- When bringing your own proxy is the right pick: you already run nginx/Caddy/Traefik, the server hosts other apps, you have a separate TLS strategy, the bundled Caddy can't co-exist with what's there
- Example configs for nginx and Caddy (the WebSocket headers, the forwarded-proto, the X-Forwarded-For)
- Enabling standalone mode: `COMPOSE_PROFILES=standalone`, the `DOMAIN` requirement, the app port's loopback-only default and when to override `APP_PORT`
- The `caddy-extras.d/` extension point — what it's for, what's allowed inside a snippet, how to validate
- The "don't `docker compose down -v` your Caddy data volume" warning, with the rate-limit consequence spelled out
