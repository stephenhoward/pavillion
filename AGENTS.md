# AGENTS.md

This file provides guidance to AI coding agents (Claude Code, and any other agent that supports the AGENTS.md convention) when working with code in this repository.

## Project Overview

Pavillion is a federated events calendar built with Vue.js 3 frontend and Express.js backend. It uses ActivityPub for federation, allowing organizations to share events across multiple instances. The application supports multilingual content and emphasizes accessibility and community building.

Read [docs/mission.md](docs/mission.md) before working. When a piece of work conflicts with it, the mission document wins unless a recorded decision says otherwise.

## Agent Configuration Layout

Agent configuration lives in `.agents/`, with `.claude` as a symlink pointing at it:

```
.agents/
  skills/     # SKILL.md skills — read natively by Codex, Cursor, Gemini CLI,
              # Copilot, opencode, Amp, Cline; reached by Claude Code through
              # the .claude symlink
    <skill>/
      SKILL.md
      scripts/  # deterministic CLIs this skill owns (lib/, test/ beside them)
  agents/     # Claude Code subagent definitions (Claude-specific)
  commands/   # Claude Code slash commands (Claude-specific)
  tools/      # shared vitest config + the few CLIs no single skill owns
  mods/       # Claude Code function-hook plugins (Claude-specific; not auto-loaded)
.claude -> .agents
```

`.agents/mods/` holds Claude Code mods — plugins of function hooks that run
inside the engine. Claude Code does not load them from this folder on its
own: for one session run `claude --plugin-dir .agents/mods/<mod>`; to load one
every session, put its absolute path in `CLAUDE_CODE_PLUGIN_DIRS` in the `env`
block of `~/.claude/settings.json` (user settings only — the engine ignores the
variable in project settings). Each mod's README says what it does and how to
check it. Mods are not covered by `npm test`; each carries its own
`claude plugin test <mod>` suite.

A deterministic CLI belongs in `scripts/` under the skill that owns it, not
in `.agents/tools/` — see `.agents/tools/README.md` for the current split and
how to run the tests, which cover both locations.

`.agents/skills/` is the cross-tool convention; Claude Code only scans `.claude/`, which is why the symlink exists rather than the reverse. Every `SKILL.md` must carry `name` and `description` frontmatter — Claude Code will infer them from the body, but Codex requires both. `name` and `description` are the only fields Codex documents, so treat any other key as Claude-only and don't rely on it being portable.

Write repo-relative paths as `.agents/...`. A `~/.claude/...` path means the user's personal directory and is genuinely Claude-specific — leave those alone.

**Cloning on Windows** requires `core.symlinks=true` (or Developer Mode). Without it git materializes `.claude` as a 7-byte text file and Claude Code silently finds no skills, agents, or commands.

## Development Commands

```bash
# Running the application
npm run dev              # Start frontend (Vite, 5173) and backend (Express, 3000)
npm run dev:frontend     # Frontend only
npm run dev:backend      # Backend only
npm start                # Production server

# Testing
npm test                 # Unit tests and the frontend's integration tests; NOT the server integration tests (run test:integration)
npm run test:unit        # Same tests as npm test, with less output
npm run test:integration # Server integration tests (and the client and site ones)
npm run test:e2e         # Single-instance e2e, Chromium only (fast, no Docker)
npm run test:e2e:webkit  # Specs listed in the webkit project's testMatch, in WebKit (needs: npx playwright install webkit)
npm run test:federation  # Federation e2e (requires Docker; see Federation Stack below)
npm run test:coverage    # Coverage report
npm run test:watch       # Tests in watch mode with UI

# Code quality
npm run lint             # Run ESLint
npm run lint:fix         # ESLint with auto-fix
npm run build            # Build production assets
npm run preview          # Preview production build
```

## Task Management

This project uses **bd** (beads) for issue tracking. Run `bd onboard` to get started.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim   # Claim work (sets assignee + in_progress atomically)
bd note <id> "..."    # Append a note (does not clobber existing notes)
bd close <id>         # Complete work
```

### Filing Beads

- **Before `bd create`, look for the same work already tracked.** Search open beads and open PRs by the nouns in the title:

  ```bash
  bd search "<keywords>"
  bd list --status=open
  gh pr list --state open --search "<keywords>"
  ```

  If a bead or PR covers it, update or link that instead of filing. If you file anyway, name what you checked and found in the new bead's description (e.g. "Checked: bd search 'x', open PRs 'x' — no overlap").
- **A recommendation marked out of scope is not dropped.** File a follow-up bead for it, or say explicitly that none is filed and why (e.g. "No bead: duplicates an existing one", "No bead: rejected as not worth doing"). Do the overlap search above first.

## Budget Signals

When the `budget-watch` mod is loaded (`.agents/mods/budget-watch`; inert otherwise), the engine appends `[budget]` lines to the conversation. They are facts, not instructions, arriving as user-role rows nobody typed. Never reply to one; act on the bands below. Role skills (implementer, orchestrator, reviewer) refine these rules and must not restate the vocabulary.

- `[budget] context N% (main)` / `[budget] context N% (agent <id>, <type>)` — this loop's own context fill, from 40% every 5%. Re-arms after compaction.
- `[budget] session five-hour N%, resets <time>[, about N min at current rate]` and the `seven-day` twin — account-wide rate-limit windows, shared by every parallel agent and every other session on the account. The burn-rate clause is a floor on how fast the window drains, not a forecast.

**Context bands (per loop):**
- 60%: finish the current unit; start nothing that needs more than the remaining headroom. Plan the exit.
- 75%: write the handoff (below), stop at the next clean point, report. Do not run on to auto-compact unless your role skill says compaction is acceptable for your role.

**Session bands (five-hour window):**
- Under 80%: anything may start.
- 80–90%: only interruptible or checkpointed work starts; no new multi-step efforts.
- Over 90%: interruptible work only, or a checkpointed unit the burn-rate clause says will finish.
- The limit can land mid-tool-call. The defence is durable state at every unit boundary, not a reaction at the end.

**Seven-day window:** 90% means write the handoff and stop. The rest is headroom for the human's own interactive use, not agent budget.

**Classify work by what a cut costs:** interruptible (read-only review, lint, tests, writing notes) may run to 100%; checkpointed (WIP commit plus bead note per unit) may run past 90% when the unit fits; uncheckpointable (a fresh multi-file implementation, a new wave level) does not start past 80%.

**Where handoffs live — the active bead.** The mod's resume prompt says "resume from the handoff on the active bead". The active bead is the one this session holds `in_progress` (`bd update <id> --claim`). A session working without a bead creates and claims one before it needs a handoff (`bd create --type=task` with a title naming the work). The handoff goes in the bead's notes, forward-only: every line answers "what do I do?" or "what will break me?" — no history for its own sake. `bd note` appends; `bd update --notes` replaces.

`/budget` shows readings, bands and any planned resume. `/budget resume off` cancels one. The mod resumes on its own after a five-hour reset, and after a seven-day reset only when that reset is within 3 hours.

## Commit Messages

- ALWAYS use conventional commit format

## Development Server Behavior

- Backend auto-restarts on file changes
- Database resets and re-seeds on restart
- Frontend hot-reloads without server restart
- Dev environment login: `admin@pavillion.dev` / `admin`
- App URL is http://localhost:3000 (the backend serves the HTML, which pulls JS/CSS assets from Vite on 5173) — not 5173, which returns 404 for SPA routes
- Check ports: `lsof -i :3000` (backend/app) and `lsof -i :5173` (Vite/HMR)

## Environment Quirks

Recurring agent time-wasters, verified against session history — read before shelling out:

- The Bash tool runs zsh: an unquoted glob that matches nothing aborts the **entire** command with "no matches found", including parts that would have worked. Two cases, two fixes:
  - A glob meant as a *pattern* for the tool to interpret — quote it: `--include='*.ts'`, `find src -name '*.vue'`.
  - A glob over *paths* that may not exist (`ls src/foo/seed*`, `grep x .github/workflows/*publish*`, `cat dir/*.ts`) — quoting does not help, it hands the tool a literal `*`. Don't probe with a shell glob: use the Glob tool, or `find <dir> -name '<pattern>'`, which prints nothing instead of aborting.
- Bare `===` echo separators trigger zsh equals-expansion (`=== not found`); quote them (`echo '==='`).
- zsh does not word-split an unquoted `$VAR`: `S="a b c"; cmd $S` passes one argument, `a b c`, so a variable holding several flags or paths silently becomes a single argument. When splitting is intended, use an array (`args=(a b c); cmd "${args[@]}"`) or `${=VAR}`. When a loop or grep over a variable comes back empty, suspect this first. Probe: `zsh -c 'S="a b c"; print -l $S'` prints one line (`a b c`); with `${=S}` it prints three.
- `grep` in the Bash tool is a ugrep shim, not `/usr/bin/grep`. `\+` in patterns fails with "invalid syntax" — match a literal leading `+` (e.g. git-diff added lines) with `'^[+]'`. Prefer the Grep tool for searches.
- A no-match `grep` exits 1, which marks the whole Bash call as an error and skips any later `&&` steps. Append `|| true` when zero matches is an acceptable outcome, or end compound commands with something that always succeeds.
- `npm run test:e2e` (154 tests) exceeds the default 2-minute Bash timeout; pass a 10-minute timeout when running it.
- Running a single integration test file requires the integration config: `npx vitest run <file> --config vitest.integration.config.ts`. The default vitest config excludes `src/server/**/test/integration/**`, so without the flag vitest reports "No test files found" and exits 1 — an exclusion, not a failure.
- Before editing a file, view it with the Read tool, not `sed`/`cat` — the Edit tool refuses files that were only viewed via Bash, and the failed attempt plus forced re-read wastes two calls.
- There is no `timeout` (or `gtimeout`) binary on this macOS host. `timeout 240 npx vitest run …` fails with `command not found: timeout` and the wrapped command never runs — and when piped (`| tail`) the call still exits 0 with no output. Bound a command with the Bash tool's `timeout` parameter instead.

## Federation Stack

The federation Docker stack is a machine-wide singleton (fixed `pavillion-federation-*` container names, nginx on 80/443). A stack left running from one checkout blocks or silently contaminates a run from another. When running `npm run test:federation`:

1. **Check for another checkout's stack first.** From the checkout under test:

   ```bash
   docker ps -a --filter name=pavillion-federation --format '{{.Names}}	{{.Status}}	{{.Label "com.docker.compose.project.working_dir"}}'
   ```

   (`docker inspect pavillion-federation-nginx --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}'` reads one container's owner.) No output means no stack. If any row's directory is not your checkout's root (`pwd`), stop and report it. Never stop, remove or reset another checkout's stack without the maintainer's approval.
2. Start it from the checkout under test: `npm run federation:start`.
3. Run `npm run test:federation`.
4. Always run `npm run federation:stop` from that same checkout afterwards, including when tests fail.

Human procedure: `docs/federation-testing.md`.

## Path Aliases

`@/*` maps to `src/*` (configured in tsconfig.json and vite.config.ts)

## Architecture Overview

Backend uses domain-driven design with domains: Accounts, ActivityPub, Authentication, Calendar, Configuration, Email, Funding, Housekeeping, Media, Moderation, Notifications, Public, Setup. Each domain has: `api/v1/`, `entity/`, `model/` (server-only business models), `service/`, `interface/`, `events/`, `test/`. Cross-domain imports go through `interface/` (DEC-003); `npm run lint:deps` enforces that, and the allowlist in `.dependency-cruiser.cjs` only shrinks — a PR may remove an entry, never add one. Multilingual content uses a `TranslatedModel` base class. TypeScript experimental decorators are enabled for Sequelize entities.

Frontend has two apps: Client (authenticated) and Site (public views), using Vue 3 composition API, Pinia stores, and SCSS.

Testing uses Vitest for unit/integration, Playwright for e2e, and Playwright MCP for manual verification. Event instances auto-refresh after database seeding.

**For detailed patterns, use the appropriate skill** (e.g., `backend-domain-structure`, `backend-entity-model`, `frontend-i18n`).

## Product Decisions

Architectural and product decisions live in @docs/decisions.md — an index of individual decision files under `docs/decisions/`. Load a decision when its **Consult when** triggers match the work at hand; decision text overrides conflicting guidance elsewhere.

The product mission lives in `docs/mission.md` and the stakeholder personas in `.agents/reference/stakeholders.md`.
