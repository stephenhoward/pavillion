---
description: Diagnose common Pavillion failures — container start failures, database connection errors, federation silence, email not sending — by symptom, with the underlying cause spelled out.
---

# Troubleshooting

> Status: in progress. The section on [imports that may not have finished processing](#an-import-says-events-may-not-have-finished-processing) is complete. The rest of this guide is still to be written.

A symptom-indexed troubleshooting guide. Each entry names the visible failure, the underlying cause, and the fix. The aim is to teach you to read the symptom — not to memorize incantations.

## An import says events may not have finished processing

A calendar owner's ICS import notification ends with *3 events may not have finished processing. If they are missing for your followers, contact your instance administrator.* That sentence tells the owner to contact you. If you run the instance and own the calendar, you're reading the right guide.

The events are saved on the calendar. After an import saves its events, Pavillion runs follow-up work on each new or changed one, mainly two things: working out its dates for the public page, and writing it to the calendar's outbox so it reaches the calendar's followers. The import waits for that work for up to `database.pool.acquire` plus 15 seconds (45 seconds with the default 30-second acquire timeout), then reports. The number in the sentence counts the events whose follow-up work failed, plus those whose work was still running when the wait ran out. It says nothing about delivery to other instances; [Outbound federation delivery](./monitoring-and-logs#outbound-federation-delivery) covers that.

Look in the app container's log for five lines:

```bash
docker compose logs app | grep -E 'dispatch_incomplete|late_settled|Instance rebuild failed|Domain-event handler failed|Unguarded domain-event listener failed'
```

- **`ics.sync.dispatch_incomplete`**, a warning, one per import that reported a non-zero number. It carries the `importSourceId` and `calendarId` and, as `eventsDispatchIncomplete`, the number the owner saw.
- **`[ActivityPub] Domain-event handler failed`**, an error, in the `context` field. The event may not have been made ready to send to followers. An import writes one per event that failed this way, and the log message is the error itself, which tells you why the work failed.
- **`[Calendar] Instance rebuild failed for event`**, followed by the event's id, an error, in the `context` field. Pavillion couldn't finish working out that event's dates, so on this instance's public pages they may be missing or out of date. The log message is the error itself. One event can have both this line and the one above, and counts once in the number.
- **`[Events] Unguarded domain-event listener failed`**, an error, in the `context` field. Same meaning, from a step that failed outside the usual error handling. Report it as a bug, with the error message.
- **`events.dispatch.late_settled`**, a warning, written only when the wait ran out before the work finished, once the last of it has finished. Its `incomplete` field is the final number of events whose work failed. If it reads `0`, everything finished in the end and nothing is missing. It carries the same `importSourceId` and `calendarId` as the import's `dispatch_incomplete` line, so match the two by those ids.

After a large import, wait for the `late_settled` line before acting on the number: it can come back `0`, or lower than the number the owner saw. If no `late_settled` line follows a `dispatch_incomplete` line, either nothing was still running when the wait ran out, so every counted event failed and the error lines say why, or some of the work has still not finished.

**Finding the owner's import.** Ask the owner for the calendar's name and the time the import ran. The log lines carry the calendar's `calendarId`, never its name, so look the id up first. The name in the calendar's web address is the `url_name`:

```bash
docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c \
  "SELECT id FROM calendar WHERE url_name = '"'"'their-calendar'"'"';"'
```

Then find the `ics.sync.dispatch_incomplete` line with that `calendarId` whose time (the `time` field, in milliseconds since 1970) falls at the import's time. The `importSourceId` on it is how you match that import's `late_settled` line. The error lines don't carry those ids, so read them by when they were written, around the import's time. The `Instance rebuild failed` line does carry the event's id. Use it to look up the event's name and the calendar it's on:

```bash
docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c \
  "SELECT e.calendar_id, c.language, c.name FROM event e JOIN event_content c ON c.event_id = e.id WHERE e.id = '"'"'the-event-id'"'"';"'
```

**What to tell the owner:**

- **Everything finished after all.** The matching `late_settled` line reads `incomplete: 0`. Nothing is missing; the sentence appeared because the wait ran out first.
- **Some events failed.** The `late_settled` line reads more than `0`, or there is none and error lines sit around the import's time. Tell the owner that those events are saved, and give the reason the error line names. What else to say depends on the line:
  - `[ActivityPub] Domain-event handler failed`: the events didn't all get ready to send to their followers. Pavillion won't retry that.
  - `Instance rebuild failed`: the events' dates may be missing or out of date on the public page. Name the events, and tell the owner that opening each one and saving it works its dates out again. [When events may not have finished processing](/guides/calendar-owners/ics-import#when-events-may-not-have-finished-processing) covers what saving does to later imports.

Fix the cause the error lines name first, before the owner saves those events or imports again. Running the same import again doesn't repeat the failed work: an event that hasn't changed at the source is left as it is.

**Dates correct themselves within a week.** A weekly job in the worker container works out the dates of every event again, by default on Sunday morning. When it's done it logs `Event instance refresh completed`, with the number of events that `failed`. Each of those has its own `Event instance refresh failed` line with the `eventId`. The job sends nothing to followers, and nothing retries the events that didn't get ready to send.

## Planned scope

- **Container won't start.** Common causes: secrets missing, database password not set, port collision, migrations failed mid-run. How to read `docker compose logs app` to tell which
- **App container restarts in a loop.** Usually a startup probe failing or a runtime crash that autoheal is recovering from. Where to look in the logs to tell which
- **"JWT_SECRET must be set in production" or similar.** The secrets pipeline didn't run, or a `_FILE` variable points somewhere the file doesn't exist
- **Database connection failures.** Either the database container isn't healthy, the password is wrong, or the app started before the database was ready
- **Migrations failed.** What to do when a migration is partway through. When to retry, when to restore from backup
- **Email not sending.** SMTP credentials wrong, or right but blocked at the provider, or right but landing in spam (see [email](./email))
- **Federation looks broken.** Outbound is the worker container's job; inbound depends on your domain being reachable and your TLS being valid. The diagnostic loop in [testing federation](./testing-federation)
- **Health endpoint returns 500.** Read the app logs; the health check is usually telling you about a downstream dependency
- **"Reset everything and start fresh"** — the nuclear option, what it deletes, when it's the right call
