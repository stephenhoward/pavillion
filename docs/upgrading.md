# Upgrading Pavillion

This guide covers upgrading your Pavillion instance to new versions.

## The Only Upgrade Command

```bash
bin/deploy.sh
```

Run this from your Pavillion checkout. The script is idempotent: it is safe
to run at any time, whether you have changes to apply or not.

`bin/deploy.sh` handles every step of upgrade:

1. Checks that your working tree is clean.
2. Runs `git pull` to fetch the latest code and configuration changes.
3. Reads `bin/deploy-manifest.tsv` to learn what secrets the new version
   requires.
4. Compares against your `.env`. Silently generates any missing
   **regenerable** secrets. Prompts you to paste (or regenerate) any
   missing **stable** secrets.
5. Runs `docker compose pull` to fetch the new image. If the new image
   replaces the one the app is running, the replaced image is tagged
   `previous` (see [Rollback](#rollback)).
6. Checks where backups go, before starting anything. If `BACKUP_HOST_DIR`
   is set and the `pavillion-backups` volume points at a different folder,
   it stops with exit code 3. If the host backups directory is missing, it
   creates the directory inside your checkout, or stops with exit code 3 if
   the directory belongs outside it (see
   [Troubleshooting](#the-deploy-stops-at-the-backups-volume-or-directory)).
   If `BACKUP_HOST_DIR` is not set and the volume already exists, it leaves
   the volume alone and does not check the directory. The one exception is a
   volume that points at `/opt/pavillion/backups` when nothing is there: the
   script adds `BACKUP_HOST_DIR=<install dir>/backups` to `.env`, then makes
   the checks above.
7. Runs `docker compose up -d` to start (or restart) containers.
8. Polls `http://localhost:3000/health` until the app responds or the
   timeout expires.
9. Once the health check passes, removes older application images that
   no container uses, keeping the running image and the `previous` one,
   and logs how many it removed and how much space that freed. After a
   failed upgrade it removes nothing.
10. Reports success or failure.

## Pre-Upgrade Checklist

Before running `bin/deploy.sh` for a major upgrade:

### 1. Review release notes

Read the [release notes](https://github.com/stephenhoward/pavillion/releases)
for breaking changes, new configuration options, or deprecations.
A release whose notes describe it as a security-only refresh of the
container image changes nothing in the application; see
[Security refreshes](security-refreshes.md).

### 2. Back up your database

Pavillion takes a database backup every night at 02:00 server time by
default. It keeps the last 7 daily backups, 4 weekly and 6 monthly, and
writes them as `pavillion_<timestamp>_<type>.dump` files to the
`pavillion-backups` volume, which `docker-compose.yml` binds to the host
folder `BACKUP_HOST_DIR` names in `.env`, or `/opt/pavillion/backups` if it
is not set. `bin/deploy.sh` sets it to `<install dir>/backups` on new
installs.

Check that the disk has room before you write anything to it. The backup
and the media archive below both land in the host backups directory, which
`docker-compose.yml` binds to the `pavillion-backups` volume. This shows the
free space on the disk that holds it, wherever `BACKUP_HOST_DIR` points:

```bash
docker run --rm -v pavillion-backups:/backups alpine df -h /backups
```

The metrics endpoint is not published on the host, so read the sizes from
inside the app container:

```bash
docker compose exec app node -e "fetch('http://localhost:9464/metrics').then(r => r.text()).then(t => console.log(t.split('\n').filter(l => /^pavillion_(db_size_bytes|disk_used_bytes)/.test(l)).join('\n')))"
```

- `pavillion_db_size_bytes` is the database's size. A backup is usually
  smaller, so keep at least that much free for it.
- `pavillion_disk_used_bytes{volume="media"}` is the space the media volume
  uses. Photos barely compress, so keep about that much free for the media
  archive. With S3 media storage the series is missing, and so is the media
  archive.

If the free space falls short of what you plan to write, or the disk is at
its critical threshold (the "CRITICAL: Disk Space" email), skip the fresh
backup and the media archive. A failed write can leave a truncated file, and
a full disk makes Postgres error. Rely on a nightly backup that is under a
day old instead: run `./scripts/backup.sh list` and note the ID of the newest
one. If the newest is older than that, free space first with
[When the disk alert arrives](monitoring-and-logs.md#when-the-disk-alert-arrives).

Otherwise, the nightly backup could be many hours old when you upgrade, so
take a fresh one right before any major upgrade, then list the backups and
note the ID of the new one. You need it if you roll back:

```bash
./scripts/backup.sh create
./scripts/backup.sh list
```

`create` only queues the job, so run `list` again until the new backup
appears. See
[Run a backup by hand](/guides/instance-administrators/backups#run-a-backup-by-hand)
for what each command does.

If you use local media storage (not S3), back up the media volume too. The
archive goes into the backups volume, never into the checkout: a stray file
there makes `bin/deploy.sh` refuse to run.

```bash
docker run --rm -v pavillion-media:/data -v pavillion-backups:/backup alpine \
  tar czf /backup/media-backup-$(date +%Y%m%d).tar.gz -C /data .
```

The file is owned by root and sits beside the database backups in the folder
`BACKUP_HOST_DIR` names in `.env`, or `/opt/pavillion/backups` if it is not set.
Move it off the server when you no longer need it.

## After the upgrade

Run the
[restore drill](/guides/instance-administrators/backups#the-restore-drill)
on the first backup taken after the upgrade: the next nightly backup, or
one you start with `./scripts/backup.sh create`. A backup taken before an
upgrade that changes the database fails the drill's migrations check, so
drill a backup only once it postdates the upgrade.

## Flags

```
bin/deploy.sh --help
```

| Flag | Purpose |
|---|---|
| `--non-interactive` | Do not prompt. Fail fast if a `stable` secret is missing. |
| `--skip-git-pull` | Skip the `git pull` step (for local development). |
| `--domain=<value>` | Supply domain for non-interactive first install. Ignored on upgrade. |
| `--health-timeout=<seconds>` | Override the `/health` poll timeout (default 120s). |

## What happens when a new version adds a required secret

Every required secret is declared in `bin/deploy-manifest.tsv`, tagged
as either `regenerable` or `stable`. The script also tracks every secret
ever provisioned on this instance in `.deploy-state` (per-instance, not
in version control). On upgrade:

- **A new secret is introduced this version** (its name is in the
  manifest but not in `.deploy-state`): the script silently generates
  it, regardless of stability. You couldn't have it; the script gives
  you one. This is the normal path for upgrades that add a new required
  secret.

- **A `regenerable` secret is missing** (was previously provisioned but
  is no longer in `.env`): silently regenerated. The associated feature
  reissues whatever tokens it had — pending DNS verifications get new
  challenges, for example. No cross-system impact.

- **A `stable` secret is missing AND was previously provisioned** (it's
  in `.deploy-state` but not in `.env` — admin lost it): the script
  prompts you (interactive) or exits with a clear error
  (non-interactive). Regenerating a stable secret has real impact
  (invalidated sessions, broken decryption, re-anonymized moderation
  reports); the script requires you to acknowledge the impact or paste
  the existing value from your password manager.

The staging webhook calls `bin/deploy.sh --non-interactive`. Because new
secrets auto-generate on upgrade, the only situation that requires
interactive intervention is recovering a previously-provisioned `stable`
secret that's gone missing — which is a rare manual-recovery scenario,
not a normal upgrade.

### One-time migration for installs that predate `bin/deploy.sh`

If `.deploy-state` is absent on first run of `bin/deploy.sh`, the script
seeds it from the contents of your `.env`. Every secret name currently
defined in `.env` is recorded as previously-provisioned, so subsequent
upgrades that touch existing secrets get the right behavior.

## Rollback

`bin/deploy.sh` does not automate rollback. It keeps the application image
your instance ran before the latest upgrade on the server, tagged
`ghcr.io/stephenhoward/pavillion:previous`, so you can go back one version
without downloading anything. If you re-run `bin/deploy.sh` after a failed
health check and it downloads a newer version, `previous` becomes the
version that failed, and once the newer version is healthy the image from
before the failed one is removed. To keep that image, roll back to it
before re-running.

After a healthy upgrade, `bin/deploy.sh` removes every other application
image that no container uses, keeping only the running image and the
`previous` one. To go back further, pin that version and Docker downloads
it again (step 3 below).

Two limits apply:

- Rolling back to `previous` after the newer version has applied database
  migrations may not be supported. The older version may not run against
  the migrated database, which is why step 1 below restores your backup.
- The cleanup assumes one Pavillion instance per server. It removes any
  application image no container uses, so a second Pavillion stack on the
  same server, using the same image repository at another tag, loses its
  image whenever its containers have been removed (by `docker compose down`,
  for example).

If an upgrade fails:

1. While the upgraded version is still running, restore the database
   backup you noted before the upgrade:

   ```bash
   ./scripts/backup.sh restore <backup-id>
   ```

   The command asks you to confirm, and can end with `Failed to restore
   backup` and exit code 1 even when your data comes back. See
   [Rolling back a running instance](/guides/instance-administrators/backups#rolling-back-a-running-instance)
   for what you will see. Do not restart the app, and ignore that section's
   advice to restart it: the upgraded image would run its migrations and
   migrate the restored database forward again. Go straight to step 2, and
   check the result after step 3 starts the older version.

   The restore does not remove objects the upgrade's migrations created.
   The older version will run beside them.

   The restore runs in the worker, which starts only after the app is
   healthy. If the upgraded version never gets that far, this step is not
   available. The guide does not yet give a tested procedure for that case.
   The backup file you took before the upgrade stays on the host, in the
   folder `BACKUP_HOST_DIR` names in `.env`, or `/opt/pavillion/backups` if
   it is not set. If you switched the volume to another folder after taking
   that backup, the file is in the old folder unless you copied it (see
   [The deploy stops at the backups volume or directory](#the-deploy-stops-at-the-backups-volume-or-directory)).

2. Stop the containers:

   ```bash
   docker compose down
   ```

3. Pin the image to start by setting `PAVILLION_IMAGE_TAG` in `.env`. To
   use the image kept from before the upgrade:

   ```bash
   PAVILLION_IMAGE_TAG=previous
   ```

   To use an older version, name it instead, for example
   `PAVILLION_IMAGE_TAG=0.12.0`. Image tags carry no `v`; the `v` belongs
   to the release name.

   Leave `docker-compose.yml` as it is: `bin/deploy.sh` refuses to run
   when the repository has local changes. The variable is described in
   the [environment variable reference](deployment.md#environment-variable-reference).

4. Start the pinned version:

   ```bash
   docker compose up -d
   ```

5. Verify: `curl http://localhost:3000/health`.

Before your next upgrade, remove the `PAVILLION_IMAGE_TAG` line, or set it
to the version you are upgrading to. While it says `previous`,
`bin/deploy.sh` stops before downloading anything and tells you to change
it, because the `previous` image exists only on your server.

## Troubleshooting

### "Working tree is not clean"

The script requires a clean working tree to run `git pull`. Options:

- Commit or stash your local changes, then re-run. If `git status` lists a
  backup file (a `.sql`, `.dump` or `media-backup-*.tar.gz`), do not commit it:
  it holds your data, including federation signing keys. Move it out of the
  checkout, into the host backups directory for example, then re-run.
- Pass `--skip-git-pull` to skip the pull and proceed with what's on disk.

### "Secret X is missing (stable, non-interactive mode)"

A new version added a required `stable` secret that is not in your
`.env`. Options:

- Re-run interactively: `bin/deploy.sh` (without `--non-interactive`).
  The script will prompt you to paste the value or generate a new one.
- Or manually: generate with `openssl rand -base64 32`, append
  `X=<value>` to `.env`, and re-run.

### The deploy stops at the backups volume or directory

`bin/deploy.sh` checks where backups go before it starts the containers, and
exits with code 3 in two cases. Each message prints the commands for its fix,
except the one that copies your existing backups, which is in step 3 below.

**"The Docker volume pavillion-backups points at …, but BACKUP_HOST_DIR
is …"** A Docker volume keeps the path it was created with, so changing
`BACKUP_HOST_DIR` does not move it, and backups would not go to the new
folder.

If the message says the volume is not bound to a directory, your backups are
inside the volume and removing it deletes them. Do not remove it until you
have copied them out in step 3. Otherwise, removing the volume leaves the
files in the old folder where they are.

1. Check what uses the volume:

   ```bash
   docker ps -a --filter volume=pavillion-backups
   ```

   If it lists anything other than this instance's worker,
   `pavillion-worker`, stop here: something else uses the volume.

2. If the worker is listed, remove its container:

   ```bash
   docker compose rm --stop --force worker
   ```

3. Copy your existing backups into the new folder, the one `BACKUP_HOST_DIR`
   names. Skip this step only if the message says the volume points at a
   folder, and that folder no longer exists. If the new folder does not exist
   yet, create it:

   ```bash
   sudo install -d -m 2750 -o 1001 -g "$(id -g)" <new folder>
   ```

   Then copy the files:

   ```bash
   docker run --rm \
     --mount type=volume,src=pavillion-backups,dst=/from,readonly \
     --mount type=bind,src=<new folder>,dst=/to \
     alpine sh -c 'cp -a /from/* /to/'
   ```

   The copied backups stay owned by uid 1001, the user the worker reads them
   as. Run `sudo ls -l <new folder>` and check that every backup is there
   before you go on.

4. Remove the volume:

   ```bash
   docker volume rm pavillion-backups
   ```

5. Re-run `bin/deploy.sh`.

Restoring by backup ID looks for the file in the folder the volume points at
now, so it cannot find an older backup you did not copy. Pavillion never
prunes the files left in the old folder. Delete them by hand when you no
longer need them.

**"The backups directory … does not exist"** The script creates the directory
only inside your checkout. Create it yourself with the command the script
prints, or set `BACKUP_HOST_DIR` in `.env` as it suggests, then re-run
`bin/deploy.sh`.

### Health check timed out

The containers started but `/health` did not respond within the timeout.
Check `docker compose logs app` for errors. Common causes: migration
failure, database connection issue, missing configuration in
`config/local.yaml`.

### "Disk Space Warning" or "CRITICAL: Disk Space" email

Pavillion emails its administrators when the disk holding the backups
fills past a threshold. When `bin/deploy.sh` can't download a new image
it reports `docker compose pull failed`, and a full disk is one cause.
Both messages point to
[When the disk alert arrives](monitoring-and-logs.md#when-the-disk-alert-arrives),
which starts by measuring what holds the space.

## Getting Help

If you encounter issues:

1. Check the [troubleshooting section](#troubleshooting).
2. Search [existing issues](https://github.com/stephenhoward/pavillion/issues).
3. Open a new issue with:
   - Current version and target version
   - Full output from `bin/deploy.sh` (with secrets redacted)
   - Your `config/local.yaml` (secrets redacted)
