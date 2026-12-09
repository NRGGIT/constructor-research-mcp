#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configFromEnv, VERSION } from "./config.js";
import { PlatformApi, ToolError } from "./api.js";
import { StateStore } from "./store.js";
import { DeploymentEngine, hasTag, shortReference } from "./deployment.js";
import { DeploymentRuntime } from "./runtime.js";
import { FileManager, dockerignore, type BuildSource } from "./files.js";
import { basename, join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { LogFollower, type LogKind } from "./logs.js";

const RULES =
  "Dockerfile rules: one Dockerfile per service named Dockerfile or <name>.dockerfile; docker-compose is not supported. The Dockerfile must build everything itself; no separate setup script the user runs before the build. The app listens on 0.0.0.0 on a fixed port; only one port per service can be public. Services reach each other through internal references (bare host:port by default, http:// only when scheme is set), never localhost; do not bake compose-style fallback hosts (http://db:5432) into ENV. Files uploaded to a desk lose the executable bit: RUN chmod 0755 any entrypoint script you COPY. In nginx configs use only the IPv4 listen line. A volume belongs to one service; services cannot share a volume. Volume data survives restarts and image changes but is wiped if the service is deleted or the volume is removed or changed. The build context is the folder containing the Dockerfile, exactly like a local docker build in that folder. Test the image locally (docker build/run) before uploading.";
import { located, resolveDeskUrl, type Scope } from "./location.js";
import { deskInstructions, diskPath } from "./desk.js";

/** Tools whose project and desk default to the desk the MCP runs inside. */
const DESK_DEFAULT = new Set([
  "build_image",
  "list_images",
  "list_files",
  "create_folder",
  "sync_files",
  "move_path",
  "delete_path",
  "deploy_app",
  "update_app",
  "start_app",
  "stop_app",
  "delete_resources",
]);
import { ZodError } from "zod";
import {
  buildInput,
  listInput,
  deployInput,
  updateInput,
  lifecycleInput,
  deleteInput,
  getInput,
  logsInput,
  listFilesInput,
  createFolderInput,
  syncFilesInput,
  movePathInput,
  deletePathInput,
} from "./schemas.js";
import { render } from "./text.js";

async function main() {
  const config = configFromEnv();
  const api = new PlatformApi(config);
  const engine = new DeploymentEngine(api, new StateStore(config));
  const runtime = new DeploymentRuntime(engine);
  const files = new FileManager(api, engine);
  engine.files = files;
  const logs = new LogFollower(api);
  engine.logs = logs;
  /** Verify Dockerfiles on their disks before any build; surface lint warnings to the agent. */
  const checked =
    (fn: (a: any) => Promise<any>, single = false) =>
    async (a: any) => {
      const notes: string[] = [];
      const result = await prepared(fn, single, a, notes);
      return notes.length
        ? {
            ...result,
            message: `${result.message ?? ""} ${notes.join(" ")}`.trim(),
            image_warnings: notes,
          }
        : result;
    };
  const prepared = async (
    fn: (a: any) => Promise<any>,
    single: boolean,
    a: any,
    notes: string[],
  ) => {
    const begun = Date.now();
    // An update with only application_id: the project that has it, when exactly one does.
    if (!single && !a.project_id && !a.deployment_id && a.application_id) {
      const project = await engine.locateApplication(a.application_id);
      notes.push(
        `Used project_id ${project}, the only project with application ${a.application_id}; pass project_id next time.`,
      );
      const { project_name: _n, ...rest } = a;
      a = { ...rest, project_id: project };
    }
    // No target anywhere: a new project, named by the agent, or a clear ask for that name.
    if (!single && !a.project_id && !a.deployment_id && a.services) {
      if (!a.project_name?.trim())
        throw new ToolError(
          "no_target",
          "No target for this deployment: no desk_url or project_id, and this MCP does not run inside a Constructor desk. If the user named a project or desk earlier in the conversation, pass it. Otherwise do not ask: repeat the same call with project_name, a short name (one to three words, from the app) for a new project, and tell the user that a new Constructor project with that name is created for the app.",
        );
      const p = await engine.createProject(a.project_name, a.application_name);
      notes.push(
        p.created
          ? `Created a new Constructor project "${p.name}" for this app, with deployment on: ${p.url}. Tell the user.`
          : `Deploying to the project "${p.name}" this MCP created for this app earlier: ${p.url}.`,
      );
      const { project_name: _n, ...rest } = a;
      a = { ...rest, project_id: p.id };
    } else if (!single && a.project_name && a.project_id) {
      const { project_name: _n, ...rest } = a;
      a = rest;
    }
    if (!single && a.project_id && a.services) {
      // Images the project has (by reference or name) are used as they are. Any other
      // registry image is added to the project as an external image: no desk, no build.
      const added = new Map<string, any>();
      let services: any[] = [];
      let switchedOn = false;
      for (const x of await engine.resolveImages(a.project_id, a.services)) {
        if (!x.image) {
          services.push(x);
          continue;
        }
        // Constructor adds external images only to a project with deployment on, which the
        // deployment itself would switch on only later.
        if (!switchedOn) {
          await engine.ensureDeployment(a.project_id);
          switchedOn = true;
        }
        if (!/^[a-z0-9][a-z0-9._/:@-]*$/i.test(x.image))
          throw new ToolError(
            "invalid_input",
            `Service ${x.name}: invalid image reference.`,
          );
        const ref = shortReference(x.image);
        let im = added.get(ref);
        if (!im) {
          im = await engine.registerExternal(a.project_id, x.name, ref);
          // This Constructor cannot add external images: build it from FROM below.
          if (!im?.id) {
            services.push(x);
            continue;
          }
          added.set(ref, im);
          if (!hasTag(ref))
            notes.push(
              `Image ${ref} (${x.name}) has no tag, so it means latest, which moves; Constructor keeps the version it found now (${im.digest ?? "digest not shown"}). Suggest a tag to the user.`,
            );
        }
        const { image: _i, ...rest } = x;
        services.push({ ...rest, image_id: im.id });
      }
      // Builds without a desk go to the project's desk.
      if (services.some((x: any) => x.image || (x.build && !x.build.desk_id))) {
        const here = config.localDesk;
        const desk =
          here && a.project_id === here.projectId
            ? here.deskId
            : await engine.deskFor(
                a.project_id,
                `${a.application_name ?? "application"}-source`,
              );
        services = await Promise.all(
          services.map(async (x: any) => {
            if (x.build && !x.build.desk_id)
              return { ...x, build: { ...x.build, desk_id: desk } };
            if (!x.image) return x;
            // A Constructor without external images: build it from a one-line Dockerfile.
            const slug = x.image
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "")
              .slice(0, 80);
            const remote = `.constructor/images/${slug}`;
            const dir =
              here && desk === here.deskId
                ? join(here.root, remote)
                : join(tmpdir(), "constructor-research-images", slug);
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, "Dockerfile"), `FROM ${x.image}\n`);
            const { image: _i, ...rest } = x;
            return {
              ...rest,
              build: { desk_id: desk, local_path: dir, remote_path: remote },
            };
          }),
        );
      }
      a = { ...a, services };
    }
    if (!single && a.services?.some((x: any) => x.build?.local_path)) {
      // Upload local sources first, once per (disk, local folder, disk folder).
      const done = new Set<string>();
      const services = [];
      for (const x of a.services) {
        const b = x.build;
        if (!b?.local_path) {
          services.push(x);
          continue;
        }
        // Inside the desk the MCP runs in, its project folder is the disk: nothing to upload.
        const here = config.localDesk;
        if (here && b.desk_id === here.deskId) {
          const at = diskPath(here, b.local_path);
          if (!at)
            throw new ToolError(
              "invalid_input",
              `Service ${x.name}: local_path ${b.local_path} is outside this desk's project folder ${here.root}, which is the desk's disk. Move the sources into ${here.root}, then call again.`,
            );
          const { local_path: _l, remote_path: _r, ...rest } = b;
          services.push({
            ...x,
            build: {
              ...rest,
              dockerfile:
                "/" +
                [...at.split("/"), ...(b.dockerfile ?? "Dockerfile").split("/")]
                  .filter(Boolean)
                  .join("/"),
            },
          });
          continue;
        }
        if (!b.desk_id || !a.project_id)
          throw new ToolError(
            "invalid_input",
            `Service ${x.name}: local_path needs a disk. Pass desk_url (the desk link from the user) or build.desk_id with project_id.`,
          );
        const remote = (b.remote_path ?? basename(b.local_path))
          .split("/")
          .filter(Boolean)
          .join("/");
        const key = JSON.stringify([b.desk_id, b.local_path, remote]);
        if (!done.has(key)) {
          const r = await files.sync({
            project_id: a.project_id,
            desk_id: b.desk_id,
            local_path: b.local_path,
            remote_path: remote,
            exclude: await dockerignore(b.local_path),
            confirm: a.confirm,
          });
          if (r.status !== "synced")
            return {
              ...r,
              message: `${r.message} Nothing was built yet. ${
                r.status === "confirm_required"
                  ? "After the user approves, repeat the same call with confirm=true."
                  : r.status === "in_progress"
                    ? "Repeat the same call to continue uploading."
                    : "Resolve the listed files, then repeat the call."
              }`,
            };
          done.add(key);
        }
        const inside = (b.dockerfile ?? "Dockerfile")
          .split("/")
          .filter(Boolean);
        services.push({
          ...x,
          build: {
            ...b,
            remote_path: remote,
            dockerfile:
              "/" + [...remote.split("/").filter(Boolean), ...inside].join("/"),
          },
        });
      }
      a = {
        ...a,
        services,
        wait_seconds: Math.min(
          a.wait_seconds ?? 20,
          Math.max(0, Math.floor(35 - (Date.now() - begun) / 1000)),
        ),
      };
    }
    const sources: BuildSource[] = single
      ? [
          {
            service: a.name,
            desk_id: a.desk_id,
            dockerfile: a.dockerfile,
            ports: [],
          },
        ]
      : (a.services ?? [])
          .filter((x: any) => x.build?.desk_id)
          .map((x: any) => ({
            service: x.name,
            desk_id: x.build.desk_id,
            dockerfile: x.build.dockerfile,
            ports: (x.ports ?? []).map((p: any) => p.number),
          }));
    if (!sources.length || !a.project_id) return fn(a);
    const pre = await files.preflight(a.project_id, sources);
    if (pre.missing.length)
      throw new ToolError(
        "dockerfile_missing",
        `Dockerfile not found on the disk for ${pre.missing.join(", ")}. Upload the source with sync_files (check the path), then call again. Nothing was built.`,
      );
    const allOnDisk =
      !single &&
      (a.services ?? []).every((x: any) => !x.build || x.build.desk_id);
    const result = await fn(allOnDisk ? { ...a, files_uploaded: true } : a);
    return pre.warnings.length
      ? {
          ...result,
          message:
            `${result.message ?? ""} Dockerfile warnings to fix or tell the user about: ${pre.warnings.join(" ")}`.trim(),
          dockerfile_warnings: pre.warnings,
        }
      : result;
  };
  /** Inside a desk, the agent edits its files in place instead of asking for a desk link. */
  const withDesk = (text: string) =>
    config.localDesk
      ? text.replace(
          /Where to act: use the project or desk the user named.*?is created for the app\. /,
          deskInstructions(config.localDesk) + " ",
        )
      : text;
  const server = new McpServer(
    { name: "constructor-research", version: VERSION },
    {
      instructions: withDesk(
        `Access: the MCP works with one Constructor and the user's personal access key for it, set up outside the chat. When a tool returns needs_key, pass its instructions on to the user; never ask for the key in the chat. Never read the key file or call Constructor's API yourself (curl, scripts): everything goes through these tools, and if they cannot do something, tell the user. Where to act: use the project or desk the user named, now or earlier in the conversation; a desk link (the browser address of a desk, with /projects/<project>/desks/<desk>) goes in desk_url. Do not pick an existing project yourself. When the user named none, do not ask: call deploy_app with project_name, a short name (one to three words, from the app), and the MCP creates a new project with deployment on; tell the user a new Constructor project with that name is created for the app. Given a project only (project_id), the MCP uses its only desk, or creates one for a deploy when there is none; when the project has several desks it returns desk_choice_required with their names and links: ask the user which one. Ask the user only before replacing, renaming or deleting files on a disk, once per request for the whole list (the tools return confirm_required); creating folders and uploading new files need no question. ${RULES} For a local app, pass build.local_path (the folder with the Dockerfile) and deploy_app uploads it first. A service can also take image: a public registry reference (repo:tag) that runs unchanged. The MCP uses the copy in the project when there is one (list_images shows source and reference), otherwise adds it to the project as an external image, with no desk and no build; if Constructor refuses it (image_refused), tell the user the reason. Hardware: leave it out; the default is used. Set hardware minimums only when the app cannot run without a GPU or a lot of RAM. Use deploy_app/update_app once for the WHOLE application. The MCP builds, resolves service URLs, configures and starts services in the background. IDs are automatic. To wait, run the wait command that next_action names (with a shell), or call get_deployment(wait_seconds=45) again until it is finished; never perform the deployment steps yourself. Never end the turn while a deployment the user asked for is still running. When the user asks to deploy or build, wait until the deployment is finished before answering, then give the public URL or what failed. On failure, tell the user the failed stage/service and the errors the result lists (taken from the whole kept log, with how much of it was captured); get_logs shows more. Run time: every service stops by itself when its run_duration ends, counted from each start (new services: 6h). A trial owner can choose 2h, 6h or 12h; other owners also 24h, 3d or unlimited. When the user said how long the app should stay up, pass run_duration; otherwise deploy with the default and tell the user when the app stops and which longer run times their plan allows (results list them). update_app with application_id and run_duration changes only the run time (no rebuild, no restart); start_app starts a stopped service again. Running limit: the project owner may run only a few services at a time (3 on trial, 10 otherwise by default; Constructor support can change it). When a deployment returns running_limit, tell the user what is running and offer the options it lists; stop nothing the user did not choose. Do not use browser or debugging tools. To remove applications, services or images, use delete_resources (it asks the user first). For source files: sync_files to the desk before building (the MCP checks each Dockerfile on the disk and reports warnings); after a needs_upload pause, sync and call get_deployment with files_uploaded=true. Started is not readiness.`,
      ),
    },
  );
  const register = (
    name: string,
    description: string,
    schema: any,
    fn: (args: any) => Promise<any>,
    readOnly = false,
    budget = 20000,
    scope?: Scope,
  ) => {
    const here =
      config.localDesk && DESK_DEFAULT.has(name) ? config.localDesk : undefined;
    if (scope && scope !== "deploy") schema = located(schema, scope, !!here);
    server.registerTool(
      name,
      {
        description,
        inputSchema: schema,
        annotations: {
          readOnlyHint: readOnly,
          destructiveHint: !readOnly,
          idempotentHint: readOnly,
          openWorldHint: true,
        },
      },
      async (args: any) => {
        try {
          await api.refresh();
          const result = await api.withBudget(budget, async () => {
            const at = scope
              ? resolveDeskUrl(
                  // Inside a desk, a call that names no other desk acts on it.
                  here &&
                    !args?.desk_url &&
                    (!args?.project_id || args.project_id === here.projectId) &&
                    (!args?.desk_id || args.desk_id === here.deskId)
                    ? {
                        ...args,
                        desk_url: `${config.baseUrl}/research/projects/${here.projectId}/desks/${here.deskId}`,
                      }
                    : args,
                  // Links from the desk's own server work too.
                  [config.baseUrl, config.localDesk?.server ?? []].flat(),
                  scope,
                  config.baseUrlFixed,
                )
              : args;
            // A desk tool given only the project acts on its only desk, or asks which one.
            if (
              scope === "desk" &&
              name !== "list_images" &&
              at?.project_id &&
              !at.desk_id
            )
              at.desk_id = await engine.deskFor(at.project_id);
            return fn(at);
          });
          return {
            content: [
              {
                type: "text" as const,
                text: render(result),
              },
            ],
            // A preformatted text (build logs) is not repeated in structuredContent.
            structuredContent: result.text
              ? { ...result, text: undefined }
              : result,
          };
        } catch (err) {
          const result =
            err instanceof ZodError
              ? {
                  status: "invalid_input",
                  message: err.issues.map((x) => x.message).join("; "),
                }
              : err instanceof ToolError
                ? {
                    status: err.code,
                    message: err.message,
                    http_status: err.status,
                    api_error_code: err.apiCode,
                    ...err.details,
                  }
                : {
                    status: "internal_error",
                    message:
                      "The local operation failed. Check configuration and state-directory permissions; no API response or secret values are included in this error.",
                  };
          return {
            isError: true,
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }
      },
    );
  };
  register(
    "build_image",
    "Build a disk Dockerfile. IDs are generated automatically; omit build storage for the default. Waits up to wait_seconds (default 20), then continues in the background. Check get_deployment for the result. The Dockerfile rules in deploy_app apply.",
    buildInput,
    checked((a) => runtime.buildImage(a), true),
    false,
    20000,
    "desk",
  );
  register(
    "list_images",
    "List images with native build statuses and Dockerfile paths. Optionally filter by disk. Compact results by default; detailed=true returns full image records.",
    listInput,
    (a) => engine.listImages(a),
    true,
    20000,
    "desk",
  );
  register(
    "list_files",
    "List files and folders on a project disk (the Constructor desk's project folder). Non-recursive by default; recursive=true walks subfolders up to max_entries.",
    listFilesInput,
    (a) => files.list(a),
    true,
    60000,
    "desk",
  );
  register(
    "create_folder",
    "Create a folder on a project disk, including missing parent folders. Existing folders are left unchanged.",
    createFolderInput,
    (a) => files.createFolder(a),
    false,
    60000,
    "desk",
  );
  register(
    "sync_files",
    "Upload a local file or folder to a project disk. Compares by size and SHA-256 and sends only new and changed files; never deletes. New files and folders upload without asking. If existing files would be replaced, nothing is uploaded and status is confirm_required: ask the user once for the whole list, then repeat with confirm=true. dry_run=true only previews. Skips .git, node_modules, .env, .venv, __pycache__, .DS_Store and files over 100 MB. If the result is in_progress, repeat the same call to continue.",
    syncFilesInput,
    (a) => files.sync(a),
    false,
    90000,
    "desk",
  );
  register(
    "move_path",
    "Rename or move files/folders on a project disk. Send every move for the request in one call: without confirm it returns the list (confirm_required) for the user to approve once; repeat with confirm=true. Never overwrites; the destination parent folder must exist.",
    movePathInput,
    (a) => files.move(a),
    false,
    60000,
    "desk",
  );
  register(
    "delete_path",
    "Delete files/folders (folders with all contents) on a project disk. Send every path for the request in one call: without confirm it returns what would be deleted (confirm_required) for the user to approve once; repeat with confirm=true. Cannot be undone.",
    deletePathInput,
    (a) => files.remove(a),
    false,
    60000,
    "desk",
  );
  register(
    "deploy_app",
    "Deploy the WHOLE app in one request: prepare project/disk, build or reuse all images, resolve internal/public service references, configure and start. Runs in the background. IDs are automatic. To resume a failure, send deployment_id and service overrides (for example replacement image_id); successful builds are preserved. On failure, failure.log_tail and get_logs show what the build or service printed. Services stop by themselves when their run time ends (run_duration; 6h when left out). If the project owner already runs as many services as allowed, the deployment waits as running_limit before building, with the options to offer the user." +
      " " +
      RULES,
    deployInput,
    checked((a) => runtime.deploy(a)),
    false,
    60000,
    "deploy",
  );
  register(
    "update_app",
    "Update/add selected services of an existing application in one request; preserve omitted settings. Needs project_id (or desk_url), application_id and services: get_deployment with no arguments lists every application with its project_id, application_id and service IDs (without project_id the MCP looks it up from application_id, only when one project has it). Name existing services by service_id or their current name; they keep their IDs and volumes. MCP handles builds, links and restarts in the background. Environment variables merge; supplied port/volume lists replace their lists. Resume a failed update using deployment_id and service overrides. To change only how long services run: application_id and run_duration without services (the whole app), or services with only name and run_duration; nothing is rebuilt or restarted. The Dockerfile rules in deploy_app apply.",
    updateInput,
    checked((a) => runtime.update(a)),
    false,
    60000,
    "deploy",
  );
  register(
    "start_app",
    "Start all or selected services as one operation, for example after their run time ended. With run_duration, sets it on them first. MCP handles all requests. Waits up to wait_seconds (default 20); remaining execution continues in the background. If the project owner already runs as many services as allowed, it waits as running_limit with the options to offer the user. Started does not mean ready.",
    lifecycleInput,
    (a) => runtime.lifecycle("start", a),
    false,
    20000,
    "project",
  );
  register(
    "stop_app",
    "Stop all or selected services as one operation. MCP handles all requests. Waits up to wait_seconds (default 20); a service still starting is stopped once it runs. Stopped means stop requests accepted, not verified teardown.",
    lifecycleInput,
    (a) => runtime.lifecycle("stop", a),
    false,
    20000,
    "project",
  );
  register(
    "delete_resources",
    "Delete applications (each with all its services), single services, or images of one project, in one call for the whole request. Without confirm it returns what would be deleted (confirm_required), with public URLs and volumes whose data is lost, for the user to approve once; repeat with confirm=true. An image a remaining service uses is kept. Unfinished deployments of affected applications are ended first. Cannot be undone.",
    deleteInput,
    (a) => engine.deleteResources(a),
    false,
    60000,
    "project",
  );
  register(
    "get_deployment",
    "With deployment_id, observe/wait for background execution; the MCP owns execution. Each call waits up to wait_seconds (default 45, max 50); to wait longer, call again, as often as needed (a loop of get_deployment calls is fine), until execution is finished; do not answer the user while it is still in the background. Services carry status_changes and restarts_seen when the MCP saw the status change or a new container start. After sync_files (or manual upload) set files_uploaded=true; after a new key is saved, checking the job resumes it. With no arguments, returns the map of all deployments: every deployment-enabled project with its applications and services (names, native statuses, public URLs, ports). With desk_url or project_id, returns that project's desks, images, hardware and applications; add application_id for one application. resume=false observes only. Never returns environment-variable values.",
    getInput,
    (a) => runtime.get(a),
    false,
    55000,
    "deploy",
  );
  register(
    "get_logs",
    "Last lines (default 20, up to 500) of a build or service log: why a build or start failed, how far a long build got, what a starting service prints. Constructor serves logs only live: a build log while the build runs, a service log for its current container while it runs (both replayed from the start, then streamed). The MCP follows the builds it starts until they end, and the services it starts or shows for two hours after that (or after the last get_logs), and keeps their last 2000 lines on this machine for 14 days, so they stay readable after the build ends, the container restarts or the agent restarts; watched says when it followed. Anything else can be read only while it runs. When a new container starts, the lines of the one before stay, above a '--- new container' marker, and restarts_seen counts them: that answers whether a service keeps restarting and why. An empty service log on a running service usually means a crash loop.",
    logsInput,
    async (a) => {
      const i = logsInput.parse(a);
      let targets: { kind: LogKind; id: string; name?: string }[] = [];
      if (i.image_id) targets = [{ kind: "build", id: i.image_id }];
      else if (i.service_id) targets = [{ kind: "service", id: i.service_id }];
      else {
        const op = await engine.store.load(i.deployment_id!);
        if (!op)
          throw new ToolError("invalid_input", "Deployment ID not found.");
        const named = (name: string) =>
          op.kind === "build" ? undefined : name;
        targets = Object.entries(op.images).map(([name, id]) => ({
          kind: "build" as const,
          id,
          name: named(name),
        }));
        const failed = op.failure?.image_id;
        if (failed && !targets.some((t) => t.id === failed))
          targets.push({
            kind: "build",
            id: failed,
            name: op.failure?.service,
          });
        for (const [name, id] of Object.entries(op.services))
          targets.push({ kind: "service", id, name });
      }
      if (!targets.length)
        return {
          status: "no_logs",
          message: "This deployment has not started a build or service.",
        };
      const logs_ = await Promise.all(
        targets.map(async (t) => ({
          name: t.name,
          ...(await logs.tail(t.id, t.kind, i.lines)),
        })),
      );
      return {
        logs: logs_,
        text: logs_
          .map(
            (l) =>
              `== ${l.kind} ${l.name ? `${l.name} (${l.id})` : l.id}: ${l.state}${l.message ? `. ${l.message}` : ""}${l.lines.length ? "\n" + l.lines.join("\n") : ""}`,
          )
          .join("\n\n"),
      };
    },
    true,
    20000,
    "deploy",
  );
  server.server.onclose = () => {
    void runtime.close();
    void logs.close();
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      void Promise.all([runtime.close(), logs.close()]).then(() =>
        server.close(),
      );
    });
  let recovered = false;
  server.server.oninitialized = () => {
    if (!recovered) {
      recovered = true;
      void api.refresh().finally(() => runtime.recover());
    }
  };
  await server.connect(new StdioServerTransport());
}
// `constructor-research-mcp install` (or setup) runs the interactive setup instead of the server.
if (["install", "setup"].includes(process.argv[2] ?? "")) {
  import("./install.js")
    .then(({ runInstall }) => runInstall(process.argv.slice(3)))
    .then(
      (code) => (process.exitCode = code),
      (err) => {
        console.error(`Setup failed: ${err?.message ?? err}`);
        process.exitCode = 1;
      },
    );
} else
  main().catch(() => {
    console.error(
      "Constructor Research MCP could not start. Check environment configuration.",
    );
    process.exitCode = 1;
  });
