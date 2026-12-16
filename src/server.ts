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

import { located, resolveDeskUrl, type Scope } from "./location.js";
import { packBuild } from "./archive.js";
import { diskPath } from "./desk.js";
import {
  core,
  DESCRIPTION_BUDGET,
  guide,
  guideInput,
  TOPIC_NAMES,
} from "./guide.js";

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
  "run_job",
]);
import { ZodError } from "zod";
import {
  buildInput,
  listInput,
  deployInput,
  updateInput,
  lifecycleTool,
  jobTool,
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
      // Each upload's local folder: the build folder, or the packed copy of an archive.
      const done = new Map<string, string>();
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
          const { local_path: _l, remote_path: _r, archive: _a, ...rest } = b;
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
        const inside = (b.dockerfile ?? "Dockerfile")
          .split("/")
          .filter(Boolean);
        // An archive goes to the folder of its Dockerfile, as that folder's files would.
        const target = b.archive
          ? [...remote.split("/"), ...inside.slice(0, -1)]
              .filter(Boolean)
              .join("/")
          : remote;
        const key = JSON.stringify([
          b.desk_id,
          b.local_path,
          target,
          !!b.archive,
        ]);
        if (!done.has(key)) {
          const packed = b.archive
            ? await packBuild(b.local_path, b.dockerfile ?? "Dockerfile")
            : undefined;
          if (packed)
            notes.push(
              `${x.name}: uploaded as one archive (${packed.files} files, ${Math.max(1, Math.round(packed.bytes / 1048576))} MB); its Dockerfile on the disk reads from it.${packed.skipped.length ? ` Left out: ${packed.skipped.slice(0, 5).join(", ")}${packed.skipped.length > 5 ? ` and ${packed.skipped.length - 5} more` : ""}.` : ""}${packed.notes.length ? ` ${packed.notes.join(" ")}` : ""}`,
            );
          const r = await files.sync(
            {
              project_id: a.project_id,
              desk_id: b.desk_id,
              local_path: packed?.dir ?? b.local_path,
              remote_path: target,
              exclude: packed ? [] : await dockerignore(b.local_path),
              confirm: a.confirm,
            },
            { owned: true, owner: b.local_path },
          );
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
          done.set(key, packed?.dir ?? b.local_path);
        }
        const { archive: _a, ...kept } = b;
        services.push({
          ...x,
          build: {
            ...kept,
            // A retry after builder trouble uploads this folder again.
            local_path: done.get(key),
            remote_path: target,
            dockerfile:
              "/" +
              [
                ...target.split("/").filter(Boolean),
                ...(b.archive ? inside.slice(-1) : inside),
              ].join("/"),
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
            ports: x.job ? null : (x.ports ?? []).map((p: any) => p.number),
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
  const server = new McpServer(
    { name: "constructor-research", version: VERSION },
    { instructions: core(config.localDesk) },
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
    if (description.length > DESCRIPTION_BUDGET)
      throw new Error(`The description of ${name} is too long.`);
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
                    // A deployment names its own project.
                    !(
                      scope === "deploy" &&
                      args?.deployment_id &&
                      !args?.services
                    ) &&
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
            content: [{ type: "text" as const, text: render(result) }],
            // Only for programs that ask for it; agents' clients would show it instead of the text.
            ...(config.structuredContent
              ? {
                  structuredContent: result.text
                    ? { ...result, text: undefined }
                    : result,
                }
              : {}),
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
            content: [{ type: "text" as const, text: render(result) }],
            ...(config.structuredContent ? { structuredContent: result } : {}),
          };
        }
      },
    );
  };
  register(
    "build_image",
    "Build one image from a Dockerfile on a desk's disk, without deploying it. Runs in the background; waits up to wait_seconds, then get_deployment shows the result. See guide dockerfile.",
    buildInput,
    checked((a) => runtime.buildImage(a), true),
    false,
    20000,
    "desk",
  );
  register(
    "list_images",
    "List a project's images with their build status, source and Dockerfile path; desk_id filters by disk. detailed=true returns full records.",
    listInput,
    (a) => engine.listImages(a),
    true,
    20000,
    "desk",
  );
  register(
    "list_files",
    "List files and folders on a desk's disk (the desk's project folder). recursive=true walks subfolders up to max_entries.",
    listFilesInput,
    (a) => files.list(a),
    true,
    60000,
    "desk",
  );
  register(
    "create_folder",
    "Create a folder on a desk's disk, with any missing parent folders. An existing folder is left unchanged.",
    createFolderInput,
    (a) => files.createFolder(a),
    false,
    60000,
    "desk",
  );
  register(
    "sync_files",
    "Upload a local file or folder to a desk's disk without building. Sends only new and changed files and never deletes; replacing files needs confirm=true. On in_progress, repeat the same call. dry_run=true only previews. See guide files.",
    syncFilesInput,
    (a) => files.sync(a),
    false,
    90000,
    "desk",
  );
  register(
    "move_path",
    "Rename or move files or folders on a desk's disk, every move of the request in one call. Without confirm=true it lists the moves for the user. Never overwrites; the destination's parent folder must exist.",
    movePathInput,
    (a) => files.move(a),
    false,
    60000,
    "desk",
  );
  register(
    "delete_path",
    "Delete files or folders (with their contents) on a desk's disk, every path of the request in one call. Without confirm=true it lists what would be deleted. Cannot be undone.",
    deletePathInput,
    (a) => files.remove(a),
    false,
    60000,
    "desk",
  );
  register(
    "deploy_app",
    "Deploy a whole new application in one call: upload (build.local_path), build or reuse images, link services, start them. Runs in the background; next_action says how to wait. To retry after a failure, send deployment_id and the changed services; successful builds are kept. See guide dockerfile, images, volumes, hardware.",
    deployInput,
    checked((a) => runtime.deploy(a)),
    false,
    60000,
    "deploy",
  );
  register(
    "update_app",
    "Change or add services of an existing application in one call; omitted services and settings stay. Needs application_id (get_deployment with no arguments lists them). Services keep their IDs and volumes; environment variables merge; a supplied port or volume list replaces it. application_id with only run_duration changes the run time, without rebuild or restart.",
    updateInput,
    checked((a) => runtime.update(a)),
    false,
    60000,
    "deploy",
  );
  register(
    "start_app",
    "Start all or the named services of an application (application_id, or deployment_id), e.g. after their run time ended; run_duration sets a new run time first. Over the owner's running limit it waits as running_limit. See guide running_limit.",
    lifecycleTool,
    (a) => runtime.lifecycle("start", a),
    false,
    20000,
    "deploy",
  );
  register(
    "stop_app",
    "Stop all or the named services of an application (application_id), or a deployment (deployment_id): it is cancelled if still waiting or building, and the services it started are stopped. Waits up to wait_seconds for Constructor to report them stopped; status stopping means still on the way. Deletes nothing.",
    lifecycleTool,
    (a) => runtime.lifecycle("stop", a),
    false,
    25000,
    "deploy",
  );
  register(
    "run_job",
    "Run tests or another one-off task as an image build: its RUN steps do the work, the build log is the result (exit code, JOB-RESULT lines). Uses no running-service place; the image is deleted afterwards unless keep_image. Takes build.local_path like deploy_app. Runs in the background; next_action says how to wait. See guide test_jobs.",
    jobTool,
    async (a) => {
      const i = jobTool.parse(a);
      if (!i.project_id)
        throw new ToolError(
          "no_target",
          "run_job needs desk_url (the desk link from the user) or project_id. If the user named a project or desk earlier in the conversation, pass it; otherwise ask which one.",
        );
      // The same path as one service of deploy_app: desk, upload, Dockerfile checks.
      return checked(async (d: any) => {
        const b = d.services[0].build;
        return runtime.job({
          project_id: d.project_id,
          desk_id: b.desk_id,
          dockerfile: b.dockerfile,
          ephemeral_build_disk_size_gb: b.ephemeral_build_disk_size_gb,
          name: i.name,
          keep_image: i.keep_image,
          request_id: i.request_id,
          wait_seconds: d.wait_seconds,
        });
      })({
        project_id: i.project_id,
        application_name: `job-${i.name}`,
        services: [{ name: i.name, build: i.build, job: true }],
        confirm: i.confirm,
        wait_seconds: i.wait_seconds,
      });
    },
    false,
    60000,
    "deploy",
  );
  register(
    "delete_resources",
    "Delete applications (with their services), single services or images of one project, everything of the request in one call. Without confirm=true it lists what would be lost (public URLs, volume data). An image a remaining service uses is kept. Cannot be undone.",
    deleteInput,
    (a) => engine.deleteResources(a),
    false,
    60000,
    "project",
  );
  register(
    "get_deployment",
    "With deployment_id: its state; waits up to wait_seconds for it to finish, so call again until it is. With no arguments: every application in every project, with IDs, statuses and public URLs. With project_id or desk_url: that project's desks, images, hardware options and applications. Never returns environment-variable values.",
    getInput,
    (a) => runtime.get(a),
    false,
    55000,
    "deploy",
  );
  register(
    "get_logs",
    "Last lines (default 20, up to 500) of a build or service log, by image_id, service_id or deployment_id. Logs of the builds and services the MCP follows stay readable after the build ends or the container restarts. See guide logs.",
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
  register(
    "guide",
    `Rules and how-tos on one topic, read when a task or result needs them: ${TOPIC_NAMES.join(", ")}.`,
    guideInput,
    async (a) => ({ text: guide(guideInput.parse(a).topic, config.localDesk) }),
    true,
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
