---
description: Monitor a Pavillion instance honestly — the metrics endpoint an external scraper can read, how to keep it private, and the healthcheck, autoheal and log topics still to come.
---

# Monitoring and logs

> Status: in progress. The metrics, outbound federation and disk alert sections below are complete. The healthcheck, autoheal and log-management topics listed under [Still to come](#still-to-come) are not written yet.

Pavillion ships with enough self-healing to recover from most short-lived problems on its own — Docker healthchecks plus the `autoheal` sidecar that restarts unhealthy containers. It ships two alerts, both emailed to the instance's administrators: a backup-failed email when a backup still fails after its retries, and the disk warning and critical emails when the disk holding the backups passes its warning or critical threshold, covered in [When the disk alert arrives](#when-the-disk-alert-arrives). Every other alert is yours to wire. If your instance is down at 3am, nothing is going to wake you up unless you set that up yourself. What Pavillion does give you is something you can wire to: a metrics endpoint that reports backup, disk, database and job-queue health in the format most monitoring tools already read. This guide can help you add monitoring, so you find out the backup disk is filling up before your backups fail.

## Metrics for an external monitor

### What the endpoint serves

The `app` container serves [OpenMetrics](https://openmetrics.io/) text at `/metrics` on port **9464** — a second listener, separate from the application on port 3000. Every series starts with `pavillion_`:

| Series | What it tells you |
|--------|-------------------|
| `pavillion_backup_last_success_timestamp_seconds` | When the most recent verified database backup finished |
| `pavillion_backup_last_success_size_bytes` | How large that backup was |
| `pavillion_backup_offsite_last_success_timestamp_seconds` | When the most recent [off-host copy](./backups#copy-backups-off-the-server) of a backup succeeded. Missing until one has |
| `pavillion_backup_offsite_enabled` | Always `1` while the off-host copy is on, and missing while it's off |
| `pavillion_backup_offsite_state_written_timestamp_seconds` | When the worker last recorded the off-host copy's state, which it does each time it starts and after each successful copy |
| `pavillion_restore_drill_last_success_timestamp_seconds` | When a restore drill last passed. Missing until one has; a failed drill does not move it |
| `pavillion_disk_total_bytes`, `pavillion_disk_free_bytes`, `pavillion_disk_used_bytes` | Filesystem usage, one sample per `volume` label: `backups` and `media`. `total` includes blocks the filesystem reserves for the system, so `used` plus `free` can come to less than `total`, and the usage percentage that matches `df` and the disk alert email is used ÷ (used + free) |
| `pavillion_disk_snapshot_timestamp_seconds` | When the background worker last measured a volume. Only `volume="backups"` carries it — see below |
| `pavillion_db_size_bytes` | The database's size on disk |
| `pavillion_queue_depth` | Background jobs waiting or running, one sample per `queue` label |
| `pavillion_queue_failed_jobs` | Background jobs that failed in the last 24 hours, per `queue` |
| `pavillion_federation_unprocessed_activities` | Federation activities stored but not yet processed, one sample per `direction` label: `inbound` and `outbound` |
| `pavillion_federation_oldest_unprocessed_timestamp_seconds` | When the longest-waiting unprocessed activity was stored, per `direction`. Missing while nothing is waiting |

The backup volume is mounted on the worker container, not the app, so the worker measures it once an hour and the app reports the last reading. That's why the backups volume has a snapshot timestamp and the media volume, which the app measures live on every scrape, doesn't.

The three off-host copy series appear only while the off-host copy is on. `pavillion_backup_offsite_enabled` exists only to tell "never succeeded" from "off", because the last-success series is missing in both cases. If `pavillion_backup_offsite_state_written_timestamp_seconds` is older than the worker's last restart, the worker couldn't record its settings when it started, so don't trust the enabled marker. The series is in Unix seconds, and Docker reports the start time as a date, so run this on the server to print the start time in Unix seconds too:

```bash
date -d "$(docker inspect pavillion-worker --format '{{.State.StartedAt}}')" +%s
```

On a healthy instance the series is the larger of the two numbers.

A series with nothing to report is **missing, not zero**. On a fresh instance the two `pavillion_backup_last_success_*` series appear after the first nightly backup and the `backups` disk series after the worker's first hourly check. On an instance that stores media in S3 the `volume="media"` samples never appear, because there's no local disk to measure.

Nothing in the endpoint describes your calendars, your events, or the people who visit them. No series or label is derived from any of those. By design, instance metrics are about system health, not service content.

These names are a stable contract: you'll put them in alert rules that live on your side, not ours. If one is ever renamed or removed, this guide will carry a deprecation note first.

### Private by default

Docker Compose never publishes port 9464 to the host. Only containers on the same Compose network can reach it — a scraper you run alongside Pavillion, for instance. That holds whether you use the bundled Caddy, your own proxy, or no proxy at all, and there's nothing to configure to get it.

The listener has **no built-in authentication**. Anyone who can reach the port can read it. That's fine while it stays unpublished, and it's the reason everything in [Exposing the metrics on purpose](#exposing-the-metrics-on-purpose) involves authentication.

The data exposed is operational, not personal: the endpoint carries no visitor data, but it does describe your instance's internals to whoever reads it — how close the disks are to full, how big the database is, whether background jobs are failing. The backup timestamp deserves particular care. To someone planning to damage the instance, it says how much data a destructive act right now would cost you, and when the next backup window falls. The off-host copy series add whether a copy exists away from the server and how old the newest one is. If you open a path to the endpoint, through a proxy route or a published port, you take on that exposure.

Two settings in `config/local.yaml` (or their environment variables) shape the listener:

| Setting | Environment variable | Default |
|---------|----------------------|---------|
| `housekeeping.monitoring.metrics.port` | `METRICS_PORT` | `9464` |
| `housekeeping.monitoring.metrics.bindAddress` | `METRICS_BIND_ADDRESS` | `0.0.0.0` |

`0.0.0.0` is correct inside the container: a companion scraper on the Compose network has to be able to reach it, and the unpublished port is what keeps it private. If you run Pavillion directly on a host instead of in Docker, set the bind address to `127.0.0.1` — there, `0.0.0.0` puts an unauthenticated endpoint on every network the machine is attached to. Changing either setting never publishes the port. `housekeeping.monitoring.metrics.enabled: false` turns the listener off.

The project's reasoning for this posture is recorded in [DEC-017: Operational Telemetry Exposure](https://github.com/stephenhoward/pavillion/blob/main/docs/decisions/dec-017-operational-telemetry-exposure.md).

### When to use `/health` or the metrics port

They answer different questions, so point different watchers at them.

- **`/health` on port 3000** answers *is it up?* It returns a plain yes or no and nothing else, because it's public. Point an external uptime check at it — something running somewhere other than your server, through your normal domain.
- **The metrics port** answers *is it healthy?* Disk, backups, database, queues. Point a scraper at it from inside the Compose network.

The quick test: if the watcher lives outside your server, it gets `/health`. If it sits on the Compose network next to the app, it gets the metrics.

### Worked example: Prometheus as a companion container

Pavillion doesn't bundle or require a monitoring stack. The endpoint is the contract; which scraper reads it is your choice, and if you already run monitoring, point it at `app:9464` and skip this section. The example below uses Prometheus because it reads the format natively. Anything that speaks OpenMetrics works the same way.

The scraper lives in its own directory, as its own Compose project, outside the Pavillion checkout. That's deliberate: upgrading Pavillion replaces `docker-compose.yml`, and `./bin/deploy.sh` refuses to upgrade a checkout with stray files in it. A separate project that joins Pavillion's network from the outside survives both.

**1. Find Pavillion's network name.** Compose names the network after the project, which by default comes from the name of the directory you cloned into — `pavillion_default` for a checkout at `/opt/pavillion`, but don't assume it. Read the project name off the running app container and write it into a fresh directory:

```bash
mkdir -p ~/pavillion-monitoring && cd ~/pavillion-monitoring
PROJECT=$(docker inspect pavillion-app --format '{{index .Config.Labels "com.docker.compose.project"}}')
echo "PAVILLION_NETWORK=${PROJECT}_default" > .env
cat .env
```

**2. Write the scrape configuration** as `~/pavillion-monitoring/prometheus.yml`:

```yaml
global:
  scrape_interval: 60s

scrape_configs:
  - job_name: pavillion
    static_configs:
      - targets: ['app:9464']
```

**3. Write the Compose file** as `~/pavillion-monitoring/compose.yaml`:

```yaml
services:
  prometheus:
    image: prom/prometheus:v3.5.0
    restart: unless-stopped
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - prometheus-data:/prometheus
    ports:
      # Loopback only: the Prometheus UI has no authentication either.
      - "127.0.0.1:9090:9090"
    networks:
      - pavillion

networks:
  pavillion:
    name: ${PAVILLION_NETWORK}
    external: true

volumes:
  prometheus-data:
```

**4. Start it and check it's collecting:**

```bash
docker compose up -d
# Give it a minute for the first scrape, then:
curl -sG http://127.0.0.1:9090/api/v1/query --data-urlencode 'query=up{job="pavillion"}'
curl -sG http://127.0.0.1:9090/api/v1/query --data-urlencode 'query=pavillion_db_size_bytes'
```

The first query should come back with a value of `"1"` — the scraper reached the app. The second should show your database's size in bytes. To browse the Prometheus UI from your own machine, tunnel to it rather than publishing it: `ssh -L 9090:127.0.0.1:9090 you@your-server`, then open `http://localhost:9090`.

If the first query returns `"0"`, check the endpoint directly from the Pavillion checkout, which takes the scraper out of the picture:

```bash
cd /opt/pavillion
docker compose exec app node -e "fetch('http://localhost:9464/metrics').then(r => r.text()).then(console.log)"
```

**A note on what joining the network grants.** A container on Pavillion's Compose network can reach every service on it, not only the metrics port: the app's main listener, and PostgreSQL on port 5432. The database still asks for its password, but the network no longer stands in the way. That's an accepted trade-off for scraping from inside, and it's why the example is one scraper and not a full dashboard-and-alerting stack — every image you attach is one more thing with a route to your database. Run a scraper image you trust, pin its version as the example does rather than tracking `latest`, and update it on purpose.

### What to alert on first

Start with these alerts. The third is only for instances that use the off-host copy. How they reach you — email, chat, a pager — is your monitoring tool's job; Pavillion ships no rule files.

**First: the backup-disk snapshot going stale.**

```promql
time() - pavillion_disk_snapshot_timestamp_seconds{volume="backups"} > 7200
```

If the worker dies, the app keeps reporting the last disk reading it saw, and those numbers look healthy forever. The worker measures every hour, so a snapshot older than two hours means at least one check was missed. Keep the `volume="backups"` label in the expression: the disk series are keyed by volume, and an unlabelled rule quietly starts covering every volume that gains a snapshot later, with a threshold chosen for this one.

**Second: the scrape itself failing.**

```promql
up{job="pavillion"} == 0
```

When the scraper can't reach the app, every other alert goes silent with it. This one is the alert that tells you the others can't fire.

**Third: the off-host copy going stale.**

```promql
pavillion_backup_offsite_enabled == 1 unless (time() - pavillion_backup_offsite_last_success_timestamp_seconds < 3 * 86400)
```

This alert fires when the off-host copy is on and no copy has succeeded in the last three days, including when none has ever succeeded. Three days suits the default nightly backup; if yours runs less often, raise the number. The alert also fires between turning the off-host copy on and the first successful copy. Run `./scripts/backup.sh create` to make that first copy right away.

The alert can fire only while `pavillion_backup_offsite_enabled` exists. After you turn the off-host copy on and apply the settings to the worker, check that this series appears. If it doesn't, see [Things that trip people up](#things-that-trip-people-up).

If the off-host copy is turned off by accident, say by a lost `.env` line, `pavillion_backup_offsite_enabled` disappears and this alert goes silent. Add a companion check:

```promql
absent(pavillion_backup_offsite_enabled)
```

It also fires when the scrape itself fails, so if this check and the `up` alert fire together, fix the scrape first. If you turn the off-host copy off on purpose, remove this check.

### Exposing the metrics on purpose

If your scraper lives somewhere else — a monitoring server you already run for other things — you'll need to open a path to the endpoint. Route it through your reverse proxy with authentication. Publish the port directly only when the scraper sits on a network you control.

::: warning Never expose the metrics endpoint without authentication.
It has none of its own. An open metrics route tells anyone who finds it when your backups run and how full your disks are.
:::

**Through the bundled Caddy (preferred).** The route inherits Caddy's TLS, so the credentials and the metrics both travel encrypted. From the Pavillion checkout, generate a password hash — the command prompts for the password, so it stays out of your shell history:

```bash
cd /opt/pavillion
docker compose --profile standalone exec caddy caddy hash-password
```

Save the following as `caddy-extras.d/metrics.caddyfile`, with the hash in place of the placeholder:

```caddy
handle /_metrics {
	basic_auth {
		scraper PASTE_THE_HASH_HERE
	}
	rewrite * /metrics
	reverse_proxy app:9464
}
```

Validate and restart Caddy:

```bash
docker compose --profile standalone exec caddy caddy validate --config /etc/caddy/Caddyfile
docker compose --profile standalone restart caddy
```

Your remote scraper then reads `https://your-domain/_metrics` with the username `scraper` and that password. To narrow it further, add a `remote_ip` matcher with your scraper's address alongside the path. Snippets in `caddy-extras.d/` are gitignored, so the route survives upgrades.

::: tip <Lightbulb /> A note on the underscore.
A calendar can be named `metrics`, and its public page lives at `/metrics` on your domain. A route there would hide that page. No calendar name can start with `_`, so `/_metrics` can never collide with one.
:::

If you run your own proxy on the host instead of the bundled Caddy, it sits outside the Compose network and can't reach `app:9464`, so it needs the port published to loopback first — the next variant — and then the same shape of route: a path that can't be a calendar name, authentication, and TLS.

**By publishing the port.** This serves the metrics as plain HTTP, with no TLS and no password, so where it's published is the only protection it has. Bind it to loopback or to a private interface — a VPN or internal-network address — never to all interfaces. Create `docker-compose.override.yml` in the Pavillion checkout, and tell git to ignore it so `./bin/deploy.sh` doesn't treat it as an uncommitted change:

```yaml
services:
  app:
    ports:
      - "127.0.0.1:9464:9464"
```

```bash
cd /opt/pavillion
echo docker-compose.override.yml >> .git/info/exclude
./bin/deploy.sh
```

Replace `127.0.0.1` with a private address if the scraper is elsewhere on a network you control. Don't rely on a host firewall to cover a port published on every interface: Docker inserts its own rules ahead of UFW's, so a UFW rule won't stop traffic to a published port.

Whichever route you choose, glance at your proxy's access log for that path now and then. A scrape from an address you don't recognize is how you find out a credential has leaked.

### Things that trip people up

**The backup-snapshot alert never fires on a new instance.** The expression above compares against a series that doesn't exist until the worker's first hourly check, and a missing series raises nothing. If the worker never comes up at all, the alert stays quiet forever. Once the instance has been running for more than an hour, `absent(pavillion_disk_snapshot_timestamp_seconds{volume="backups"})` catches that case.

**You turned the off-host copy on, but its series are missing.** The **Off-host copy** card in the admin panel is missing too. Look at `docker compose logs worker | grep 'Off-host'`:

- **There's no `Off-host backup copy` line at all.** This is the likelier cause: the settings never reached the worker. Run `docker compose up -d --force-recreate worker`, which applies changes to `.env` and to `config/local.yaml`, then follow [Check the setup](./backups#check-the-setup). Never put the access key or its secret in `config/local.yaml`, because the app container reads that file too. [Backups](./backups#copy-backups-off-the-server) shows where they go.
- **There's an `Off-host backup copy` line and an `Off-host copy state not recorded` line.** The settings arrived, but the worker couldn't save its state to the database. Copies may still be running. Once the database is healthy, run `docker compose restart worker` to try again.

The worker saves its state even when the off-host copy is off, so an `Off-host copy state not recorded` line on its own doesn't show that the settings arrived. Start with the first bullet in that case.

If neither fits, the app may be unable to read the state from the database. The series and the card return when it can.

**`docker compose down` on Pavillion while the scraper is attached.** Compose can't remove a network that another project's container is still using, so the command complains about the network. Stop the scraper first (`docker compose down` in `~/pavillion-monitoring`), then take Pavillion down, then bring the scraper back up after Pavillion is running again — a recreated network is a new network, and the scraper has to rejoin it. Routine upgrades through `./bin/deploy.sh` don't remove the network, so they don't hit this.

**Expecting zeros on a fresh install.** Missing `pavillion_backup_last_success_*` series mean no backup has succeeded yet, not that something's broken. Don't write alerts that treat absence and zero as the same thing.

## Outbound federation delivery

Every event a calendar publishes, edits, deletes or reposts is written to the `ap_outbox` table first, then delivered to the calendar's followers. (On PostgreSQL there's one step before that for events; see below.) Each row records how that went in its `processed_status` column:

| Status | What it means |
|---|---|
| `ok` | Delivered to every follower. |
| `partial: …` | Delivered, but one or more followers couldn't be reached. The text after the colon names them and says why. One of the failures it records is a follower whose inbox Pavillion couldn't find, written as `no inbox found for <host>`; for that failure the text names only the follower's host. A public activity still appears in the calendar's public outbox, so anyone who follows the calendar later will see it when they load the outbox. Non-public rows, such as the Accept that answers a follow, never appear in the public outbox, whatever their status. |
| `error: …` | Pavillion couldn't finish processing the activity, so it isn't published and isn't in the public outbox, though followers it reached before the failure may already have it. The text says what failed. One error never stops the rows behind it. |
| `skipped: superseded` | A delivery that was interrupted (by a restart, say) and that the calendar had already taken back by the time Pavillion got to it — an event deleted, a repost undone, a follow withdrawn, or an event edited again by a later update. Pavillion sends the deletion or undo instead of resurrecting the original, and the original stays out of the public outbox. |
| `bad message type` | An activity type Pavillion doesn't know how to send. Not delivered and not in the public outbox. |
| empty | Not delivered yet. |

If the app restarts while it's delivering, the rows it hadn't finished stay empty. When the app starts again it delivers them, and it checks again every minute for any it missed, leaving anything written in the last 15 minutes to normal delivery. A follower can occasionally receive the same activity twice after a restart; that's expected.

**Event publishing can queue ahead of the outbox.** On PostgreSQL, publishing, editing and deleting an event pass through a short queue that lets four of them write their outbox rows at a time, so a bulk import can't use up the database connection pool. During a large import, events wait in that queue before they reach `ap_outbox`. Two warnings tell you about it:

- `[ActivityPub] Event-lifecycle handler backlog reached warning threshold` is logged once when 1000 events are waiting, with the count as `pendingCount`. Nothing is lost; publishing is falling behind the import and will catch up. A backlog that stays above 1000 doesn't repeat the line.
- `Queued ActivityPub event-lifecycle handlers dropped at shutdown` is logged when the app shuts down with events still waiting, with the count as `pendingCount`. Those events have no `ap_outbox` row yet, so the catch-up above can't deliver them after the restart, and followers won't hear about them. Avoid restarting while a large import is still publishing.

Each row marked `error:` writes a log line naming the activity and the calendar, and each catch-up pass logs a summary (`Outbox drain finished`) with how many rows it delivered, failed and skipped.

An ICS import that tells its owner events *may not have finished processing* writes its own lines to the app container's log, ahead of the outbox. [Troubleshooting](./troubleshooting#an-import-says-events-may-not-have-finished-processing) covers how to find that import's lines from the calendar's name and the time of the import.

**Counting what's waiting.** To see how many rows are waiting, by type, from the server:

```bash
docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c \
  "SELECT type, count(*) FROM ap_outbox WHERE processed_time IS NULL GROUP BY type ORDER BY type;"'
```

The database container already knows its own user and database name, so the command reads them from there and needs no editing. A handful of rows in the last few minutes is normal traffic. Rows days old mean deliveries were interrupted and not yet caught up.

The metrics endpoint reports the same count without a shell on the server: `pavillion_federation_unprocessed_activities{direction="outbound"}` (and `inbound` for received activities). A non-zero count is normal, since it includes rows still inside the 15-minute window left to normal delivery. To alert on a catch-up that has stopped working, watch the age of the oldest row instead: `time() - pavillion_federation_oldest_unprocessed_timestamp_seconds > 1800` for 5 minutes. Thirty minutes is past the 15-minute window plus the one-minute catch-up check, so it fires only on rows the app has had a chance to deliver and didn't.

**The first start after upgrading.** Before Pavillion could catch up on interrupted deliveries, those rows were left behind for good. The first start of a version that catches up delivers all of them, however old. Run the count above before you upgrade so you know how many to expect; activities that were since deleted or undone are skipped rather than sent.

<!-- The disk alert emails (src/server/housekeeping/model/disk-alert-guide-url.ts) and bin/deploy.sh's failed-download message link this heading's anchor, #when-the-disk-alert-arrives. Do not rename the heading. -->
## When the disk alert arrives

This section is for an administrator who has just received Pavillion's disk warning or critical email, and it doesn't assume you use Docker day to day. It starts with two measurements. Each step after them begins with what the measurements showed, so take both measurements first and then follow the step that matches. Step 4, the commands never to run, applies whichever step matches.

Run the commands on the server, from the Pavillion checkout (`/opt/pavillion` if you used `bin/provision.sh`). If someone else runs the server for you, send them this section.

### 1. Confirm which disk is full

Name the host backups directory in this command: the folder `BACKUP_HOST_DIR` names in `.env`, or `/opt/pavillion/backups` if it is not set. `bin/deploy.sh` sets it to `<install dir>/backups` on new installs.

```bash
df -h /opt/pavillion/backups
```

The email's figure is for the disk that holds that directory. Naming the directory matters because `/opt` can be a separate mount, and `df -h /` would then show a different disk. The **Mounted on** column names the disk. `df` rounds **Use%** up to a whole percent and the email shows one decimal, so 87.3% in the email appears as 88% here. To check the email's figure against it, round the email's up to the next whole percent.

The email lists `docker system df` first and `df -h` second. This section starts with `df` because step 2 compares Docker's sizes with the used figure from this step; take both measurements before you act on either.

It's the same disk the metrics endpoint reports as `volume="backups"`, and the one behind the **Disk Usage** bar in the **System Status** panel under **Settings → Instance → General** (expand the panel to see the bar). The **Measured** line under the bar says when the worker last checked. The worker checks once an hour, so after you free space the panel can take up to an hour to show it.

### 2. See what Docker is holding

```bash
docker system df
```

The output looks like this (the figures here are made up):

```
TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE
Images          11        7         8.4GB     5.2GB (61%)
Containers      7         7         1.1MB     0B (0%)
Local Volumes   7         6         2.6GB     0B (0%)
Build Cache     0         0         0B        0B
```

Each row is one kind of thing Docker stores, and **SIZE** is the space it takes. Compare those sizes with the used figure from step 1 to see which row holds the space. The two tools count differently: `docker system df` uses decimal units (1 GB is 1,000,000,000 bytes), while `df -h` and the email use binary units (1,073,741,824 bytes) and label them GB. At gigabyte scale the same space reads about 7% larger in Docker's figures, so allow for that when you compare.

**RECLAIMABLE** is the part of that row no container is using right now. On the **Images** row, that's images no container runs, such as the versions left from earlier upgrades: in the sample, 5.2GB of the 8.4GB. On the **Local Volumes** row it is not space to recover. A volume counts as reclaimable when no container refers to it, and Pavillion's database and media volumes are in that state whenever their containers have been removed, by `docker compose down` for example. A stopped container still refers to its volumes.

For one line per volume with its size, run `docker system df -v`.

Measure with `docker system df` rather than by looking at Docker's folders yourself. On recent Docker versions images are stored under `/var/lib/containerd`, not `/var/lib/docker`, so measuring `/var/lib/docker` by hand under-reports what the images take.

### 3. If `docker system df` shows images hold the space

This step is an upgrade, so first check when the last backup succeeded: the **Last Backup** card in the **System Status** panel, or `pavillion_backup_last_success_timestamp_seconds` on the metrics endpoint. The [pre-upgrade checklist](./upgrading#pre-upgrade-checklist) covers the rest of what to do before an upgrade, and starts with a free-space check: its backup and media archive need room too, and when the disk is at its critical threshold the checklist tells you to rely on a nightly backup under a day old instead of taking a new one.

Then run the upgrade script:

```bash
./bin/deploy.sh
```

This is an upgrade, not only a cleanup. The script pulls the latest code and the configured version of Pavillion, starts that version (which applies any database migrations it brings) and, once the health check passes, removes the application images no container uses. It keeps two: the one now running, and the one that was running before, tagged `previous` so you can [roll back](./upgrading#rollback). It ends by logging how many images it removed and how much space that freed. Downloading the new version needs enough free space for one image.

The cleanup needs the app container to be running. With none running, the script logs `No running app container` and removes nothing, so check `docker compose ps` before you run it again. If `docker system df` still shows images holding the space afterwards and the app container is running, run `./bin/deploy.sh` once more. The first run after you upgrade from a version without this cleanup can update `bin/deploy.sh` itself and still finish with the old copy, which removes nothing. The second run uses the new copy.

**If you pin `PAVILLION_IMAGE_TAG` in `.env`:**

- Pinned to a version, such as `0.12.0`: `./bin/deploy.sh` redeploys that version, and after a healthy redeploy it still removes the application images no container uses, other than `previous`.
- Pinned to `previous`: the script stops before downloading an image and tells you to change the setting. It reads `PAVILLION_IMAGE_TAG` from your shell as well as from `.env`, so remove it from both (`unset PAVILLION_IMAGE_TAG` clears it in the shell), or set it to the version you want to run, then run the script again. [Rollback](./upgrading#rollback) explains the setting.

**If the download fails for lack of space.** The script reports `docker compose pull failed` and points to this section. Only on a server that runs nothing but Pavillion, and only while every Pavillion container is up, you can make room for the download. First list the containers:

```bash
docker compose ps -a
```

Every line should show `Up` in its **STATUS** column, and the list should include `pavillion-app`, `pavillion-worker`, `pavillion-db`, `pavillion-socket-proxy` and `pavillion-autoheal`, plus `pavillion-caddy` if you run the bundled Caddy. If one is missing or not up, stop here. Otherwise run:

```bash
docker image prune -a    # asks you to confirm
```

`docker image prune -a` removes every image on the server that no container is using. That's why both conditions matter: on a server that runs other software, it removes that software's images too, and while every Pavillion container is up, each image Pavillion needs is in use, so the command keeps it. It also removes the `previous` rollback image, so until your next upgrade tags a new one, rolling back means downloading the older version again. It removes images and nothing else: your database, media and backups are untouched.

Then run `./bin/deploy.sh` again.

### 4. Commands never to run

None of these is a cleanup step. Each can delete Pavillion's data:

- `docker volume prune`
- `docker volume prune -a` (or `--all`)
- `docker system prune --volumes`
- `docker compose down -v` (the long form is `docker compose down --volumes`)
- `docker volume rm` with any volume below, or anything else that removes one, including `rm` on a volume's files under `/var/lib/docker` or on the files in your backups directory. The one exception is `docker volume rm pavillion-backups`, and only when `bin/deploy.sh` has stopped and printed that command. Run the check it prints first, and if the script's message says the volume is not bound to a directory, copy the backups out before you remove it

The prune commands remove volumes no container refers to at that moment. What plain `docker volume prune` and `docker system prune --volumes` include depends on your Docker version: on Docker 23 and later they remove only unnamed volumes, and `docker volume prune -a` removes named ones such as Pavillion's, while earlier versions remove named volumes without the flag. `docker compose down -v` removes Pavillion's volumes outright. These are the volumes at stake:

| Volume | What it holds |
|---|---|
| `pavillion-db` | The database: every account, calendar and event, and the keys your calendars sign federation traffic with |
| `pavillion-media` | Uploaded images (event images, avatars, banners), when media is stored on the server |
| `pavillion-backups` | The link between Pavillion and the host backups directory, where the nightly database backups are written. Removing the volume disconnects that directory from Pavillion and leaves the backup files in it on disk. An install created before early March 2026 may still keep its backups inside the Docker volume instead. Check with `docker volume inspect pavillion-backups`: a `device` option under `Options` means the volume points at a host directory, and no `device` option means the backups are stored in the volume, so removing it deletes them |
| `pavillion-caddy-data`, `pavillion-caddy-config` | The bundled Caddy's TLS certificates and their keys, and its saved configuration |

### 5. If it shows something else

If `docker system df` doesn't show images holding the space, measure what Pavillion stores before you change anything:

- **The database:** `pavillion_db_size_bytes` on the metrics endpoint, or the `pavillion-db` line of `docker system df -v`.
- **Uploaded media:** the `pavillion-media` line of `docker system df -v`. The metrics endpoint's `volume="media"` series describe the disk media is stored on, not how much media there is.
- **Backups:** `du -sh` on the folder `BACKUP_HOST_DIR` names in `.env`, or on `/opt/pavillion/backups` if it is not set. The System Status panel shows the size of the last backup, not the total.
- **Anything outside Pavillion:** if those don't add up to the used figure from step 1, `sudo du -xh --max-depth=1 / | sort -h` lists the top-level folders on that disk by size.

Once you've checked those, expanding the server's disk is one option, and the right one when what fills it is data you need to keep.

## Still to come

These topics are planned for this guide and not written yet:

- The healthcheck endpoints: `app` on `/health`, `worker` on its internal port, what each one actually verifies
- How `autoheal` works, what containers it watches (the ones with `autoheal=true`), what it doesn't watch and why
- Reading container logs: `docker compose logs -f app`, what to grep for, the patterns that indicate database trouble vs. federation trouble vs. email trouble
- What Pavillion doesn't alert on: anything besides a failed backup and disk usage. Either you watch `docker compose ps` manually, or you point an external monitor at `/health`, or you accept that you'll find out when a user emails you
- A short list of external monitoring options worth considering for community-scale instances (Uptime Kuma, Healthchecks.io, Better Stack) — short on opinions about which, longer on what to watch for
- Log retention and rotation. The default is "until the disk fills up." That's almost never what you want
