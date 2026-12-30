---
description: Back up a Pavillion instance — database, media, secrets, config — and test the restore before you need it.
---

# Backups

Backups are the most-skipped piece of admin work and the one that determines whether a server failure is an inconvenience or a community-rebuilding exercise.

Pavillion backs up one thing on its own: the PostgreSQL database. Everything else — media, secrets, your config — is yours to copy somewhere safe. This guide covers all four, and describes the drill that proves the database backup works.

## What to back up

In order of importance:

| What | Where it lives | Who backs it up |
|---|---|---|
| The PostgreSQL database | Docker volume `pavillion-db` | Pavillion makes nightly dumps automatically; **you** get them off the server, with the [off-host copy](#copy-backups-off-the-server) or your own tool |
| `.env` and `secrets/` | The checkout directory (`/opt/pavillion` if you used `bin/provision.sh`) | You |
| `config/local.yaml` and your reverse-proxy config | The checkout directory (`Caddyfile`, `caddy-extras.d/` for the bundled Caddy) | You |
| Media (event images, avatars) | Docker volume `pavillion-media`, or your S3 bucket | You |

Pavillion's own backup system runs `pg_dump` and, if you set it up, copies each dump to an off-site bucket. It produces no media archive and does not copy your secrets or config.

## The database

### What Pavillion does for you

The `worker` container runs `pg_dump` in custom format (`-Fc`) every night at 02:00 by default (`housekeeping.backup.schedule`) and writes a file named like `pavillion_20260315_020000_scheduled.dump` to the `pavillion-backups` volume (`/backups` inside the worker). `docker-compose.yml` binds that volume to a folder on the host, so the dumps are ordinary files you can see and copy. The folder is the one `BACKUP_HOST_DIR` names in `.env`, or `/opt/pavillion/backups` if it is not set. `bin/deploy.sh` sets it to `<install dir>/backups` on new installs. The rest of this guide calls it the host backups directory.

Old dumps are pruned on a grandparent-parent-child schedule: by default 7 daily, 4 weekly (Sundays) and 6 monthly (the 1st of the month) are kept. The schedule, the retention counts and the path are the `housekeeping.backup.*` keys in `config/default.yaml`; override them in `config/local.yaml`.

To make a backup now, or to see the ones Pavillion has made, use the commands in [Run a backup by hand](#run-a-backup-by-hand).

### "Verified" is a low bar

`list` and `status` show a Verified column. It means the dump file exists and is at least 1 KB. It does not mean the dump restores. Only a [restore drill](#the-restore-drill) proves that.

### Get the dumps off the server

The dumps live on the same machine as the database they protect. A failed disk takes both. You have two ways to get them somewhere else:

- **Let the worker do it.** Give Pavillion a bucket on an object-storage service and it uploads each verified dump right after writing it. That's the off-host copy, set up in [Copy backups off the server](#copy-backups-off-the-server) below.
- **Use what you already know.** `rsync` or `scp` to another host, your provider's snapshot feature on the host backups directory, or an object-storage sync tool, on a schedule.

Either works. The off-host copy has nothing to schedule and nothing to forget, and with the bucket settings below it survives someone breaking into the server, not just the server dying. A tool you already run for other machines is fine if it gives you the same safety.

Some guidance that isn't about tooling:

- Not on the same disk as the instance, and not in the same region if your provider is your only redundancy.
- Encrypted at rest. A dump is your whole community's data, including account email addresses and the private keys your calendars sign federation traffic with. Treat it like the secrets below.
- Frequency follows how fast events get created. For most community instances the nightly dump plus a nightly copy is enough. If losing a day of edits would be painful, copy more often, or run `./scripts/backup.sh create` before risky changes like upgrades.

## Run a backup by hand

Run these from the Pavillion directory (`/opt/pavillion` if you used `bin/provision.sh`):

```bash
./scripts/backup.sh create          # queue a backup now; the worker performs it
./scripts/backup.sh list            # every backup Pavillion knows about, with its ID
./scripts/backup.sh status          # storage use, last backup, retention, last restore drill
./scripts/backup.sh restore <id>    # replace the database with backup <id>
./scripts/housekeeping.sh           # scheduled jobs, their settings and next run times
```

`create` only queues the job. Check `list` or `status` for the result.

`scripts/backup.sh` and `scripts/housekeeping.sh` run the Pavillion CLI inside the `pavillion-worker` container, the only one that can see the backup files. Set `PAVILLION_CONTAINER` to point them at a different container. If you followed an earlier version of this guide, which had you export `PAVILLION_CONTAINER=pavillion-app`, run `unset PAVILLION_CONTAINER` and remove that line from your shell profile: the app container can't see the backup files, so a restore sent there fails.

`restore` replaces the current database: everything written since that backup is gone. Before it does, it names the database and host it will replace and asks you to confirm; check that they are this instance's before you answer. It needs a terminal to ask in, so it refuses input piped from another command or a script. Afterward, restart the app with `docker compose restart app`, unless you are rolling back a failed upgrade; then don't restart, because the upgraded image would migrate the restored database forward again (see [Rolling back an upgrade](../../upgrading.md)). A rollback by ID currently ends with `Failed to restore backup` and exit code 1 even when your data comes back; see [Rolling back a running instance](#rolling-back-a-running-instance) before you trust either. It rolls a running instance back to an earlier backup; it does not recover a lost server or an empty database. For those, see [Restoring for real](#restoring-for-real).

## Copy backups off the server

This section is for an admin who has never set up object storage. By the end, every dump the worker writes also lands in a bucket somewhere else, under a key that can add files but not delete them, and you'll have seen one arrive.

Object storage is a service that keeps files ("objects") in named containers ("buckets") and lets you reach them over HTTPS. Amazon S3 is the original. Many providers offer the same interface ("S3-compatible"), and the off-host copy should work with any S3-compatible service. Whichever you choose must offer every one of the [required bucket settings](#required-bucket-settings) below; check that before you sign up. Pick one that isn't the company hosting your server, or at least not the same data center, so that one account problem or one outage can't take both copies.

### What leaves your server

The dump is the whole database: everything Pavillion stores, not only the examples here. That includes every account's email address and password hash, moderation reports and the hashed reporter emails and IPs kept with them, the funding provider credentials you entered in the admin settings (stored encrypted, with the key in your `.env`), the private keys your calendars and user actors sign federation traffic with, and what your instance knows about other servers: followers, followed calendars and the remote actors behind them. Anyone who can read the bucket can read all of that.

Pavillion does not encrypt the dump before uploading it. There is no client-side encryption option. The protection comes from the bucket settings below and from who holds the keys to read it, so don't skip them.

### Create the bucket

The steps are the same on every provider:

1. Create a bucket. Choose a region that suits your community's data: if your members are in the EU, keep the bucket in the EU. Name it something you'll recognize, like `riverbend-pavillion-backups`. If you run more than one instance, one bucket per instance is simplest; see [Sharing a bucket between instances](#sharing-a-bucket-between-instances) before you put two in one.
2. Apply the [required bucket settings](#required-bucket-settings).
3. Create a [write-only key](#a-write-only-key) for the server, and a separate read key for restores that never goes on the server.

**Worked example: AWS S3.** In the S3 console, create a bucket in your chosen region. Leave **Block all public access** on, which is the default for new buckets. Under **Bucket Versioning**, choose **Enable**. Under **Advanced settings**, enable **Object Lock** now if you want it, in compliance mode (see [Versioning or Object Lock](#versioning-or-object-lock)). Default encryption (SSE-S3) is already on for new AWS buckets. Create the bucket, then add the lifecycle rule from the next section under **Management**.

<!-- The Backblaze B2 worked example runs through this page: the bucket here, then the keys, the variables and the restore steps. Commands checked against b2 command-line tool 5.0.4 and Backblaze's documentation on 2026-12-13.

Not yet carried out end to end against a real B2 account; replace this sentence with the date when it has been.

Untested until then: the worker completing an upload with a key that has only writeFiles, and the aws command-line tool listing and downloading with the read key limited to the prefix. -->

**Worked example: Backblaze B2.** A B2 account keeps all its data in one region. You choose the region when you sign up and can't change it afterward, so choose it with your members' location in mind. Bucket names are unique across all B2 accounts, so use your own name in place of `riverbend-pavillion-backups`.

Install Backblaze's [`b2` command-line tool](https://www.backblaze.com/docs/cloud-storage-command-line-tools) on your own computer, not on the server: you sign in to it with your account's master application key, which has full access to the account. Then create the bucket:

```bash
b2 account authorize   # asks for the master application key's ID, then the key
b2 bucket create riverbend-pavillion-backups allPrivate \
  --file-lock-enabled \
  --default-server-side-encryption SSE-B2 \
  --lifecycle-rule '{"fileNamePrefix": "pavillion-backups/", "daysFromUploadingToHiding": 180, "daysFromHidingToDeleting": 60, "daysFromStartingToCancelingUnfinishedLargeFiles": 7}'
b2 bucket update riverbend-pavillion-backups \
  --default-retention-mode compliance \
  --default-retention-period "30 days"
```

When you sign in, `b2 account authorize` prints your account details, and they include the master application key in plain text. Don't paste that output anywhere or save it, and clear the terminal afterward. Stay signed in only until you've made the keys in [A write-only key](#a-write-only-key). The last command there, `b2 account clear`, signs you out.

The second bucket command prints the bucket's settings. Find `defaultRetention` in them, and check that its `mode` is `compliance` and its `period` is 30 days. If the command failed, uploads still work but nothing is locked.

Together the commands cover all the required settings in the next section:

- `allPrivate` blocks public access, and `SSE-B2` is server-side encryption.
- B2 keeps every version of a file unless a lifecycle rule removes it, so there is no versioning setting to turn on.
- The lifecycle rule uses B2's own terms. B2 *hides* a file 180 days after it was uploaded, which is its way of marking a file deleted, and deletes it for good 60 days after that. A file replaced by a newer upload counts as hidden from the moment it was replaced, so the same 60 days apply to it.
- You don't need a setting for expired delete markers. Every B2 lifecycle rule [removes a hide marker](https://www.backblaze.com/docs/cloud-storage-lifecycle-rules) once no older version of the file is left under it.
- `daysFromStartingToCancelingUnfinishedLargeFiles` cancels a large upload that was started and never finished, after 7 days. The worker sends each dump in one piece and never leaves one behind, but anyone who gets hold of its key could, and you pay to store the parts.
- `--file-lock-enabled` and the second command turn on Object Lock in compliance mode, with a default retention of 30 days. Run both before the first backup is uploaded, because the retention applies only to files uploaded after it's set. If you decide that [versioning is enough](#versioning-or-object-lock) for you, leave out that option and the second command.

On any other provider, look for the same settings under similar names, and note the endpoint URL your provider gives for the bucket's region. You'll set it as `BACKUP_S3_ENDPOINT`. On AWS leave it empty.

### Required bucket settings

All four, not a selection:

- **Block all public access.** The bucket is never served to anyone. If your provider has a "public" or "CDN" toggle, it stays off.
- **Server-side encryption on.** The provider encrypts objects on its disks. This protects against a lost drive at the provider, not against someone holding a read key, which is why the keys matter.
- **Versioning, with expiry of noncurrent versions, or Object Lock.** A write-only key can't delete, but it can overwrite: uploading a new file under an existing name replaces it. Versioning keeps the replaced file as an older version that the write-only key can't touch. Without versioning or Object Lock, someone who breaks into your server can overwrite every copy with junk, and the copy only protects you against losing the server, not against losing control of it. All of this assumes the server's key can't delete; see [A write-only key](#a-write-only-key) for what changes when it can.
- **A lifecycle rule that expires backups.** Expire objects under the `pavillion-backups/` prefix after 180 days, which matches the default local retention of six monthly backups. With versioning on, also expire noncurrent versions after 60 days and remove expired delete markers. If you set a different prefix with `BACKUP_S3_PREFIX`, the rule must name that one, including the `/` at the end.

::: tip <Lightbulb /> A note on remote retention.
Pavillion never deletes anything from the bucket, and the local pruning schedule (7 daily, 4 weekly, 6 monthly) doesn't apply to it. That's deliberate. If the server's key could delete remote copies, a break-in on the server, or a bug in pruning, could destroy both copies at once. So expiry is the bucket's job. Without the lifecycle rule, every nightly dump is kept forever, and so is the data of every account deleted since.
:::

### Versioning or Object Lock

Both stop an overwrite from destroying a backup. Versioning keeps the overwritten object as a noncurrent version for as long as your noncurrent-version rule allows. Object Lock goes further and refuses to remove an object until its retention period ends.

- **Versioning** is enough for most instances, provided the server's key can't delete. The noncurrent-version expiry, 60 days in the lifecycle rule above, must be longer than the longest time an overwrite could go unnoticed. 60 days covers checking the bucket monthly; if you check less often, raise it, and raise it everywhere this guide uses the figure.

  On Backblaze B2, the window has to cover a hidden file as well. A key needs the `writeFiles` capability to upload, and that capability [also lets it hide a file](https://www.backblaze.com/docs/cloud-storage-application-key-capabilities). It doesn't let the key remove a version. A hidden file's versions stay in the bucket for 60 days, or until their Object Lock retention ends if that's later. Then the lifecycle rule deletes them. When you check the bucket, look for missing names as well as changed files.

- **Object Lock in compliance mode** is for an instance that wants protection even against someone who gets hold of your provider account, and it is required when the server's key can delete. On AWS, turn it on when you create the bucket; that's the simple path, and some providers allow it only then. Set a default retention shorter than your 180-day expiry, such as 30 days.

Object Lock comes in two modes, and only one holds against everyone. **Compliance mode** refuses removal by anyone, including the account owner, until retention ends, and its retention period can't be shortened once set: a longer period keeps backups past the expiry you chose, and you can't undo it. **Governance mode** can be bypassed by any user or key with the right permission, so it doesn't protect against someone who gets hold of such a key. Wherever this guide says Object Lock, it means compliance mode.

Closing the whole provider account is the exception: on B2, as on AWS, it's the [one way to delete a locked file early](https://www.backblaze.com/blog/digging-deeper-into-object-lock/). Turn on two-factor sign-in for the account, so that a stolen password isn't enough to close it.

<!-- The off-host backup test suite (through src/server/housekeeping/test/helpers/guide-policy.ts) reads the first ```json block under the ### A write-only key heading that follows and attaches it as the test key's policy. Do not rename the heading; keep <bucket>/pavillion-backups/ in that block's Resource. -->

### A write-only key

The key you put on the server should be able to add backups and do nothing else: not list the bucket, not read a backup, not delete one. On AWS, create an IAM user (for example `pavillion-backup-writer`), attach this policy with your bucket name in place of `<bucket>`, and create an access key for it:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::<bucket>/pavillion-backups/*"
    }
  ]
}
```

AWS shows the secret once. Copy the access key ID and the secret now.

`pavillion-backups/` in the policy is the prefix: the start of every backup's name in the bucket. It's the default, and `BACKUP_S3_PREFIX` changes it. The prefix Pavillion uploads under, the one in this policy and the one in the [lifecycle rule](#required-bucket-settings) must always match. If the policy names a different prefix, every copy fails. If the lifecycle rule does, the copies never expire.

Create a second key that can read the bucket, for restores, and keep it off the server, in your password manager. The write-only key can't download anything, by design. On AWS, create a separate IAM user for the read key, never the server's user: every access key on a user carries all of that user's permissions, so the server's key could then read the backups too.

**Worked example: Backblaze B2.** On your own computer, still signed in to the `b2` tool from [Create the bucket](#create-the-bucket), make both keys:

```bash
b2 key create --bucket riverbend-pavillion-backups --name-prefix pavillion-backups/ \
  pavillion-backup-writer writeFiles
b2 key create --bucket riverbend-pavillion-backups --name-prefix pavillion-backups/ \
  pavillion-backup-reader readFiles,listFiles,listBuckets,readFileRetentions,readBucketRetentions
b2 account clear       # forget the master application key on this computer
```

Each `b2 key create` prints the application key ID, then the application key, and shows the application key only this once. The first pair is for the server: the ID is the access key and the application key is the secret. The second pair is the read key, for your password manager. Both work only on this bucket and only on names that start with `pavillion-backups/`.

The server's key has only `writeFiles`. [Versioning or Object Lock](#versioning-or-object-lock) covers what that still lets it do, and what protects you.

Not every provider can make a key this narrow. Before you rely on one, check whether your provider can make a key that can upload but not delete. If it can't, two things change:

- Versioning no longer protects you. A key that can delete objects can usually delete their older versions too, so someone who breaks into the server can remove every copy. Only Object Lock in compliance mode still holds. If your provider has no compliance-mode Object Lock, choose another provider.
- The server's key can then usually read every remote backup as well, so a break-in on the server also exposes every dump in the bucket, not just the one on disk.

### Sharing a bucket between instances

If you run more than one instance, one bucket for each is simplest: every instance then uses the settings above as written, and you can skip to [Set the variables](#set-the-variables).

Share a bucket only between instances whose data the same people may hold. A key that can read the whole bucket reads every instance's dumps. Make a separate read key for each instance's prefix, or keep read access to the person who operates all of them.

Your provider must also be able to make a key that is limited to one prefix and can only upload. If a key covers the whole bucket, a break-in on one server reaches every instance's backups, and if that key can read, Object Lock doesn't stop them being read. If your provider can't limit a key both ways, use one bucket per instance, each with a key limited to that bucket.

On Backblaze B2, sign in again with `b2 account authorize` before you run any `b2` command from here on, and run `b2 account clear` when you're done.

Each instance that shares the bucket needs its own:

- **Prefix.** Set a different `BACKUP_S3_PREFIX` on each one, such as `riverbend/` and `hillside/`. Dumps are named by date and time, so two instances with the same prefix can overwrite each other's copies.
- **Write-only key.** Use the [policy above](#a-write-only-key) with that instance's prefix in place of `pavillion-backups/`, and keep the `/` before the `*`: `riverbend*` also covers `riverbend-west/`. Never use one key for several prefixes: someone who breaks into one server could then overwrite the other instances' backups too. On AWS, create a separate IAM user for each instance, because a second access key on the same user carries all of that user's permissions. For the same reason, don't rely on one instance role shared by several instances. On B2, run the [`b2 key create` command](#a-write-only-key) once for each instance, with that instance's prefix as `--name-prefix`, again with the `/` at the end.
- **Read key**, if you keep one per prefix. To recover from a break-in, it must read the objects under the prefix and their older versions, and list the bucket and its versions limited to that prefix. On AWS that's `s3:GetObject` and `s3:GetObjectVersion` on `<bucket>/riverbend/*`, and `s3:ListBucket` and `s3:ListBucketVersions` on the bucket with an `s3:prefix` condition. The read key needs its own IAM user, as in [A write-only key](#a-write-only-key). On B2, use the read key command there with that instance's `--name-prefix`.
- **Lifecycle rule.** Add one rule per prefix, with the `/` at the end. A rule for `riverbend` without it also covers `riverbend-west/`. On B2, setting a lifecycle rule with `b2 bucket update` replaces every rule the bucket already has, so repeat `--lifecycle-rule` for every prefix in the one command.

Choose prefixes where none is the beginning of another. `riverbend/` and `hillside/` work. `community/` and `community/hillside/` don't, because a key or a lifecycle rule for the first also covers the second.

If you use Object Lock, its default retention is a setting on the bucket, so the same period applies to every instance that shares it.

The prefix appears in the name of every file in the bucket and in the worker log, so name the instance in it and leave out personal data, such as someone's name or email address. [Off-host backup copy](./configuration#off-host-backup-copy) in the configuration reference lists what a prefix may contain.

#### Changing the prefix

Pavillion doesn't move the copies already in the bucket. They stay under the old prefix until a lifecycle rule expires them, so the old rule has to outlive them. On B2, sign in to the `b2` tool first and sign out after, as in [Sharing a bucket between instances](#sharing-a-bucket-between-instances).

1. Add a lifecycle rule for the new prefix, and keep the rule for the old one. On B2, give `b2 bucket update` every rule the bucket should have in one command: the old one, the new one and any other instance's. It replaces the rules already there.
2. Change the policy on the server's key to the new prefix. If your read key is limited to the old prefix, let it read both.

   On B2, you can't edit a key, so you create new keys instead:

   - Create a new pair of keys for the new prefix.
   - Put the new write-only key on the server in step 3.
   - Keep the old read key until nothing is left under the old prefix.

3. Straight after that, set `BACKUP_S3_PREFIX` and go through [Check the setup](#check-the-setup). Any copy made between changing the policy and restarting the worker fails and isn't tried again, so do these two steps together, well away from the nightly backup. On B2, once a copy has arrived under the new prefix, delete the server's old key with `b2 key delete` and that key's ID.
4. Remove the old rule once nothing is left under the old prefix, noncurrent versions included. With the figures in this guide that takes about eight months. If you remove the rule sooner, whatever is left stays in the bucket until you delete it yourself. On B2, repeat every rule that stays in the `b2 bucket update` command that removes the old one, then delete the old read key.

With Object Lock on, the retention period is the minimum: no lifecycle rule removes a copy before its retention ends.

### Set the variables

The off-host copy is on when `BACKUP_S3_BUCKET` is set, and off when it's empty. There's no separate switch. These variables are read by the worker only, and are separate from the `S3_*` variables for [media storage](./media-storage), even if both point at the same provider.

Add the non-secret settings to `.env`:

```bash
BACKUP_S3_BUCKET=riverbend-pavillion-backups
BACKUP_S3_REGION=eu-central-1
BACKUP_S3_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE
# BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com   # S3-compatible providers only
# BACKUP_S3_PREFIX=pavillion-backups/   # the default; must match the key's policy and the lifecycle rule
```

On Backblaze B2, the endpoint is `https://s3.<region>.backblazeb2.com`. The Buckets page shows it next to the bucket's name. The region to set is the part between `s3.` and `.backblazeb2.com`, and the access key is the ID of the write-only key:

```bash
BACKUP_S3_BUCKET=riverbend-pavillion-backups
BACKUP_S3_REGION=eu-central-003
BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com
BACKUP_S3_ACCESS_KEY=<ID of pavillion-backup-writer>
```

Put the secret in a file rather than in `.env`. A value passed as a plain `BACKUP_S3_SECRET_KEY` variable shows up in `docker inspect pavillion-worker` to anyone who can run Docker commands on the host. A file mounted as a Docker secret doesn't. Write the secret into `secrets/`:

```bash
cd /opt/pavillion
read -rs BACKUP_SECRET            # paste the secret, then press Enter; nothing is shown
printf '%s' "$BACKUP_SECRET" > secrets/backup_s3_secret_key.txt
unset BACKUP_SECRET
chmod 600 secrets/backup_s3_secret_key.txt
```

Reading the secret into a variable keeps it out of your shell history, which a secret typed on the command line would land in.

The file must be readable by the user the containers run as, uid 1001. If you used `bin/provision.sh` and ran the commands above as its `pavillion` user, which has uid 1001, it already is. Otherwise run `sudo chown 1001 secrets/backup_s3_secret_key.txt`. If the worker can't read the file, it exits at startup, which stops local backups too, not just the copy.

Then mount it on the worker, and only the worker, with a `docker-compose.override.yml` in the checkout. If you already have one (for example from [Monitoring and logs](./monitoring-and-logs)), add these entries to it:

```yaml
services:
  worker:
    environment:
      - BACKUP_S3_SECRET_KEY_FILE=/run/secrets/backup_s3_secret_key
    secrets:
      - backup_s3_secret_key

secrets:
  backup_s3_secret_key:
    file: ./secrets/backup_s3_secret_key.txt
```

```bash
echo docker-compose.override.yml >> .git/info/exclude
```

The last line keeps `./bin/deploy.sh` from treating the override as an uncommitted change. Skip it if the file is already excluded.

Set both the access key and the secret, or neither. One without the other is a configuration error. If the path in `BACKUP_S3_SECRET_KEY_FILE` is wrong, the worker logs `Secret file not found` at startup and carries on with an empty secret, which is that same error.

::: tip <Lightbulb /> A note on leaving the keys out.
With neither key set, the worker uses whatever credentials its environment provides, the same way the AWS command-line tool does. That's useful on an AWS server with an instance role. Anywhere else, set the keys: with a custom endpoint and no keys, the worker could sign requests to that provider with credentials meant for something else.
:::

### Check the setup

1. Recreate the worker so it picks up the new settings, and check that it stayed up:

   ```bash
   docker compose up -d worker
   docker compose ps worker
   ```

   If `ps` shows the worker restarting or exited, read `docker compose logs worker`. An unreadable secret file is the usual cause; see the ownership note above.

2. Look for the startup line:

   ```bash
   docker compose logs worker | grep 'Off-host'
   ```

   You want `Off-host backup copy enabled`, with your bucket, the endpoint host (`AWS` when no endpoint is set), the credential source (`static keys` if you set them) and the prefix, as in `"prefix":"pavillion-backups/"`. Compare that prefix with the one in your bucket's lifecycle rule and the one in the key's policy. All three must be the same, including the `/` at the end. Copies under a prefix the rule doesn't cover never expire, and a policy that covers too much never fails a copy, so this comparison is how you find out. If you see `Off-host backup copy is misconfigured; copies will fail`, the `configError` field on that line says what to fix. No line at all means `BACKUP_S3_BUCKET` didn't reach the worker.

3. Make a backup now:

   ```bash
   ./scripts/backup.sh create
   ```

4. Wait for `Manual backup completed` in the worker log. The upload happens before that line, so once it appears the copy is either in the bucket or has failed.
5. Open the bucket in your provider's console, using your read access, not the server's key. You should see `pavillion-backups/pavillion_<date>_<time>_manual.dump`, the same size as the file in the host backups directory. If you changed the prefix, look under yours instead. An access key doesn't sign in to a console, so if the read key is all you have, list the files with it from a machine that isn't the server:

   ```bash
   aws s3 ls s3://riverbend-pavillion-backups/pavillion-backups/
   ```

   Keep the prefix and its `/` in that command: a read key limited to one prefix can't list the top of the bucket. Add `--endpoint-url` for an S3-compatible provider.

From then on, every backup the worker makes, the nightly one and any you queue by hand, is copied the same way. A dump that fails the "verified" check isn't copied.

### What a failure looks like

A failed copy never fails the backup. The local dump is kept and recorded as usual, the failure is logged, and the next backup is copied as usual. The failed one is not tried again; if you want it in the bucket, copy it by hand or run `./scripts/backup.sh create`.

Pavillion sends no email about a failed copy. You can notice one in two places:

- **The admin panel.** While the off-host copy is on, the **Off-host copy** card in the **System Status** panel, under **Settings → Instance → General**, shows when a copy last succeeded, or "No off-host copy has succeeded yet". The panel starts collapsed, so select its **System Status** heading to see the cards. The panel's **Healthy** badge covers disk space only and stays the same when copies fail, so compare the card's date with the **Last Backup** card.
- **Your monitoring tool.** The metrics endpoint reports the same date as `pavillion_backup_offsite_last_success_timestamp_seconds`, and `pavillion_backup_offsite_enabled` while the off-host copy is on. [What to alert on first](./monitoring-and-logs#what-to-alert-on-first) has an alert that fires when copies stop succeeding.

If the card or the series are missing after you turn the off-host copy on, see [Things that trip people up](./monitoring-and-logs#things-that-trip-people-up) in the monitoring guide.

For the reason a copy failed, search the worker log for the exact message:

```bash
docker compose logs worker | grep 'Off-host backup copy failed'
```

The line carries the file name, the bucket, the endpoint host and the provider's error name, code, HTTP status and message. Just before it you may see `An error was encountered in a non-retryable streaming request.` That line comes from the storage library, describes the same failure, and isn't a second problem.

Common causes:

- **`AccessDenied`, 403.** The key's policy doesn't allow `s3:PutObject` on `pavillion-backups/*` in this bucket (or on your own prefix, if you set `BACKUP_S3_PREFIX`), or the bucket name or region is wrong.
- **`BadDigest`, 400.** The bytes the provider received didn't match the dump, so it refused the copy and kept nothing corrupt. The next backup is copied as usual. If every copy fails this way, something between the server and the provider is altering uploads, such as a proxy, or the provider mishandles the `Content-MD5` check the worker sends with each upload.
- **A timeout.** The worker gives up on a connection after 10 seconds, on an upload that goes quiet for a minute, and on any upload still running after 45 minutes. The whole backup job, dump and copy together, has an hour. A dump that can't upload in 45 minutes on your connection needs a closer region or a faster uplink.
- **An endpoint that isn't https.** Plain `http://` is refused, except for `localhost` and `127.0.0.1`, which are there for testing. That also rules out a MinIO container next to Pavillion, at `http://minio:9000`: a copy on the same server isn't an off-host copy.

### Restoring from the bucket

A copy in the bucket restores only together with your `.env` and `secrets/`, and those must be kept somewhere other than the server, such as your password manager. If the server is gone and they were only on it, the dump still restores, with the losses described in [What each secret does if you lose it](#what-each-secret-does-if-you-lose-it).

To restore, download the dump with your read key, from a machine that isn't the server:

```bash
aws s3 cp s3://riverbend-pavillion-backups/pavillion-backups/pavillion_20260315_020000_scheduled.dump ./restore/
```

(Add `--endpoint-url` for an S3-compatible provider. If you changed the prefix, use yours in place of `pavillion-backups/` here and in the commands below.) From there it's an ordinary dump. Run the [restore drill](#the-restore-drill) against it, which proves the copy restores, then follow [Restoring for real](#restoring-for-real). `PAVILLION_BACKUP_DIR` must be an absolute path:

```bash
PAVILLION_BACKUP_DIR="$PWD/restore" ./scripts/restore-drill.sh
```

If the file you expect isn't in the bucket, list every version under the prefix before you decide it's gone. Step 2 of [Restoring after a suspected compromise](#restoring-after-a-suspected-compromise) has the command.

- **The file has versions.** It's hidden, which on B2 the server's key can do, and you can still download a version. The lifecycle rule hides a file only once it's 180 days old. If this one is newer, and you didn't hide it yourself, treat it as a suspected compromise and follow that section from step 1.
- **The file has no versions.** If it's older than about eight months, it has expired. If it's newer, the copy may never have arrived; see [What a failure looks like](#what-a-failure-looks-like). If the worker log or an earlier check shows that it did arrive, treat it as a suspected compromise.

#### Restoring after a suspected compromise

If someone may have had the server's key, don't trust the newest object under a name. The write-only key can't read or delete, but it can overwrite a dump with another file under the same name (or, on B2, hide it), or upload new files with plausible names. A restore runs the dump's SQL against your database, so a planted dump is not harmless.

1. Delete the server's key at your provider, so it can't be used again. Make a new [write-only key](#a-write-only-key), and put it only on a server you trust: a rebuilt one, or this one once you know it's clean. On B2, deleting the old key (`b2 key delete` with its ID) and making the new one both need you signed in to the `b2` tool: sign in first and sign out after, as in [Sharing a bucket between instances](#sharing-a-bucket-between-instances). Sessions opened with the old key may keep working for up to a day after you delete it.
2. List every version under the prefix, with your read key:

   ```bash
   aws s3api list-object-versions --bucket riverbend-pavillion-backups --prefix pavillion-backups/
   ```

   For an S3-compatible provider, add `--endpoint-url` to this command and to the download in step 4.

3. Pick a version whose `LastModified` is before the earliest time the server could have been compromised. Ignore files whose names or times don't match the backup schedule.
4. Download that exact version:

   ```bash
   aws s3api get-object --bucket riverbend-pavillion-backups \
     --key pavillion-backups/pavillion_20260315_020000_scheduled.dump \
     --version-id <VersionId> ./restore/pavillion_20260315_020000_scheduled.dump
   ```

5. If you still have the server's backup listing (`./scripts/backup.sh list`) or a copy of the host backups directory, compare the file's size with the one recorded there.
6. Run the restore drill against it, as above, before restoring for real.

This works only with versioning or Object Lock on, which is one more reason they're required.

### Deleted accounts

When an account is deleted, its data stays in every backup made before the deletion, local and remote, until those backups expire. Restoring an old dump brings the account back. With the lifecycle rule above, a deleted account is gone from the bucket after at most 180 days plus the 60-day noncurrent-version window, about eight months, plus any Object Lock retention still running and up to about a day while the provider applies the rule. If someone asks when their data is fully gone, that's the honest answer, and if you restore an old dump, delete again any accounts that had been deleted since it was made.

A rollback by ID leaves some dumps on the server that local pruning no longer removes; see [Rolling back a running instance](#rolling-back-a-running-instance).

## Secrets and config

A restored database is not enough on its own. Back these up from the Pavillion directory:

- `.env`: your secrets and settings (mode 600).
- `secrets/`: the same secrets as files, which the containers read as Docker secrets.
- `.deploy-state`: records which secrets have ever been provisioned. `bin/deploy.sh` uses it on upgrade to tell a new secret from a lost one.
- `config/local.yaml`: your instance-specific configuration.
- Your reverse-proxy configuration: `Caddyfile` and `caddy-extras.d/` if you use the bundled Caddy, or your own proxy's config otherwise. See [Reverse proxy and TLS](./reverse-proxy-and-tls).

Keep these in a password manager or an encrypted store, never in the same place as the database dumps. Together they are everything someone needs to impersonate your instance.

### What each secret does if you lose it

The deploy manifest (`bin/deploy-manifest.tsv`) classifies each secret. Losing one is not equally bad:

| Secret | If lost or replaced |
|---|---|
| `DB_PASSWORD` | Must match the password the existing database volume was created with. A new value won't unlock the old volume. |
| `ENCRYPTION_KEY` | Funding provider API keys (your Stripe keys), stored encrypted in the database, can no longer be decrypted. Re-enter them in the admin settings. |
| `JWT_SECRET` | Everyone is logged out. |
| `SESSION_SECRET` | All browser sessions are invalidated. |
| `EMAIL_HASH_SECRET` | Existing hashes of reporter emails and IPs stop matching: blocked reporters, email rate limits and report-pattern history reset. |
| `CALENDAR_IMPORT_HMAC_SECRET` | Only pending ICS-import verification challenges are invalidated. `bin/deploy.sh` regenerates it. |

If you use S3 for media, `S3_ACCESS_KEY` and `S3_SECRET_KEY` are in the same place; keep them with the rest. Federation signing keys are not in `.env` at all. They are stored in the database (the `calendar_actor` table has a `private_key` column), so the database dump carries your federation identity. That is one more reason to encrypt the dumps.

So the recovery posture for "I have the database backup but lost the secrets" is: you can't use the old `DB_PASSWORD` against the old volume, but a dump restores into a new database under any password you choose; users log back in; you re-enter payment provider keys; moderation hash history resets. Without the dump the secrets are worth little. Without the secrets the dump is recoverable, with the losses in the table. Back up both.

## Media

Media is **not** in the database dump, and Pavillion does not archive it.

- **Local storage (the default).** Uploads live in the `pavillion-media` Docker volume, mounted at `/app/storage/media` in the app container. Snapshot it, or copy it with `rsync` or `tar` from a throwaway container that mounts the volume. For many instances a weekly copy is enough: lost media is annoying, but the events themselves are in the database.
- **S3-compatible storage.** If `media.storage.driver` is `s3` in `config/local.yaml`, the files are in your bucket, not on the server. Use your provider's versioning or replication; Pavillion does nothing to back the bucket up. In that case there is no media volume to copy. See [Media storage](./media-storage).

Restore the media before you start the app, or images will be broken until you do. The database holds the references; the files themselves come back only from your media backup.

## The restore drill

The restore drill answers one question: if you had to restore your newest database backup today, would it work?

Run it once by hand from the Pavillion directory, then [schedule it weekly](#run-it-every-week):

```bash
cd /opt/pavillion
./scripts/restore-drill.sh
```

You can run it on the production server while the instance is busy. The throwaway database the drill restores into has no network access, so it can't reach your real database even by mistake, and it mounts the backups read-only. It's removed when the drill ends, whether the drill passed, failed or was interrupted, and if removing it fails, the drill tells you [how to remove it yourself](#if-the-drill-leaves-its-container-behind). The one thing the drill writes to your live database is a single row recording that it ran and what it found.

### What the drill does

The drill picks the newest of the [nightly dumps](#what-pavillion-does-for-you), starts a throwaway database in its own container, restores the dump into it, and checks six things:

- **Dump fresh.** The dump is at most three days old, going by the date in its filename. Three days allows for one or two missed nightly backups. An older newest dump means the nightly backups have stopped.
- **Schema present.** The tables every Pavillion database has are there: accounts, calendars, events, and the record of which upgrades have been applied.
- **Migrations consistent.** The backup was taken from the same version of Pavillion as the code on this server. Every upgrade that changes the database ships a *migration*, and the drill compares the backup's list of applied migrations with the `migrations/` folder in `/opt/pavillion`.
- **Core tables non-empty.** The backup holds at least one account, one calendar and one event.
- **Admin account present.** The backup holds at least one admin account. An instance restored without one starts, but nobody can administer it.
- **Recent events.** The newest event in the backup was created at most 365 days before the backup was taken. A backup of an active instance whose newest event is years old is a backup of the wrong database, or of one that stopped being used.

Then it prints row counts, deletes the throwaway container, and records the result. A pass ends like this:

```
Checking the restored database...
  PASS  dump fresh
  PASS  schema present
  PASS  migrations consistent (52 migrations)
  PASS  core tables non-empty
  PASS  admin account present
  PASS  recent events

Row counts:
  account      14
  calendar     9
  event        1203

RESTORE DRILL PASSED for pavillion_20261101_020000_scheduled.dump

Note: this drill covers the database only. Pavillion's backup system
runs pg_dump and produces no media archive, so media backup remains
an operator-owned volume snapshot and is not verified here.
```

Read the row counts as well as the verdict. If you know your instance has around a thousand events and the drill restored twelve, the drill passed and your backup is still wrong.

#### Skipped checks

Two of the checks measure time, and each has a setting that widens or switches off its window:

- `PAVILLION_DRILL_MAX_DUMP_AGE_DAYS` is how many days old the dump may be. The default is 3.
- `PAVILLION_DRILL_MAX_EVENT_AGE_DAYS` is how many days before the dump the newest event may have been created. The default is 365.

Each takes a whole number of days up to 3650. Set one to `0` and the drill prints `SKIP` for that check instead of `PASS`:

```
  SKIP  recent events
```

There are two cases for `0`:

- **A dormant instance.** If nobody has created an event in over a year and that's expected, set `PAVILLION_DRILL_MAX_EVENT_AGE_DAYS=0`.
- **A dump from somewhere else.** Both checks read the dump's date from its filename, which Pavillion writes as `pavillion_YYYYMMDD_HHMMSS_<type>.dump`. To drill a dump that doesn't carry that name, set both to `0`. To drill an older dump that does, such as one from your [off-host copy](#restoring-from-the-bucket), set `PAVILLION_DRILL_MAX_DUMP_AGE_DAYS=0`.

A drill that passes with a check skipped is recorded as a pass with the skipped checks named. The **Last restore drill** card in the admin panel says so (see [When did it last pass?](#when-did-it-last-pass)). The metric and `./scripts/backup.sh status` don't: to them a skipped pass is a pass. Set a window to `0` on the command line of the run that needs it, not in the [weekly schedule](#run-it-every-week), unless the instance is dormant: a scheduled drill with a check switched off stops catching what that check is for.

### What a pass does not tell you

A passing drill means your newest database backup is a complete backup of this instance, and it restores. It doesn't mean you can survive losing the server, and it says nothing about your images.

**It is not a disaster-recovery test.** The drill runs on the server it protects, using the dumps on that server's disk, and a server that dies usually takes its disk with it. The drill doesn't use your [off-host copy](#copy-backups-off-the-server) unless you point it there, and it doesn't use the `.env` file and `secrets/` folder a rebuilt server needs, set up a new machine, or move your domain's DNS. The rehearsal that covers those is the fresh-server recovery in [Restoring for real](#restoring-for-real), run by hand on a spare machine at least once a quarter: a fresh host, the database and media restored, your `.env` and `secrets/` in place, the app starting, and you logging in. The weekly drill doesn't replace it.

**It does not check media.** Pavillion's automatic backups are database-only, and the drill never looks at the [media](#media) volume or bucket. A drill on a server whose media has never been backed up passes every week until the disk fails, and then you have every event and none of the pictures.

### Two commands that look alike

`scripts/backup.sh` also has a `restore` command. It is not the drill, and running it by mistake replaces your live database.

| | `./scripts/restore-drill.sh` | `./scripts/backup.sh restore <backup-id>` |
|---|---|---|
| What it restores into | A throwaway database it creates and deletes | **Your live database** |
| Your instance's data | Untouched | **Deleted and replaced** with the backup's contents |
| When to run it | Weekly on a schedule, and after upgrades | Only when you are recovering from a loss |
| What it takes | Nothing, or a backup's filename | A backup's ID from `./scripts/backup.sh list`, or, as `backup restore --file <path>`, a dump file (see [Restoring for real](#restoring-for-real)) |

The restore command asks you to confirm once, then drops and recreates every table in the backup. Anything written to the instance since that backup was taken is gone: new events, new accounts, federation activity. If you want to know whether your backup works, run the drill.

### Drilling a different backup

To drill a specific backup instead of the newest, pass its filename:

```bash
./scripts/restore-drill.sh pavillion_20261025_020000_scheduled.dump
```

A backup more than three days old fails the dump-fresh check. To drill one on purpose, [skip that check](#skipped-checks) for the run:

```bash
PAVILLION_DRILL_MAX_DUMP_AGE_DAYS=0 ./scripts/restore-drill.sh pavillion_20261025_020000_scheduled.dump
```

Give the filename only. The drill refuses a path. To see the filenames, list the backups through the worker container:

```bash
docker compose exec worker ls -1 /backups
```

To drill a dump that lives somewhere else, such as one you pulled back from your [off-host copy](#restoring-from-the-bucket), point `PAVILLION_BACKUP_DIR` at the folder holding it, as an absolute path. That also tests the copy:

```bash
PAVILLION_BACKUP_DIR=/home/you/restored-backups ./scripts/restore-drill.sh
```

If that dump is more than three days old, add `PAVILLION_DRILL_MAX_DUMP_AGE_DAYS=0` in front, as above.

The drill compares the dump with the `migrations/` folder of the checkout you run it from, so on another machine, run it from a Pavillion checkout at the version that made the dump.

`./scripts/restore-drill.sh --help` lists every setting the drill reads. Besides the two in [Skipped checks](#skipped-checks), two others matter on some servers:

- `PAVILLION_DRILL_IMAGE` is the database image the throwaway container runs, `postgres:17` by default. It must match the `db` service in your `docker-compose.yml`. If you've changed that, set this to the same image.
- `PAVILLION_CONTAINER` is the container the drill records its result through, `pavillion-worker` by default, like the [other scripts](#run-a-backup-by-hand). Set it only if your worker container has a different name. If no container by that name is running, the drill warns that its result wasn't recorded.

### When to run it

**Once your first backup exists.** Until a drill passes, nothing has shown that your backups restore.

**Every week, on a schedule.** Pavillion doesn't schedule the drill for you. [Run it every week](#run-it-every-week), below, sets it up.

**After every upgrade that changes the database.** Unless the release notes say otherwise, assume every upgrade does. Wait for the first backup taken *after* the upgrade before you drill: the next nightly backup, or one you start yourself with `./scripts/backup.sh create` and see appear in `./scripts/backup.sh list`. A backup taken before the upgrade fails the migrations check, correctly: the upgraded code can't run that database without migrating it again.

### Run it every week

Run the drill from root's crontab, once a week, a couple of hours after the 02:00 nightly backup.

1. Create the log file the drill will write to, readable by root only:

   ```bash
   sudo install -m 0600 -o root -g root /dev/null /var/log/pavillion-restore-drill.log
   ```

   The log describes your production database: backup filenames, table names, row counts, and on a failure the error lines `pg_restore` printed. The drill cuts row contents out of those lines, but the log still belongs with your other sensitive files.

2. Open root's crontab:

   ```bash
   sudo crontab -e
   ```

3. Add this line:

   ```
   30 4 * * 0 cd /opt/pavillion && ./scripts/restore-drill.sh >> /var/log/pavillion-restore-drill.log 2>&1
   ```

   - `30 4 * * 0` runs it at 04:30 every Sunday by the server's clock. The nightly backup runs at 02:00 UTC. On a server whose clock is set to UTC, the drill starts two and a half hours after the backup and tests the one taken that night, Sunday's, which is also the one the retention schedule keeps as a weekly.
   - `cd /opt/pavillion` runs it from the Pavillion directory, like every other script in this guide. Use your own path if you installed elsewhere.
   - `>> /var/log/pavillion-restore-drill.log` adds each run's output to the end of the log file, and `2>&1` sends the error output there too. Most of what a failure says is in the error output.

   Cron reads the time in the server's local time zone, and the backup doesn't. Run `date` to see which zone the server is in. If it's ahead of UTC, 04:30 local can come before 02:00 UTC, and the drill would test Saturday's backup instead of Sunday's; change the time so the drill runs a couple of hours after 02:00 UTC on Sunday. For a server on UTC+10, for example, that's `30 14 * * 0`.

   If you need a [skip setting](#skipped-checks), put it before the command, after the `&&`.

4. Rotate the log so it doesn't grow forever. Save this as `/etc/logrotate.d/pavillion-restore-drill`:

   ```
   /var/log/pavillion-restore-drill.log {
       weekly
       rotate 4
       missingok
       notifempty
       compress
       create 0600 root root
   }
   ```

   That keeps four weeks of logs. `create 0600 root root` sets the mode and owner of the new log file logrotate creates after each rotation, so the log stays root-only without depending on how logrotate is configured elsewhere on the server.

**Why root.** The drill needs Docker, and anyone in the `docker` group can start a container that mounts the whole host filesystem, so a `docker`-group user is root in all but name. Running the drill as one instead of root gives no protection, and root's crontab keeps the log and the schedule where only root can change them. Because root runs a script from the Pavillion directory every week, only root and `docker`-group users should be able to write to that directory: anyone who can change `scripts/restore-drill.sh` can run commands as root.

**A systemd timer works too.** If you schedule host jobs with systemd timers rather than cron, a timer running the same command as root, with the same log file, is equivalent. Pavillion doesn't ship a unit file for it.

**Cron's `PATH` is short.** Cron runs commands with only `/usr/bin` and `/bin` on the `PATH`. Docker and `flock` (which the drill needs, from `util-linux`) are there on most Linux servers. If `command -v docker` prints a path anywhere else, add a `PATH=` line at the top of root's crontab that includes it.

**One drill at a time.** The drill locks while it runs. A second drill started while one is running, say one you start by hand while the scheduled run is still going, stops at once with `Error: another restore drill is running` and exit code 1. Run it again once the first has finished.

**Watch the exit code.** Cron writes the drill's output to the log and does nothing else, so a failed drill is silent until you look. Two ways to hear about one:

- **Alert on the last pass going stale.** Have your monitor alert when `pavillion_restore_drill_last_success_timestamp_seconds` on the metrics endpoint is more than eight days old (see [Monitoring and logs](./monitoring-and-logs)). That catches a drill that failed and a drill that stopped running.
- **Alert on the exit code.** If you run scheduled jobs through something that reports their exit status, such as a check-in monitoring service or your host's monitoring agent, run the same command through it and alert on any exit code other than 0. See [Exit codes](#exit-codes).

Only the exit code catches exit 3, the one that matters most. A drill that exits 3 passed and is recorded as a pass, so the last-pass time stays fresh, while a throwaway container holding a full copy of your database is still running. If you watch only the metric, read the log for a `WARNING` after each run. Don't wait for a later drill to clean up: see [If the drill leaves its container behind](#if-the-drill-leaves-its-container-behind).

### When did it last pass?

The **System Status** panel under **Settings → Instance → General** has a **Last restore drill** card. It shows when a drill last passed and the backup it restored, or *No restore drill has passed yet*. If that pass skipped a check, the card also says *Some checks were skipped*.

If you scrape the metrics endpoint, `pavillion_restore_drill_last_success_timestamp_seconds` carries the same time (see [Monitoring and logs](./monitoring-and-logs)). It counts a pass with [skipped checks](#skipped-checks) as a pass and doesn't say a check was skipped; only the card does.

Each drill records its result in your instance's database. To see the most recent pass from the command line:

```bash
./scripts/backup.sh status
```

The status report has a section for it:

```
Last Successful Restore Drill:
  Date: 2026-11-01 04:12:09
  Restored backup: pavillion_20261101_020000_scheduled.dump
  ("Verified" on a backup means its file was written; only a drill proves it restores)
```

If it says *No successful restore drill recorded*, no backup on this instance has ever been shown to restore. Fix that first.

This section shows passes only, and doesn't say whether a pass skipped a check. A failed drill is recorded too, but the drill's own output at the time is where to read why it failed.

If the worker container isn't running when the drill finishes, the drill warns that the result wasn't recorded. The verdict it printed still stands. Don't run `backup record-drill` yourself: a row entered by hand would claim a drill passed when none did.

### Reading a failure

A failed drill means one of two things: something is wrong with the backup, or something on the server stopped the drill from testing it. Work out which first. The messages below are grouped that way.

When the backup restores but fails a check, the drill runs the remaining checks too, and ends with a line naming every check that failed:

```
RESTORE DRILL FAILED: 2 check(s) failed: migrations consistent core tables non-empty
```

#### The backup doesn't restore

```
FAIL: pg_restore could not restore pavillion_20261101_020000_scheduled.dump into the scratch database.
      The dump is corrupt, truncated, or not a pg_dump -Fc archive.
      pg_restore reported:
        pg_restore: error: input file does not appear to be a valid archive (too short?)
```

This is the failure the drill exists to catch. That backup file can't be restored, and on the day you need it, it won't be.

Drill the backup before it by name. If the older one passes, the problem is that one file. The most common cause is the backup disk filling up partway through writing it, so check the free space in `./scripts/backup.sh status`. If every recent backup fails the same way, the nightly backup job itself is broken, and the worker's log is the place to look: `docker compose logs worker`.

Some error lines end in `[redacted]`. That's deliberate. A database error can quote the contents of the row it failed on, and the drill's output often ends up in a log file or a support request, so the drill keeps the operation and the table name and cuts the rest. The output names tables and counts, never what's in a row, so it's safe to paste into a support request.

#### The backup restores but isn't what you think it is

```
FAIL: restored schema is missing expected tables: SequelizeMeta account calendar event
```

The file restored, but it isn't a full backup of a Pavillion database. Either it's a backup of some other database, or it holds only part of one. If you set `PAVILLION_BACKUP_DIR`, check that it points at the folder you meant.

```
FAIL: core tables are empty or unreadable in the restored database: event
      An empty event table in a live instance's backup means the
      dump does not hold the data the operator expects.
```

The backup holds a Pavillion database with nothing in that table: a backup of a different instance, or one taken right after a reinstall. Compare the row counts with what you know is on your instance.

On a brand-new instance with no events yet, `event` is empty and this check fails. Once your first event is in a nightly backup, it passes.

```
FAIL: admin account present: the restored database has no admin account.
      An instance restored from this dump could not be administered.
```

The backup has accounts but none of them is an admin. Restored, the instance would run with nobody able to change its settings. Check that the backup is from this instance, and that this instance still has an admin.

```
FAIL: recent events: the newest event is 412 days older than the dump, past the 365-day limit.
      A live instance's backup should hold recently created events.
```

The backup was taken recently, but nothing in it is recent: a backup of another, older database, or of this one after it stopped being used. If you set `PAVILLION_BACKUP_DIR`, check that it points at the folder you meant. If your instance really has had no new events in that long, [skip the check](#skipped-checks) with `PAVILLION_DRILL_MAX_EVENT_AGE_DAYS=0`.

#### The newest backup is old

```
FAIL: dump fresh: the dump is 9 days old, past the 3-day limit.
      Check that scheduled backups are still running.
```

The newest backup the drill could find was taken nine days ago, so the nightly backups have stopped. The backup itself may restore fine; the other checks say whether it does. Look at the last backup in `./scripts/backup.sh status` and at the worker's log, `docker compose logs worker`. A full backup disk is a common cause.

If you drilled an older backup on purpose, by name or from another folder, run it again with `PAVILLION_DRILL_MAX_DUMP_AGE_DAYS=0` (see [Skipped checks](#skipped-checks)).

Two other messages come from the same check:

- **`FAIL: dump fresh: the dump's age could not be read from its filename.`** The dump's name isn't in Pavillion's `pavillion_YYYYMMDD_HHMMSS_<type>.dump` form, usually because it was renamed or came from another tool. Set both age windows to `0` for that run. The recent-events check fails with a matching message.
- **`FAIL: dump fresh: the dump is dated more than a day in the future. Check the host clock.`** Either the server's clock is wrong or the worker's was when it wrote the dump. Run `date -u` on the server and compare it with the real time.

#### The backup and the code disagree about the version

The migrations check fails in one of two directions, and the drill tells you which.

```
FAIL: migration mismatch between the dump and migrations/
      Applied in migrations/ but absent from the dump (dump predates this checkout):
        0052_add_source_fingerprint_to_event_import_origin.ts
```

**The backup is older than the code.** If you've just upgraded, that's expected: the backup was taken before the upgrade. Take a fresh one and drill again (see [When to run it](#when-to-run-it)). If you *haven't* upgraded recently, look at the date of the last backup in `./scripts/backup.sh status`. Backups that stopped running weeks ago look like this too.

```
FAIL: migration mismatch between the dump and migrations/
      Present in the dump but absent from migrations/ (dump is newer than this checkout):
        0053_add_some_newer_feature.ts
```

**The backup is newer than the code.** Restoring it on this server would quietly take your database back a version. The usual cause is the server: the code in `/opt/pavillion` is behind the version you're running. Run `git status` and `git log -1` in `/opt/pavillion` and bring the checkout up to date before you conclude anything about the backup.

#### The drill couldn't test a backup at all

These messages say nothing about your backups. Fix the cause and run the drill again.

- **`Error: no backup files found in the backup source.`** Either no backup has ever been taken, or the drill is looking in the wrong place. `./scripts/backup.sh status` shows the last backup. If there isn't one, the worker isn't taking them. If there is, check `PAVILLION_BACKUP_DIR` or `PAVILLION_BACKUP_VOLUME`, if you set either.
- **`Error: backup file not found in the backup source: <name>`** The filename you passed is misspelled, or the retention schedule has since deleted that backup.
- **`Error: PAVILLION_BACKUP_VOLUME must be a docker volume name, not a path`** You set the volume setting to a folder, usually `/opt/pavillion/backups`. Use `PAVILLION_BACKUP_DIR` for a folder.
- **`FAIL: could not start the scratch database container.`** or **`Error: docker is not on PATH.`** Docker isn't running, the database image couldn't be downloaded, or your user can't run Docker commands.
- **`Error: another restore drill is running (it holds /run/lock/pavillion-restore-drill.lock).`** A drill was already running, usually the scheduled one. Wait for it to finish. If you think none is running, run `sudo fuser -v /run/lock/pavillion-restore-drill.lock` (or `sudo lsof` on the same path) before you assume the lock is stuck. It names every process holding the lock file, which can be a leftover child of a drill, such as a `docker exec`, as well as a drill itself. The lock is released when the last process holding it exits, however it exits.
- **`Error: flock is not on PATH.`** The drill won't run without its lock. Install `util-linux`, or add the folder holding `flock` to cron's `PATH`.
- **`Error: the drill lock … is a symlink.`** or **`… is not a regular file.`** Something replaced the lock file. Remove it, as the message says, and run the drill again. If you didn't put it there, find out who did.
- **`FAIL: the scratch database did not accept connections within 90s.`** The server is slow or busy. Run the drill again with a longer wait, for example `PAVILLION_DRILL_TIMEOUT=300 ./scripts/restore-drill.sh`. The drill refuses a wait over 3600 seconds, because the throwaway container holds a full copy of your database for as long as it waits.

### If the drill leaves its container behind

```
WARNING: the drill container pavillion-restore-drill-41827-20311 could not be removed.
         It still holds a full copy of the restored database. Remove it with:
           docker rm -fv pavillion-restore-drill-41827-20311
```

Run the command it gives you, now. The container is a running database holding an unencrypted copy of everything on your instance: account email addresses, password hashes and the private keys your calendars sign federation traffic with. Your payment provider credentials are in it only as ciphertext, encrypted with a key that lives in your environment, not in the backup. The container has no network, so only someone who can run Docker commands on the server can reach it, but it stays there until something removes it.

If every check passed, the drill still says `RESTORE DRILL PASSED` and the backup is fine. It exits with code 3 instead of 0, so that a script watching the exit code doesn't record a clean pass while the container is still running. A drill that failed (exit 1) or was interrupted (exit 130) prints the same warning when it leaves its container behind, but keeps its own exit code. After any exit code other than 0, read the log or run `docker ps` to check. On a scheduled run, the warning is in the [log file](#run-it-every-week).

Each drill also removes any container an earlier drill left behind before it starts its own, and names each one:

```
Removed a scratch container left by an earlier drill: pavillion-restore-drill-41827-20311
```

Don't count on that to clean up for you:

- It removes only containers left by this version of the drill, which marks its containers with the label `pavillion.restore-drill=1`. Containers left by earlier versions have no label and are never removed. If you ran the drill before upgrading, check once with `docker ps -a --filter name=pavillion-restore-drill` and remove anything it lists.
- It runs only when the next drill gets past its lock, its settings checks and finding the backup source. A drill that stops at an error before then removes nothing.
- If it can't remove a container, it prints a `WARNING` naming it, and the drill can still pass and exit 0.

Remove a leftover container yourself as soon as you see the warning.

If you interrupt the drill with Ctrl-C, it removes its container before it stops, and warns you if it couldn't. To check that nothing was left behind:

```bash
docker ps -a --filter name=pavillion-restore-drill
```

If it prints only the column headings, nothing is left.

### Exit codes

For anyone running the drill from a script or monitor. Alert on anything other than 0:

| Code | Meaning |
|---|---|
| `0` | Every check passed and the throwaway container was removed |
| `1` | A check failed, the drill couldn't run, or another drill was already running; the reason is in the error output. If the throwaway container couldn't be removed, the same output has a `WARNING` naming it |
| `3` | Every check passed, but the throwaway container couldn't be removed. It holds a full unencrypted copy of your database: [remove it](#if-the-drill-leaves-its-container-behind) with `docker rm -fv <name>` now |
| `130` | Interrupted. The drill tried to clean up; read the error output, or run `docker ps`, to learn whether it did |

### Things that trip people up

**`ls` on the host backups directory says *Permission denied*.** The folder belongs to the user the containers run as, uid 1001, which is the `pavillion` user if you used `bin/provision.sh`. If `bin/deploy.sh` created the folder, as it does on a new install, the group of the account that ran it can list the folder and read the dumps too. Logged in as anyone else, it looks as if your backups are missing. The drill reads them through Docker, so it doesn't need that access, and `docker compose exec worker ls -1 /backups` lists them.

**Drilling the morning after an upgrade.** The newest backup is from before the upgrade, so the migrations check fails. Nothing is wrong with your backups. Wait for the next one. The same goes for a scheduled drill that runs between an upgrade and the next nightly backup.

## Restoring for real

The restore command has two forms. Both run `pg_restore -c --if-exists` against the configured database after a confirmation prompt. `-c` drops existing objects first, so **all current data is replaced**. Both must be run from an interactive terminal: they refuse a confirmation piped in.

**Restore only a dump you made.** `pg_restore` connects as the database role Compose creates from `DB_USER`, and the official PostgreSQL image makes that role a superuser. A dump restored this way runs with those rights, so a planted dump could run commands inside the database container, not just rewrite your data. This applies to a restore by ID and most of all to `--file`, whose dump comes from outside the instance. Restore only dumps your own instance produced, and keep a copy you fetched from a bucket under the rules in [Restoring after a suspected compromise](#restoring-after-a-suspected-compromise). Running the restore as a non-superuser role is not done yet.

### Rolling back a running instance

```bash
./scripts/backup.sh restore <backup-id>
```

Restart the app afterward. The exception is rolling back a failed upgrade: don't restart the upgraded image, because its start-up migrations would migrate the restored database forward again. Follow [Upgrading](../../upgrading.md) instead and go straight to stopping the containers and starting the older image. Things to know before you run it:

- It looks the backup up by ID in the database it is about to replace, so it works for rolling back a running instance, not for recovering onto an empty server where that record doesn't exist. For that, use `--file`, below.
- It reads the dump from the backup directory, which only the `worker` container mounts, so don't point `PAVILLION_CONTAINER` at the app container for a restore.
- Rolling back a running instance ends with `Failed to restore backup` and a `pg_restore` error, `cannot drop inherited constraint "job_common_pkey"`, followed by `errors ignored on restore: 1`, and the command exits 1. Don't take the exit code or the `Failed` line alone as a failed restore. The error is about the job queue's tables, and the restore carries on past it: your calendars, events and accounts come back as they were in the backup. Restart the app and check them before you trust it (mid-upgrade rollback: don't restart; start the older image and check then). Restoring with `--file` onto an empty server, below, hasn't shown this error.
- The backup you restored, and any taken after it, drop out of `./scripts/backup.sh list` and `status`, because the list lives in the database you just rolled back. Their files stay in the backup directory and the retention cleanup no longer deletes them. They hold your community's data, including accounts deleted after the backup you restored, so the limit in [Deleted accounts](#deleted-accounts) doesn't apply to them until you remove them. They're the files dated after the backup you restored: list them with `docker compose exec worker ls -1 /backups` (see [Things that trip people up](#things-that-trip-people-up) on why `ls` on the host may say *Permission denied*) and delete the ones you don't want. Copies already sent to the bucket expire under the bucket's lifecycle rule, like any other.

### Recovering onto a fresh server

`backup restore --file <path>` restores a dump file without looking anything up in the database first, so it works on a server whose database is empty.

1. Install Pavillion on the new server (see the [Quickstart](./quickstart)), but put your backed-up `.env`, `secrets/` and `config/local.yaml` in place first, so the app comes up with your original secrets rather than newly generated ones.
2. Put the dump, owned by uid 1001, in the folder `BACKUP_HOST_DIR` names in the `.env` you restored, or in `/opt/pavillion/backups` if it is not set. If the server is gone, that's a dump you pulled back as in [Restoring from the bucket](#restoring-from-the-bucket).
3. Start only the database, and wait until `docker compose ps db` shows it healthy:

   ```bash
   docker compose up -d db
   ```

4. Restore the dump through a one-off worker container:

   ```bash
   docker compose run --rm --no-deps --entrypoint node worker \
     /app/bin/pavillion backup restore --file /backups/pavillion_20260315_020000_scheduled.dump
   ```

   `--no-deps` keeps the app down: started now, it would migrate the empty database and begin serving. `--entrypoint node` skips the container's startup script; the `pavillion` command still reads your secrets files.
5. Restore your media.
6. Start everything, then check you can log in and see your events:

   ```bash
   docker compose up -d
   ```

Before it asks you to confirm, the command reads the dump's list of applied migrations, as the [restore drill](#the-backup-and-the-code-disagree-about-the-version) does, and compares it with the migrations this version of Pavillion ships:

- **The dump is newer than this version.** It refuses and lists the migrations this version doesn't have. Restoring would leave a database the code can't run. Install the version that made the dump, by setting `PAVILLION_IMAGE_TAG` in `.env`, restore, then upgrade.
- **The dump is older than this version.** It says how many migrations the dump is behind and goes on to the confirmation. The app applies them when it starts in step 6, as it does on any upgrade. The drill flags the same gap because it asks whether your newest backup matches the code you're running, while a restore from an old dump is a normal upgrade path.
- **The file has no migration record.** It refuses, and nothing is touched.

The check confirms a version, not that the dump is genuine. It reads only the dump's own list of applied migrations, and a file can carry that list and still hold anything: the restore runs every statement in it. Only restore a dump you trust. If the server may have been compromised, follow [Restoring after a suspected compromise](#restoring-after-a-suspected-compromise) to pick a dump from before it, and run the drill first.

Do this on a spare machine before you need it, and again at least once a quarter. It's the only rehearsal that covers the media, the secrets and the app starting; the [weekly drill](#the-restore-drill) checks the database alone.

## Related

- [Monitoring and logs](./monitoring-and-logs) covers the metrics that report when the last verified backup finished and how full the backup disk is, so you hear about a failing backup before you need one.
- [Quickstart](./quickstart) generates the secrets files this guide tells you to protect.
- [Media storage](./media-storage) covers choosing local versus S3 storage.
