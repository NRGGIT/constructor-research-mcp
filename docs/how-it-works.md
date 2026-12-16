# How the Constructor Research MCP works

This is the inside view: what the parts are, how a request travels through them, and why
they are built that way. The README describes behaviour from the outside (tools, inputs,
outputs); read it for what the agent sees. This file is for whoever changes the code.

## The idea in one paragraph

An agent describes the **whole application** once (`deploy_app` / `update_app`). The MCP
turns that intent into a **saved operation** on the user's machine and executes it **in the
background**, step by step, against Constructor's public API. Every step that changes
something in Constructor is written down before and after it runs, so the work survives a
crash, a restart, or a second MCP process. The agent never performs steps itself; it only
submits intent and observes the result (`get_deployment`, the wait command, `get_logs`).

## Processes and entry points

Three programs ship in the package (`package.json` → `bin`):

| Program                        | File             | What it is                                                                               |
| ------------------------------ | ---------------- | ---------------------------------------------------------------------------------------- |
| `constructor-research-mcp`     | `src/server.ts`  | The MCP server over stdio. Also `install` (setup wizard, `src/install.ts`).              |
| `constructor-research-wait`    | `src/wait.ts`    | Blocks until deployments finish; also the Stop hook for Claude Code, Codex and opencode. |
| `constructor-research-set-key` | `src/set-key.ts` | Reads the access key hidden from the terminal, checks it, saves it.                      |

Several of these can run at once on one machine (one MCP per agent window, plus wait
commands). They share nothing in memory. They share **the state directory** on disk, with
one lock file per deployment and one short global lock. That is the whole coordination model.

## Module map

| Module                    | Responsibility                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config.ts`               | Settings from environment variables (`configFromEnv`), the package version, the wait command line.                                                                                                     |
| `desk.ts`                 | Detects that the MCP runs inside a Constructor desk (`ROLOS_*` / `RESEARCH_*` variables) and maps local paths to the desk's disk.                                                                      |
| `key.ts`                  | The key file (`~/.config/constructor-research/access-key.json`, mode 600), checking a key, and choosing where requests go (`routeKey`).                                                                |
| `api.ts`                  | `PlatformApi`: every HTTP request to Constructor. Adds the key header, picks the origin, enforces time budgets, turns HTTP failures into `ToolError`s.                                                 |
| `schemas.ts`              | Zod input schemas of all tools, with short field descriptions that point to a guide topic.                                                                                                             |
| `guide.ts`                | Every rule the agent is told, in one place: the core instructions, the `guide` topics, `nextAction`, and their length budgets.                                                                         |
| `location.ts`             | `desk_url` → project and desk IDs; which Constructor a link may come from.                                                                                                                             |
| `server.ts`               | Registers the sixteen tools (with the core instructions from `guide.ts`), desk defaults, external-image registration and uploads before a deployment or job.                                           |
| `runtime.ts`              | `DeploymentRuntime`: runs operations in the background and answers "wait up to N seconds".                                                                                                             |
| `deployment.ts`           | `DeploymentEngine`: the deployment logic itself — one `advance` step at a time.                                                                                                                        |
| `store.ts`                | `StateStore`: saved operations (one JSON file each), heartbeats, the per-deployment and global locks.                                                                                                  |
| `files.ts`                | `FileManager`: the desk disk over WebDAV — list, upload (sync), move, delete — and Dockerfile checks (lint, preflight).                                                                                |
| `archive.ts`              | `build.archive`: packs a build folder into a deterministic `context.tar` and rewrites the Dockerfile to read from it (`packBuild`, `writeTar`, `rewriteDockerfile`).                                   |
| `logs.ts`                 | `LogFollower`: follows live build and service logs and keeps the last lines on disk, masked (`redact`).                                                                                                |
| `diagnose.ts`             | Reads kept log lines: error excerpts (`diagnostics`), failure cause (`classify`: compile, transient, memory, image_name, unknown), build steps with durations, a job's result (`jobResult`), `redact`. |
| `text.ts`                 | `render`: the text of every tool result and of the wait command; the only thing the agent reads (no `structuredContent` by default).                                                                   |
| `wait.ts`                 | The wait CLI and the client hooks that wake an agent when a deployment ends.                                                                                                                           |
| `agents.ts`, `install.ts` | Finds coding agents on the machine and writes the MCP entry into each one's settings.                                                                                                                  |

## Talking to Constructor (`api.ts`, `key.ts`)

- **Only the personal access key.** Every request carries `X-Research-AccessKey: Bearer rk-…`.
  There is no browser sign-in, no cookies, and redirects are never followed.
- **Where the key comes from:** `CONSTRUCTOR_ACCESS_KEY`, else (inside a desk) the desk's
  `RESEARCH_ACCESS_KEY`, else the key file. The key file is
  re-read before every tool call, so a key saved meanwhile works without a restart.
- **The desk's key** (`PlatformApi.deskKey`): inside a desk, `RESEARCH_ACCESS_KEY` is the key
  Constructor Research provides there. It is used first. When the key file also holds a different
  key for this Constructor, or the desk's key should be saved, the desk's key is checked once
  (`routeKey` with `checkHome`; cached, an unclear answer is asked again after a minute).
  Rejected → the user's saved key, if any, else `needs_key`. Accepted → saved to the key file
  with `"source": "desk"` when the file has no key, or only an older desk key; a key the user
  saved is never replaced. The copy is for the wait command and hooks, whose shell may lack the
  variable. A 401 clears the cached answers, so the next call chooses again.
- **Which Constructor:** `config.baseUrl` is the user's Constructor — `CONSTRUCTOR_BASE_URL`,
  else the key file's `url`, else the desk's server, else `https://constructor.app`. Links
  shown to the user and key help always use it.
- **Where requests go** (`PlatformApi.origin`): normally `baseUrl`. Inside a desk whose
  server (`ROLOS_API_SERVER`) differs from it, the MCP asks that server once whether it
  accepts the key; if yes, requests go there. The answer is cached per key and address pair.
  Setup (`install`, `set-key`) checks the key with both addresses.
- **Three API roots:** the account API (`/api/platform-account/v1`, JSON), desk storage
  (`/api/platform-storage/desks/{desk}/dav/project/`, WebDAV) and build/service logs
  (`/api/platform-keeper/...`, a live text stream).
- **Errors:** 401 → `needs_key` with instructions for the user (the key never goes through
  the chat). A failed GET → `connection_error` (safe to repeat). A failed or 5xx mutation →
  `uncertain_outcome` (it may have been applied; see reconciliation below). Constructor's
  own refusal reason (`detail.info.details`) is kept in `ToolError.reason` and shown only
  where it is known to be safe; error bodies are never echoed otherwise.
- **Time budgets:** each tool call runs inside `withBudget(ms)`. Requests shrink their
  timeout to what is left, so a slow API cannot make a call outlive the client's tool timeout.

## A deployment from start to finish

### 1. The tool call (`server.ts`)

1. `api.refresh()` re-reads the key file.
2. `desk_url` (or, inside a desk, the desk itself) becomes `project_id` / `desk_id`.
   With no target at all, `deploy_app` returns `no_target` unless the agent passes
   `project_name`; then `engine.createProject` creates the project (idempotent through
   `created-projects.json`, which records each creation before and after the request),
   waits until it is active and switches deployment on.
3. For `deploy_app` / `update_app`, services given as `image` (a registry reference) are
   resolved: an image the project already has (same reference, short form, name or ID) is
   reused; any other is added to the project as an **external image**
   (`POST /projects/{p}/images/external`). Deployment is switched on first, because
   Constructor adds external images only to a project with deployment on. A refusal comes
   back as `image_refused` with Constructor's reason, before anything else is created.
4. The call goes to `DeploymentRuntime`.

### 2. Submit (`runtime.ts` → `deployment.ts: submit`)

Under the global lock, held only for this, the engine creates an **operation**: a JSON file
`<state dir>/<uuid>.json` holding the input, the status, and the IDs of everything it
creates (`desks`, `images`, `services`, `application_id`). The ID comes from `request_id`
when the agent gives one, so the same request twice is the same operation; reusing a
`request_id` with different arguments is refused.

An `update`, `start` or `stop` of an application first **supersedes** unfinished operations
of the same application, so an older one cannot apply its images after the newer one. Each
is ended under its own lock (`engine.end`), after any step of it in progress. The first step
of the new operation runs after the global lock is released, under the operation's lock.

A `stop_app` with `deployment_id` of an unfinished operation **cancels** it the same way
(status `cancelled`, final; a resume with `deployment_id` is refused) and then stops the
services it started, if any. Nothing is deleted.

### 3. Execute in the background (`runtime.ts: run`)

The runtime calls `engine.get(resume)` in a loop. Each call takes **that operation's** lock
(`<uuid>.lock`), loads the operation, performs **one step** (`advance`), saves, and releases
the lock. If another process holds it mid-step, the call returns the operation's view instead
of `busy` (`engine.drive`): that process carries it on. Reads (`resume=false`) take no lock;
every save is one rename. Between steps
that only wait (a build running), it sleeps 5 s. It writes a heartbeat file
(`<uuid>.alive`) so other processes can tell the operation is being worked on. One hour is
the limit.

The tool call itself only waits up to `wait_seconds` and returns a snapshot. If the
operation is not finished, the snapshot's `next_action` tells the agent to run the wait
command (or poll `get_deployment`).

### 4. The steps (`deployment.ts: advanceApp`)

Roughly in this order; each step is idempotent and skipped when already done:

1. **Prepare** — the project must exist and not be archived; deployment is switched on if
   off (only the owner may: `deployment_disabled` otherwise); the application is created.
2. **Confirm volumes** — removing or changing a volume wipes its data, so the operation stops
   as `confirm_required` until the agent repeats the call with `confirm_volume_wipe=true`.
   Run times are checked against the owner's plan here too (`checkDurations`: a trial owner,
   `owner.status: trial` on the project, may choose only 2h, 6h or 12h).
   **Running limit** — until the operation first changes a service, the services it has to
   start (new or stopped; not run-time-only ones, not running ones it restarts) are counted
   against `running_services` from the application list (`appList`). If they do not fit,
   `holdForLimit` lists the owner's running services the key can see (`ownerRunning`: every
   deployment-enabled project with the same owner) and pauses as `running_limit`.
3. **Sources** — services with `build` need a desk (the given one, the project's only one, or
   a new `<app>-source` desk). Local folders are uploaded (`sync`), or the operation pauses as
   `needs_upload` until the agent syncs and sets `files_uploaded=true`. Each Dockerfile is
   checked first (`preflight` / `lintDockerfile`): missing FROM/EXPOSE, port mismatch,
   listening on localhost, a localhost URL in ENV, a short base image name, scripts
   without chmod, nginx `listen [::]`.
4. **Build** — `POST /desks/{d}/images` per service with `build` (services with `image` or
   `image_id` skip this; a resumed operation keeps the builds it already finished). The
   MCP polls `build_status`, follows the build log, and retries a failed build once (the
   platform briefly reports `error` while it retries, so an error counts on the second
   sighting).
5. **Configure** — services are created or patched in dependency order. A service given with
   only `name` and `run_duration` gets a PATCH with just that and is neither stopped nor
   started (`runTimeOnly`); when nothing was started the status is `updated`. A running
   service is stopped before its PATCH; a `starting` one is waited for (Constructor refuses
   to stop it, error 230002). `run_duration` goes into the body only when given, so an
   existing service keeps its own. References between
   services (`{"service": "api", "port": 3000}`) are resolved to internal addresses
   (`svc-<name>.app-<id>.svc.cluster.local:<port>`) or public URLs.
6. **Start** — services are started; their logs are followed from the start.
7. **Verify** — public URLs are probed for up to `CONSTRUCTOR_READINESS_SECONDS` (120 s).
   A URL that does not answer is reported as "not answering yet" with the likely cause,
   using what the logs showed (a service that printed nothing usually crashes before its
   first line; one whose log shows `Killed` or exit 137 ran out of memory).
8. **Started** — the final status, with public URLs.

Builds (`build_image`) and `start_app` / `stop_app` have their own shorter sequences
(`advanceBuild`, `advanceLifecycle`). `advanceLifecycle` for a start checks the running limit
before its first start and, with `run_duration`, PATCHes each service before starting it; a
stop waits for a `starting` service, and after its stop requests stays `stopping` until
Constructor reports every service `stopped` (at most `STOP_WAIT_MS`, 3 minutes). `stop_app`
and `start_app` with `deployment_id` act on that deployment's project, application and the
services it started (`engine.lifecycle`). `update_app` with `run_duration` and no services is
`advanceRunTime`: one `PATCH /applications/{id}/services`, then `updated`; it supersedes
nothing.

A start refused with error 230006 (the limit, reached meanwhile) is turned into the same
`running_limit` pause in `advance`; 230002 on a start or stop becomes `waiting` and is tried
again. A `stop_app` does not supersede a deployment paused as `running_limit`, because
stopping a service is one of the options that pause offers.

### 5. Statuses

| Kind                                  | Statuses                                                                                                                                       |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| In progress                           | `preparing`, `building`, `configuring`, `starting`, `waiting`, `verifying`, `stopping`                                                         |
| Paused, waiting for the user or agent | `needs_key`, `needs_upload`, `running_limit`                                                                                                   |
| Final                                 | `started`, `stopped`, `built`, `updated`, `succeeded` (a job), `failed`, `cancelled`, `confirm_required`, `needs_reconciliation`, `superseded` |

A failed operation carries `failure`: the `stage` and `service` that failed, the Dockerfile,
`log_tail` (the last log lines) and `diagnostics` (error blocks from the whole kept log) when
the MCP captured them, `log_coverage`, and for builds `cause` and `cause_reason`.

A confirmed build error (`buildError`, seen twice for the same image) first waits up to
`LogFollower.settleMs` for the build log to end (`settle`), then classifies it
(`diagnose.classify`). `compile`, `memory` (Killed, exit 137) and `image_name` (a short base
image name the builder cannot resolve) fail at once: an identical rebuild would fail the same way.
`transient` and `unknown` get the one rebuild under a new name, as before. Each attempt is
recorded in `op.attempts` (`build_attempts` in results) with its cause and what followed.

`view` adds `run_time` (owner plan, allowed values, what to tell the user) and, while paused,
`running_limit` with `options` (`limitOptions`). `text.ts: runTime` turns each service's
`run_duration` / `expires_at` into "stops by itself at …" or "its run time ended at …".
`get_deployment` on a paused `running_limit` deployment checks again at once, like
`needs_key`, and keeps checking every two polls until `wait_seconds` are up. With
`resume=false` it drives nothing and returns when another process changes the status.

`view` also adds what an agent needs to judge the outcome: `elapsed_seconds` from the operation's
`created_at`, per build the image name, log coverage and step durations (`buildViews`), and per
service `attempted_image_id` / `runs_attempted_image`, because a running service after a failed
build still runs the old image.

Every result is rendered to text by `text.ts` (`render`); the wait command prints the same
`deployment()` text, so the waiter and `get_deployment` say the same thing. The text is bounded
(`MAX_TEXT`) and never contains environment-variable values.

`update_app` without `project_id` or `desk_url` asks `engine.locateApplication`: earlier
operations on this machine first, then every project with deployment on; the project is used
only when exactly one has the application, never by name.

### Jobs (`run_job`)

A job is an operation of kind `job`: a `build_image` whose image is named `job-<name>`. Its
log is the result. `server.ts` treats it as one service of `deploy_app` (desk, upload,
archive, Dockerfile checks; `ports: null` skips the checks for serving), then
`runtime.job` → `engine.runJob` submits it. It runs through `advanceBuild` like a build.
When the image is `done`, or its build fails for good, `finishJob`:

1. settles the build log and reads it with `diagnose.jobResult`: the `JOB-RESULT` lines and
   blocks (last 200, 8,000 characters), the exit code from `JOB-EXIT: N` (the job's own), or
   else from the builder's `exit status N` (a failed step), or 0 for a green build;
2. saves that result (`op.job`), then deletes the image through `mutate`
   (`DELETE /images/{id}`; best effort, "not found" counts as deleted) unless `keep_image`.
   A run that crashed in between finishes from the saved result, even with the image gone;
3. ends the operation `succeeded` (exit code 0) or `failed`. A failed build also gets
   `buildFailed`'s `failure` (diagnostics, cause, coverage) with `stage: job`. Its message
   is the job's own, not the advice to resume with `deployment_id`.

`buildError` retries a failed job only when its log is empty or shows a transient cause: a
failing test would fail the same way. A job creates no application, so it needs no running-service place. `next_action` for
a failed job says that a failing test is a result.

## Deleting (`deployment.ts: deleteResources`)

One tool, `delete_resources`, covers applications, services and images, so the agent's tool
list stays short. It reads the project's applications and images, builds the list of what
would go (with public URLs and volumes), and returns it unless `confirm` is true. On
confirm it first marks unfinished operations of the affected applications `superseded`
(under the global lock, each under its own lock as well), then deletes
services, applications and images in that order through `DELETE /services/{id}`,
`/applications/{id}` and `/images/{id}`. An image used by a service that stays is never
deleted. Deletes are not recorded as operations: each one is a single request, and an item
already gone (404, or 421 "not found") counts as done.

## Why it survives crashes (`store.ts`)

- **Write-ahead for every change.** `mutate()` saves `pending: {method, path}` before a
  request that changes Constructor, and clears it after the response. If the process dies
  in between, the next step finds `pending` and stops as `needs_reconciliation` instead of
  creating a second copy. The agent then inspects Constructor and starts a new request
  using the existing IDs.
- **Atomic saves.** Each save writes a temp file and renames it over the old one.
- **A lock per deployment, and a short global one.** `<state dir>/<uuid>.lock` guards one
  operation's steps (a step holds it for up to 20 s; a call that changes the operation waits
  up to 25 s, a read only 250 ms and then shows the view). `<state dir>/.lock` guards only
  what looks at several operations: submitting one and superseding others, deletes, the
  project ledger; a call waits up to 15 s, then answers `busy`. The order is always global,
  then per deployment, never the reverse. A lock left by a process that no longer exists is
  broken safely. Before 0.8 one lock covered every step of every deployment, and parallel
  agents got 91 `busy` refusals in a day (15–16 Dec 2026).
- **Recovery on start.** A starting MCP resumes the unfinished operations of the last two
  hours that are not paused (`runtime.recover`). Paused ones (`needs_key`, `needs_upload`,
  `running_limit`) may belong to another session; they continue only when someone checks
  them by ID. The wait command continues an operation named by ID that nobody has advanced
  for a minute — so a deployment continues even if the agent window that started it closed.
- **Operations are bound to a Constructor.** Each saved operation records its endpoint;
  another Constructor's operation is refused (`endpoint_mismatch`).

## Logs (`logs.ts`)

Constructor serves logs **only live**: a build log while the build runs, a service log for its
current container. Each connection replays the log from the start, then streams. Nothing is
kept after the build ends or the container restarts.

So the MCP keeps them:

- It follows every build it starts until the build ends, and every service it starts or
  shows for two hours after that (or after the last `get_logs`).
- A stream that sends nothing for `idleMs` (builds 90 s, services 5 min) is reopened; the
  replay is de-duplicated by timestamp. A live build log quiet for `quietMs` (2 min) is
  reported as quiet or stalled in `get_logs` and in the deployment text.
- It keeps the last **2000 lines** of each in `<state dir>/logs/<build|service>-<id>.json`,
  saved every few seconds. Other MCP processes, the wait command and a restarted agent read
  the same files.
- Reconnects skip lines already kept (by timestamp, counting lines that share the last
  stamp); on a live stream lines with equal stamps are all new. A new container is detected in the
  stream and marked `--- new container (restart N) ---`, with the old container's last lines
  above it.
- `watched` records when the MCP followed each log. A container that started and stopped
  while nobody followed left no lines — Constructor has none either.
- Rotation: files untouched for 14 days are deleted, and the oldest go first when all of
  them pass 100 MB. Logs being followed are never deleted.
- `get_logs` returns the last 10–500 lines (default 20); a failure puts the last 20 into
  `failure.log_tail`.

## Waiting and waking the agent (`wait.ts`)

An agent that ends its turn is not told when a build finishes. Two mechanisms cover it:

- **The wait command** blocks until the given (or all recent) deployments end and prints
  the same text `get_deployment` gives for each (`text.ts`), or JSON with `--json`. It returns
  within 9 minutes by default (a foreground shell command and a Codex hook stop at 10;
  the Claude Code hook runs in the background and waits up to 60). Exit codes: `0` done,
  `2` failed or needs the user, `3` still running at the time limit (run it again), `5`
  waiting for a free place under the running limit, `4` nothing in progress. Progress goes
  to stderr once a minute; a `busy` lock is retried. The tool results name this command in
  `next_action`.
- **Hooks** (added by `install`, or `constructor-research-wait --install codex|claude-code`):
  - Claude Code: a `PostToolUse` hook with `asyncRewake` waits for the deployment named in
    the tool result and wakes Claude with the outcome (exit 2).
  - Codex: a `Stop` hook waits for in-progress deployments, then continues the turn with the
    outcome.
  - opencode: the same through a plugin (`examples/opencode-plugin.js`).

  Either way the agent reports the result instead of ending its turn while a build runs.

## Inside a Constructor desk (`desk.ts`)

When `ROLOS_PROJECT_ID` and `ROLOS_DESK_ID` (or the `RESEARCH_*` names) are set, the MCP
runs inside that desk:

- `~/project` (or `CONSTRUCTOR_DESK_ROOT`) **is** the desk's disk. Files are edited in place;
  nothing is uploaded, and the file tools answer `local_desk` for this desk.
- Build, deploy, start, stop and image tools default to this desk and project.
- Requests may go to the desk's server rather than the user's address (see "Talking to
  Constructor").

`CONSTRUCTOR_LOCAL_DESK=0` turns this off.

## Desk files (`files.ts`)

The desk disk is reached over WebDAV. `sync_files` compares local files with the disk
(size, then checksum), uploads new and changed ones in parallel (4 at a time; each file goes to a temp name in
`.rolos-temp/` and is then moved into place; files over ~9 MB go in 4 MB ranged chunks),
and **asks once** before
replacing existing files (`confirm_required`). It honours `.dockerignore` and skips `.git`,
`node_modules`, `.env` and similar. Each call stops starting new uploads after 45 s so it
returns before the client's tool timeout; the agent repeats the call to continue. Moves and
deletes are batched and approved once; nothing is overwritten silently.

With `build.archive`, `server.ts` first calls `archive.ts: packBuild`. It writes `context.tar`
(the folder that holds the Dockerfile, sorted, mtime 0, modes kept, same skips and
`.dockerignore`, at most 100 MB) and the rewritten Dockerfile into
`<tmp>/constructor-research-archives/<hash of folder and Dockerfile>/`. It then syncs that
folder instead of the sources. `sync(…, {owner})` marks the disk folder with the original
local folder, so switching to or from `archive` does not ask again. The packed folder becomes
the service's `local_path`, so a retry after builder trouble uploads the same tar.
`rewriteDockerfile` puts `FROM scratch AS mcp-context` + `ADD context.tar /` before the first
`FROM` (after parser directives and global `ARG`s), turns `COPY`/`ADD` without `--from` into
`COPY --from=mcp-context` with `/`-rooted sources, shifts numbered `--from=N`, adds
`from=mcp-context` to bind mounts, and keeps `ADD` of URLs and heredoc bodies. `ADD` of a
local archive now copies it unpacked; the result notes that.

## Setup (`install.ts`, `agents.ts`)

`npx -y constructor-research-mcp@latest install` finds the coding agents on the machine
(Claude Code, Codex, OpenCode, Cursor, Cline, jcode, Gemini CLI), asks project or global, asks which
Constructor, checks and saves the key, and adds the MCP entry to each agent's settings. The
key is never written into an agent's settings or a command line. Inside a desk that provides a
key (`RESEARCH_ACCESS_KEY`), it asks neither the Constructor nor the key: it checks the desk's
key and saves it as the desk's, unless the user saved one of their own. The Codex entry carries
`env_vars` (`DESK_ENV` in `desk.ts`), because Codex passes MCP servers only a few variables.
Changed settings files are
backed up first (with any key in them removed), and an entry is only written when the
parsed result shows nothing else changed.

## Security rules the code keeps

- The key never appears in tool output, logs, error messages, command lines or agent
  settings. Error bodies from Constructor are not echoed.
- One Constructor's saved key is never sent to an unrelated host. The only other address it
  goes to is the server named by the desk the MCP runs in.
- HTTPS everywhere except localhost (tests).
- State files and the key file are readable only by the user (mode 600, folders 700).
- Environment variable **values** of services are never returned, only their names.

## Tests

`npm test` runs everything against `test/platform.ts`, an in-process fake Constructor that
mimics the account API, WebDAV and the log streams, including their failure modes (401,
421 refusals, 502 bursts, dropped streams, restarted containers). Some tests start the real
server over stdio (`dist/server.js`), so `npm test` builds first. No test touches a real
Constructor.

## What the agent is told, and client limits

Everything an agent reads about how to work with the MCP comes from `guide.ts`, and each
rule is written there once:

- **Core instructions** (`core`, at most `CORE_BUDGET` = 2,000 characters), sent at
  `initialize`: key safety, where to act, asking before replacing or deleting, how to deploy
  and wait, the running limit, run time, readiness, `run_job` for tests. Inside a desk the "where" rule names the
  desk instead.
- **Tool descriptions** (at most `DESCRIPTION_BUDGET` = 400 characters each, checked when a
  tool is registered) and short field descriptions in `schemas.ts`. They point to a topic
  ("See guide volumes") instead of repeating a rule.
- **The `guide` tool**: one topic per call (`dockerfile`, `images`, `volumes`, `files`,
  `hardware`, `run_time`, `running_limit`, `waiting`, `logs`, `failures`, `test_jobs`,
  `where_to_act`), read when a task or a result needs it.
- **`next_action`** (`nextAction`, at most `NEXT_BUDGET` = 300 characters besides the wait
  command it names), the same in the engine's views, `get_deployment` and the wait command.

`test/agent-text.test.ts` enforces the budgets, the size of `tools/list`, that every topic a
text names exists, and that no sentence repeats across instructions, descriptions and topics.

Client limits seen in December 2026 (verify again when a client changes):

- **Claude Code** cuts server instructions at about 4,100 characters (the rest is lost,
  silently), loads tool schemas on demand (deferred tools), and shows the agent a result's
  `structuredContent` as JSON instead of its text when both are present. Hence text-only
  results by default (`CONSTRUCTOR_STRUCTURED_CONTENT=1` turns `structuredContent` back on)
  and core instructions under 2,000 characters.
- **Claude Code and Codex** stop a foreground shell command after 10 minutes, hence the wait
  command's 9-minute default.
- **Codex** stops a tool call after 60 s, hence `wait_seconds` at most 50 on `get_deployment`.
  How much of the instructions Codex keeps was not measured.
- **OpenCode** shows only the text of a result.
