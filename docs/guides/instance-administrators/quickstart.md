---
description: Bring up a Pavillion instance from a clean Linux server to a federating server with one admin account in about thirty minutes.
---

# Quickstart

This guide takes you from a clean Linux server to a Pavillion instance that's reachable on its domain, has one working admin account, and has successfully federated with one other Pavillion instance. It should take about thirty minutes if your DNS is already in place. There is a fully detailed [Installation](./deployment) guide if you want to know the details of what is happening under the hood.

## What you need before you start

- **A domain you control.** A subdomain is fine — `events.example.org` works. The domain is your instance's identity on the federated network; once events on your server have reached a peer, you can't change it without breaking every existing federation relationship. Pick a domain you'll be comfortable with in five years.
- **DNS that already resolves.** Point the domain's A or AAAA record at your server's public IP *before* you run the deploy. The script doesn't check, and federation handshakes won't work if other instances can't reach you at the name you claim.
- **A Linux server with at least 1 GB of RAM.** If it's a freshly-imaged Debian or Ubuntu box, `bin/provision.sh` will install Docker, set up a deploy user, and harden SSH for you — see the [fresh server path](#fresh-server-use-the-provisioning-script) below. If you're putting Pavillion on a server you already run, you'll want Docker and Docker Compose installed and working (`docker compose version` should print a version). Podman with the compose plugin works too if your organization doesn't run Docker.

  ```bash
  docker compose version
  ```
- **A decision about TLS.** Either (a) you'll use the bundled standalone Caddy that ships with Pavillion's Compose file and let it get a Let's Encrypt cert automatically, or (b) you'll put your own http proxy (nginx, Caddy, etc) in front. The bundled option is simpler and right for a dedicated Pavillion server. Bring-your-own is right when your server hosts other apps and already has a proxy. The Quickstart assumes you'll use the bundled Caddy — if you're bringing your own, jump to [Reverse proxy and TLS](./reverse-proxy-and-tls) for the config snippets before continuing.
- **Ports 80 and 443 open** on your server's firewall to the public internet. Caddy needs both — 80 for ACME HTTP-01 challenges, 443 for the actual traffic.

::: tip <Lightbulb /> A note on DNS propagation.
DNS changes can take minutes to propagate, sometimes longer. If you've *just* added the A record, Caddy may not be able to get a cert yet. If you're using the bundled Caddy, the deploy then stops with a message saying so instead of completing. Wait for `dig +short events.example.org` to return your server's IP from the server itself *and* from somewhere off-network before running the deploy.

```bash
dig +short events.example.org
```
:::

## Run the deploy

Two paths through this step, depending on what's on the server.

### Fresh server: use the provisioning script

If the server is a freshly-imaged Debian or Ubuntu box with nothing else on it, `bin/provision.sh` does the rest of the setup in one shot: creates a non-root deploy user, hardens SSH, configures the firewall (UFW, allowing only 22/80/443), installs Docker, clones the repo into `/opt/pavillion`, brings up the app, and enables the bundled standalone Caddy so your domain answers on 443 with a Let's Encrypt cert. Docker-published ports aren't filtered by UFW — Docker writes its own rules ahead of the firewall's — which is why the app's port 3000 is bound to `127.0.0.1` by default rather than left to the firewall to close. Run it from your local machine — the provisioning script fetches itself onto the server via curl, so you don't need the Pavillion repo cloned locally first:

```bash
ssh -i ~/.ssh/YOUR_SSH_KEY root@YOUR_SERVER "curl -fsSL https://raw.githubusercontent.com/stephenhoward/pavillion/main/bin/provision.sh | bash -s -- --standalone --domain=yourdomain.example.org"
```

If you do already have the repo locally — you're upgrading another instance, or you've been hacking on Pavillion — you can pipe the local copy instead: `ssh root@your-server 'bash -s -- --standalone --domain=events.example.org' < bin/provision.sh`. Same result.

```bash
ssh root@your-server 'bash -s -- --standalone --domain=events.example.org' < bin/provision.sh
```

The script needs your SSH public key already on the server's `root` account before you run it — `ssh-copy-id root@your-server` first if it isn't there. It refuses to continue otherwise, because the next thing it does is disable root SSH and password auth. From here on, you'll log into the server as `pavillion@your-server`, not `root`.

```bash
ssh-copy-id root@your-server
```

When the script reports `Provisioning Complete`, the app containers are up, and the standalone Caddy has its TLS certificate and is serving `https://your-domain`. Drop `--standalone` if you'd rather put your own nginx, Caddy, or Traefik in front — without it the app listens on `127.0.0.1:3000` and waits for you to wire up your own proxy. See [Reverse proxy and TLS](./reverse-proxy-and-tls) for the bring-your-own snippets.

Skip to [Create your first admin account](#create-your-first-admin-account) below once `https://your-domain` loads.

### Existing server: clone and run the deploy script directly

If the server already has its own deploy user, firewall, and Docker setup — or you don't want SSH hardening applied by the provisioning script — clone the repo and run `bin/deploy.sh` yourself:

```bash
git clone https://github.com/stephenhoward/pavillion.git
cd pavillion
COMPOSE_PROFILES=standalone bin/deploy.sh
```

The script detects this is a fresh install (no `.env` present), generates every secret it needs, and prompts for your domain:

```
Enter your domain name (e.g., events.example.org):
```

Type the domain you set DNS for and press Enter. The script writes `config/local.yaml` with that domain substituted in, pulls the container images, brings them up, and polls the `/health` endpoint until the app reports ready. About two to five minutes on a typical server, most of which is image pulls on the first run.

When you see `[OK] Deploy complete.`, the app is up and the bundled Caddy is serving your domain with a valid TLS certificate. Open `https://your-domain` in a browser.

Drop the `COMPOSE_PROFILES=standalone` if you're putting your own proxy in front instead — see [Reverse proxy and TLS](./reverse-proxy-and-tls) for the config snippets.

```bash
bin/deploy.sh
```

::: tip <Lightbulb /> A note on what gets written to disk.
Either path writes the same files: a `.env` file (your secrets, your domain as `DOMAIN`, the path of your backups folder as `BACKUP_HOST_DIR` and, with the bundled Caddy, `COMPOSE_PROFILES`; mode 600), a `secrets/` directory (the same secrets as files, for containers that read them by path), a `.deploy-state` file (tracks which secrets have ever been provisioned, used by the upgrade path), and `config/local.yaml` (your instance-specific config; mode 600, or 640 where the account that ran the install is not uid 1001). Back these up after the next step — see [Backups](./backups). Losing them is painful but does not cost you your federation identity: your calendars' signing keys live in the database, so the database backup carries them. What you lose is users' logins, your payment provider keys and moderation history, and you can't reuse the old database volume without `DB_PASSWORD`; [Backups](./backups) lists each secret and what its loss costs.

`config/local.yaml` can hold credentials, such as your SMTP password. The account that ran the install, root, members of the `docker` group, and uid or group 1001 (which the containers run as) can all read it. If your editor replaces the file when it saves, run `bin/deploy.sh` again, which also upgrades an existing install. It checks that the containers can read the file, and fixes the file's group if they can't. Then run `docker compose restart app worker`, because an edit takes effect only after a restart. The restart doesn't fix the file's group, so run `bin/deploy.sh` first. If every account on the server can read the file, `bin/deploy.sh` leaves it that way, but it warns you and prints the `chmod` command to run.

Pavillion's nightly database backups go in the folder `BACKUP_HOST_DIR` names, which on a new install is `backups/` inside the install directory. Each one is a copy of your whole database, so treat that folder as sensitive. Root, members of the `docker` group, uid 1001 (the user the containers run as) and members of the group of the account that ran the deploy can all read it.
:::

## Create your first admin account

The first time a browser hits your instance, it gets redirected to `/setup`. This page only exists when the database has no admin accounts yet.

The setup page opens on a language step: pick your instance's default language and click <Btn>Continue</Btn>. The form that follows asks for:

- **Setup Token** — proof that you can read the server's logs; how to find it is below.
- **An email address and a password**, with the password typed a second time to confirm it. These become the admin account.
- **Site Title** — the name shown in the header and the browser tab.
- **Registration Mode** — how new people get accounts. It defaults to **Invitation**, where any user can invite others; you can change it later.

Until that first account exists, anyone who reaches your domain can load the setup page — which is why it asks for a setup token. Pavillion generates the token each time it starts and writes it to the app log. On the server, from the Pavillion directory (`/opt/pavillion` if you used the provisioning script):

```bash
docker compose logs app | grep "Setup token" | tail -1
```

The log keeps a line for every start, and the last one is the newest. Copy its 32-character token into the **Setup Token** field. The token lives only in memory: restarting the app issues a new one and the old one stops working, so if the page rejects a token, run the command again. Once setup completes, the token is retired.

Click <Btn>Complete Setup</Btn>, then <Btn>Continue to Sign In</Btn>. Sign in with the email and password you just chose and you land on **Calendar**.

::: tip <Lightbulb /> A note on the first email address.
Use a mailbox you check daily. Password resets, account applications, and moderation and federation-incident notifications go there.
:::

## A one-event smoke test

The one-event smoke test confirms the app is wired end-to-end — database writes, the public site renders, the URL handle resolves, images upload — before you invite anyone else in.

After you sign in, Pavillion opens on **Calendar**. With no calendar on the account yet, that page is a single prompt — *Create your first calendar* — with a <Btn>Create Your Calendar</Btn> button. From there:

1. Create a calendar. The **Calendar Name** field is its handle, so pick something short and durable — see [Customize your calendar's identity](/guides/calendar-owners/identity) for the longer version of why. Make this a calendar you mean to keep: a calendar can't be deleted and its handle can't be changed, so a throwaway named `test` would hold that address for good. The event is the throwaway part. Delete it from the events list once the page checks out.
2. Publish one event. Any title, dated within the next seven days, because the public page opens on the coming two weeks. Click <Btn>Save Changes</Btn>.
3. Open the calendar's public URL: `https://your-domain/<handle>`. Confirm the event renders, the page loads cleanly, and the link in the address bar is the `https://` version with a valid certificate.

If the public page renders, the app, database, reverse proxy, and TLS are all working. If the page is blank, blocked, or the cert is invalid, stop here — fix the basics before going further. The [Troubleshooting](./troubleshooting) guide has the diagnostic loop.

## Confirm federation works

This is the part that's easy to silently get wrong. The app can come up green, the calendar can render, and federation can be completely broken because the app can't reach the network or your domain doesn't resolve from outside your network. So test it.

The fastest test is to follow another live Pavillion instance and confirm at least one event arrives. You'll need the handle of a calendar on another instance to follow — ask in the community channels if you don't have one yet, or set up a second test instance and federate the two.

Open **Feed** and click <Btn>Follow a Calendar</Btn>. In the dialog that opens, type the handle (`somecalendar@their-instance.example`) into the **Calendar Identifier** field, check the preview that appears, and click <Btn>Follow</Btn>. Within a few seconds the follow should be accepted; within a few seconds more, any recent public events from that calendar should appear in the feed's **Events** tab. The [follow-and-repost](/guides/calendar-owners/follow-and-repost) guide has the longer version.

If nothing arrives within a minute or two, head to [Testing federation](./testing-federation). The most common causes are DNS that resolves locally but not externally, TLS that isn't trusted by the other instance, and clock skew breaking signature verification.

## What's next

You now have a working Pavillion instance with one admin account and confirmed federation. Before you open it up to other people:

- **[Email](./email).** Configure SMTP before anyone signs up — password resets and invitations need a working transport. Without this, any user who forgets their password is locked out.
- **[Backups](./backups).** Back up `.env`, `secrets/`, `config/local.yaml`, and the Postgres data volume. Your federation identity (each calendar's signing key) lives in the database, so the database backup is what protects it: every other instance has cached your public keys under that domain, and a new key on the same domain looks like an impostor. Losing the secrets costs logins, payment provider keys and moderation history instead.
- **[What your instance is for](./what-your-instance-is-for) and [Who gets a calendar](./who-gets-a-calendar).** Before you invite the first calendar owner, decide what you're hosting and for whom. These are the questions nobody else can answer for you.
- **[Federation policy](./federation-policy).** What you accept from the wider network, and what you don't.

And to fill in what this guide glossed over:

- **[Installation](./deployment)** — what `bin/deploy.sh` actually did, container by container.
- **[Configuration](./configuration)** — the settings worth tuning beyond the defaults.
- **[Reverse proxy and TLS](./reverse-proxy-and-tls)** — the bring-your-own-proxy path, and what the bundled Caddy is doing on your behalf.

## Things that trip people up

**Re-running `bin/deploy.sh` on an existing install.** When `.env` and `config/local.yaml` both exist, it switches to upgrade mode — it doesn't re-prompt for the domain and doesn't reset your data. That's by design. If you actually need to start over, delete `.env`, `secrets/`, `.deploy-state`, `config/local.yaml`, and the Postgres data volume, then re-run. There's no undo.

**Running `bin/provision.sh` without an SSH key already on `root`.** The script checks `/root/.ssh/authorized_keys` and refuses to run if it's empty, because its next move is to disable password auth and root login — if you don't have a key on file, the script would lock you out the moment it finished. Run `ssh-copy-id root@your-server` from your local machine before piping the script over.

```bash
ssh-copy-id root@your-server
```

**Dropping `--standalone` without setting up your own proxy.** Without the flag, `bin/provision.sh` leaves the app on the host's `127.0.0.1:3000` with no TLS terminator in front. The firewall opens 80 and 443 but nothing is listening on them, so `https://your-domain` will time out. If you meant to bring your own proxy, point it at `127.0.0.1:3000` next. If you didn't, then on the server, append `COMPOSE_PROFILES=standalone` to `/opt/pavillion/.env` and run `./bin/deploy.sh` again.

```bash
echo 'COMPOSE_PROFILES=standalone' >> /opt/pavillion/.env
./bin/deploy.sh
```

**The domain you typed at the prompt is now baked in.** Federation identity is the domain — other instances cache your public key under it. Changing the domain after events have federated breaks every existing relationship. If you got the domain wrong on first install and *no events have federated yet*, the cleanest fix is the start-over path above. After federation has happened, you live with the domain you picked.

**The bundled Caddy can't share ports with another proxy.** If your server already has nginx or another reverse proxy bound to 80 and 443, the standalone Caddy container will fail to start. Either stop the other proxy, or skip `COMPOSE_PROFILES=standalone` and follow [Reverse proxy and TLS](./reverse-proxy-and-tls) to put your existing proxy in front of Pavillion instead.

**DNS resolves from inside your network but not from outside.** Split-horizon DNS, a hosts-file entry you forgot about, or a firewall that lets you reach the server from your office but blocks the public internet — any of these will make federation look broken in confusing ways. The other instance can't follow you back if it can't reach your domain. Test from somewhere off-network before assuming the wiring is right.
