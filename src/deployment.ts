import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { PlatformApi, ToolError, segment as e } from "./api.js";
import { StateStore, type Operation } from "./store.js";
import type { FileManager } from "./files.js";
import type { LogFollower } from "./logs.js";
import {
  classify,
  clock,
  diagnostics,
  jobResult,
  outOfMemory,
  steps,
} from "./diagnose.js";
import { nextAction, see } from "./guide.js";
import {
  deployInput,
  updateInput,
  buildInput,
  jobInput,
  listInput,
  lifecycleInput,
  getInput,
  deleteInput,
  DEFAULT_DURATION,
  RUN_DURATIONS,
  TRIAL_DURATIONS,
  type ServiceInput,
} from "./schemas.js";

const NOTICE =
  "Start requested; application readiness is unverified. Initial small deployments usually take 1–2 minutes; updates often take tens of seconds. These are estimates.";
/** What a deployment cancelled by stop_app says. */
const CANCELLED =
  "Cancelled with stop_app: nothing more is built, configured or started for it. Builds it already submitted finish on Constructor but are not used; nothing was deleted.";
/** How long a stop waits for Constructor to report its services stopped. */
const STOP_WAIT_MS = 3 * 60 * 1000;
export const terminal = new Set([
  "cancelled",
  "succeeded",
  "started",
  "stopped",
  "built",
  "failed",
  "needs_reconciliation",
  "confirm_required",
  "superseded",
  "updated",
]);
/** What to check when a public URL does not answer, ordered by how often it was the cause. */
function silentHint(silent?: string[]) {
  if (!silent?.length)
    return "Usually the app is not listening on 0.0.0.0 on the service port, or it crashed on start. get_logs with this deployment_id shows what the services printed since they started.";
  return `${silent.join(", ")} printed nothing since starting: the container most likely exits before its first line and keeps restarting. Check, in this order: (1) the ENTRYPOINT/CMD script is not executable (files uploaded to a desk lose the executable bit; add RUN chmod 0755 <script>); (2) ENTRYPOINT/CMD names a path that does not exist in the image; (3) nginx has "listen [::]" and the cluster has no IPv6; (4) the app listens on 127.0.0.1 or another port. Fix the Dockerfile, sync it and run update_app for these services.`;
}
/** " <out-of-memory note>" when a service log shows one, else "". */
function oom(lines: string[]) {
  const note = outOfMemory(lines);
  return note ? ` ${note}` : "";
}
function bad(message: string): never {
  throw new ToolError("invalid_input", message);
}
function one<T>(rows: T[], message: string): T | undefined {
  if (rows.length > 1) bad(message);
  return rows[0];
}
function internal(project: string, app: string, name: string, port: number) {
  return `svc-${name}.app-${project.slice(0, 4)}${app.slice(0, 4)}.svc.cluster.local:${port}`;
}
function publicService(s: any, project: string, app: string) {
  return {
    id: s.id,
    name: s.name,
    image_id: s.image_id,
    status: s.status,
    ...(s.run_duration ? { run_duration: s.run_duration } : {}),
    ...(s.started_at !== undefined ? { started_at: s.started_at } : {}),
    ...(s.expires_at !== undefined ? { expires_at: s.expires_at } : {}),
    ports: s.ports,
    volumes: s.volumes,
    environment_variable_names: (s.environment_variables ?? []).map(
      (x: any) => x.name,
    ),
    public_url: s.ports?.some((p: any) => p.expose_to_internet)
      ? (s.link ?? `https://${s.id}.constructor.pro`)
      : null,
    internal_addresses: (s.ports ?? []).map((p: any) => ({
      port: p.number,
      address: internal(project, app, s.name, p.number),
    })),
  };
}
function ordered(inputs: ServiceInput[], existing: any[] = []): ServiceInput[] {
  const ids = inputs.filter((s) => s.service_id).map((s) => s.service_id);
  if (new Set(ids).size !== ids.length)
    bad("Each service_id can be targeted only once.");
  const names = new Set(inputs.map((s) => s.name));
  if (names.size !== inputs.length) bad("Service names must be unique.");
  const owner = new Map<string, string>();
  for (const s of existing)
    for (const v of s.volumes ?? []) if (v.id) owner.set(v.id, s.name);
  const named = new Map<string, string>();
  for (const s of inputs)
    for (const v of s.volumes ?? []) {
      const by = (v.id && owner.get(v.id)) ?? named.get(v.name);
      if (by && by !== s.name)
        bad(
          `Volume ${v.name} is already mounted on ${by}; a volume belongs to one service. Give ${s.name} its own volume, or let it reach ${by} over an internal reference.`,
        );
      named.set(v.name, s.name);
    }
  const all = new Set([...names, ...existing.map((s) => s.name)]);
  const result: ServiceInput[] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();
  function visit(s: ServiceInput) {
    if (done.has(s.name)) return;
    if (visiting.has(s.name)) bad("Service dependencies contain a cycle.");
    visiting.add(s.name);
    const refs = Object.values(s.environment_variables ?? {}).filter(
      (v) => typeof v !== "string",
    );
    for (const dep of new Set([
      ...(s.depends_on ?? []),
      ...refs.map((r) => r.service),
    ])) {
      if (!all.has(dep)) bad(`Unknown dependency: ${dep}.`);
      const other = inputs.find((x) => x.name === dep);
      if (other) visit(other);
    }
    for (const ref of refs) {
      const other = inputs.find((x) => x.name === ref.service);
      const old = existing.find((x) => x.name === ref.service);
      const targetPorts = other?.ports ?? old?.ports ?? [];
      if (ref.exposure === "public") {
        if (
          !targetPorts.some(
            (p: any) =>
              p.expose_to_internet &&
              (ref.port === undefined || p.number === ref.port),
          )
        )
          bad(`Service ${ref.service} has no matching public port.`);
      } else if (!targetPorts.some((p: any) => p.number === ref.port))
        bad(`Referenced port ${ref.port} is not configured on ${ref.service}.`);
    }
    visiting.delete(s.name);
    done.add(s.name);
    result.push(s);
  }
  inputs.forEach(visit);
  return result;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Image name owned by `base`: the base itself or a UI-style `base-vN`. */
const namedFor = (base: string, name: string) =>
  name === base || new RegExp(`^${escapeRe(base)}-v\\d+$`).test(name);
/**
 * Unique UI-style image name. Each build gets its own name: `base-vN` after the
 * highest existing version, or `base` itself when explicit and still free.
 */
function imageName(base: string, images: any[], versioned: boolean) {
  const top = Math.max(
    0,
    ...images.map(
      (i) =>
        +(
          new RegExp(`^${escapeRe(base)}-v(\\d+)$`).exec(i.name ?? "")?.[1] ?? 0
        ),
    ),
  );
  if (!versioned && !top && !images.some((i) => i.name === base)) return base;
  return `${base}-v${top + 1}`;
}
const usable = (h: any) =>
  !h.removed &&
  !["not_available", "unavailable"].includes(h.availability?.status);
/** Smallest usable option meeting the minimums; GPU options only when a GPU is requested. */
function fitting(
  hardware: any[],
  need: { cpu?: number; ram_gb?: number; gpu?: boolean },
) {
  return hardware
    .filter(
      (h) =>
        usable(h) &&
        !!h.gpu === !!need.gpu &&
        h.cpu_count >= (need.cpu ?? 0) &&
        h.ram_gb >= (need.ram_gb ?? 0),
    )
    .sort((a, b) => a.cpu_count - b.cpu_count || a.ram_gb - b.ram_gb)[0];
}
/** What an agent may choose from: specs only, no names or IDs. */
function hardwareOptions(hardware: any[]) {
  const seen = new Set<string>();
  return hardware
    .filter(usable)
    .map((h) => ({
      cpu: h.cpu_count,
      ram_gb: h.ram_gb,
      gpu: h.gpu ? (h.gpu.name ?? h.gpu.model ?? "yes") : null,
    }))
    .sort((a, b) => +!!a.gpu - +!!b.gpu || a.cpu - b.cpu || a.ram_gb - b.ram_gb)
    .filter(
      (o) => !seen.has(JSON.stringify(o)) && !!seen.add(JSON.stringify(o)),
    );
}

/** Only the project owner may switch deployment on (421, error 40005; older servers 403). */
function ownerOnly(err: unknown) {
  if (err instanceof ToolError && (err.apiCode === 40005 || err.status === 403))
    return new ToolError(
      "deployment_disabled",
      "Deployment is switched off for this project, and only the project owner can switch it on. Ask the project owner to switch on deployment for the project in Constructor, then repeat the same call.",
      err.status,
      err.apiCode,
    );
  return err;
}
/** trial or paid, from the project's owner (owner.status); undefined when Constructor does not say. */
export function planOf(project: any): "trial" | "paid" | undefined {
  const s = project?.owner?.status;
  return s === "trial" ? "trial" : s === "normal" ? "paid" : undefined;
}
/** Run times the owner may choose. */
export function allowedDurations(plan?: string): string[] {
  return plan === "trial" ? [...TRIAL_DURATIONS] : [...RUN_DURATIONS];
}
/**
 * A trial owner may run a service for 2h, 6h or 12h at most: other values are refused here,
 * before anything changes. A service's current run time is always accepted, as by Constructor.
 */
function checkDurations(
  plan: string | undefined,
  wanted: { name: string; run_duration?: string; current?: string }[],
) {
  if (plan !== "trial") return;
  const over = wanted.filter(
    (w) =>
      w.run_duration &&
      w.run_duration !== w.current &&
      !TRIAL_DURATIONS.includes(w.run_duration),
  );
  if (over.length)
    bad(
      `The owner of this project has a trial account, which runs a service for 2h, 6h or 12h at most; ${over.map((w) => `${w.name}: ${w.run_duration}`).join(", ")} is not allowed. Nothing was changed. Tell the user, and repeat with run_duration 12h or shorter.`,
    );
}
/** What the agent tells the user about run time: the default, the owner's plan and how to change it. */
function runTimeView(plan?: "trial" | "paid") {
  return {
    owner_plan: plan ?? "unknown",
    allowed: allowedDurations(plan),
    default_for_new_services: DEFAULT_DURATION,
    note: `Services stop by themselves when their run time ends, counted from each start (new services: ${DEFAULT_DURATION}). Tell the user when the app stops and which run times they may choose. ${see("run_time")}`,
  };
}
/** What the user can do when the owner's running-services limit is reached. */
function limitOptions(op: Operation) {
  const l = op.limit!;
  const over = Math.max(1, l.running + l.needed.length - l.limit);
  const out: string[] = [];
  if (l.services.length)
    out.push(
      `The user chooses ${over} running service${over > 1 ? "s" : ""} they no longer need (listed above) to stop: stop_app with its project_id, application_id and service_names. Then get_deployment with deployment_id ${op.id} continues this deployment.`,
    );
  const soon = l.services.find(
    (s) => s.expires_at && Date.parse(s.expires_at) > Date.now(),
  );
  if (soon)
    out.push(
      `Wait: ${soon.application_name ?? soon.application_id}/${soon.service_name} stops by itself at ${clock(soon.expires_at!)} when its run time ends. Then call get_deployment with deployment_id ${op.id}.`,
    );
  if (op.kind !== "start" && l.limit > l.running)
    out.push(
      `Start fewer services: send a new ${op.kind === "deploy" ? "deploy_app" : "update_app"} with at most ${l.limit - l.running} service${l.limit - l.running > 1 ? "s" : ""} to start.`,
    );
  out.push(
    `Ask Constructor support to raise the limit of ${l.limit} running services for the project owner${l.plan === "trial" ? " (by default a trial account runs 3 at a time, a paid one 10)" : ""}. Then call get_deployment with deployment_id ${op.id}.`,
  );
  return out;
}
export class DeploymentEngine {
  /** Set by the server so a build retry can re-check and re-upload its sources. */
  files?: FileManager;
  logs?: LogFollower;
  /** Native statuses this MCP saw each service go through, oldest first. */
  private seen = new Map<string, { status: string; at: string }[]>();
  /**
   * Adds what the MCP observed to a service view: the status changes it saw and the new
   * containers it saw starting in the service log. Constructor reports neither, so an
   * agent can tell a restart loop from a stable service. Follows the log to keep seeing.
   */
  private observed(v: any) {
    const at = new Date().toISOString();
    const history = this.seen.get(v.id) ?? [];
    if (history.at(-1)?.status !== v.status) {
      history.push({ status: v.status, at });
      if (history.length > 20) history.shift();
      this.seen.set(v.id, history);
    }
    if (v.status === "running" || v.status === "starting")
      this.logs?.follow(v.id, "service");
    const restarts = this.logs?.restarts(v.id) ?? [];
    return {
      ...v,
      ...(history.length > 1 ? { status_changes: history } : {}),
      ...(restarts.length
        ? { restarts_seen: restarts.length, restarted_at: restarts }
        : {}),
    };
  }
  /** Builds of this operation that are still running get their log followed. */
  private followLogs(op: Operation, images: any[]) {
    const ours = new Set(Object.values(op.images));
    for (const im of images)
      if (ours.has(im.id) && !["done", "error"].includes(im.build_status))
        this.logs?.follow(im.id);
  }
  /** How long a file tool waits for a stopped desk storage to start. */
  filesystemWaitMs = 45000;
  /** HTTP status of a public URL, or null when nothing answers. */
  probeUrl = async (url: string): Promise<number | null> => {
    try {
      const r = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      await r.body?.cancel();
      return r.status;
    } catch {
      return null;
    }
  };
  constructor(
    readonly api: PlatformApi,
    readonly store: StateStore,
  ) {}
  /** Hold a build while files uploaded to its disk may not have reached the builder yet. */
  private async settling(op: Operation, desk: string) {
    const ms = this.files?.settleMs(desk) ?? 0;
    if (!ms) return false;
    op.status = "preparing";
    op.message = `Waiting ${Math.ceil(ms / 1000)} s for just-uploaded files to reach the builder.`;
    await this.store.save(op);
    return true;
  }
  private deskLink(project: string, desk: string) {
    return `${this.api.config.baseUrl}/research/projects/${project}/desks/${desk}/viewer/file`;
  }
  /**
   * The platform briefly reports error while it retries, so an error counts only
   * when seen twice for the same image. The first confirmed failure is rebuilt
   * once under a new name, after re-uploading (local_path) and re-checking the
   * Dockerfile on the disk.
   */
  private async buildError(
    op: Operation,
    key: string,
    image: any,
    source: {
      desk_id: string;
      dockerfile: string;
      local_path?: string;
      remote_path?: string;
    },
  ): Promise<"wait" | "retry" | "fail"> {
    op.errorSeen ??= {};
    op.retried ??= {};
    if (op.errorSeen[key] !== image.id) {
      op.errorSeen[key] = image.id;
      return "wait";
    }
    // Confirmed: read what the build printed to its end before deciding anything.
    const log = await this.logs?.settle(image.id, "build");
    const cause = classify(log?.lines ?? []);
    op.attempts ??= {};
    const attempts = (op.attempts[key] ??= []);
    let attempt = attempts.find((a) => a.image_id === image.id);
    if (!attempt) {
      attempt = {
        image_id: image.id,
        image_name: image.name,
        result: "error",
        cause: cause.kind,
        reason: cause.reason,
      };
      attempts.push(attempt);
    }
    if (op.retried[key]) {
      attempt.next = "not rebuilt again: one automatic rebuild per service";
      return "fail";
    }
    // The same sources fail the same way: a second identical build only costs minutes.
    // A job whose tests fail prints errors the MCP does not recognise: running it again would
    // only fail again. Only a transient cause or a missing log gets the rebuild.
    const jobFailed =
      op.kind === "job" &&
      cause.kind === "unknown" &&
      (log?.lines.length ?? 0) > 0;
    if (jobFailed || ["compile", "memory", "image_name"].includes(cause.kind)) {
      attempt.next = `not rebuilt automatically: ${
        jobFailed
          ? "the job failed"
          : cause.kind === "compile"
            ? "the sources do not compile"
            : cause.kind === "memory"
              ? "the build ran out of memory"
              : "the base image name does not resolve"
      }, and an identical rebuild fails the same way`;
      return "fail";
    }
    op.retried[key] = image.name ?? image.id;
    delete op.errorSeen[key];
    if (this.files && source.local_path)
      try {
        await this.files.sync(
          {
            project_id: op.project_id,
            desk_id: source.desk_id,
            local_path: source.local_path,
            remote_path: source.remote_path ?? "",
          },
          { owned: true },
        );
      } catch (err) {
        if (err instanceof ToolError && err.code === "needs_key") throw err;
      }
    if (this.files) {
      const pre = await this.files.preflight(op.project_id!, [
        { service: key, ...source, ports: [] },
      ]);
      if (pre.missing.length) {
        attempt.next = "not rebuilt: the Dockerfile is no longer on the disk";
        return "fail";
      }
    }
    delete op.images[key];
    attempt.next =
      cause.kind === "transient"
        ? "rebuilt once under a new name after re-checking the source files (likely transient)"
        : "rebuilt once under a new name after re-checking the source files (cause uncertain)";
    op.message = `Build for ${key} failed (${cause.kind === "transient" ? "likely transient" : "cause uncertain"}); the MCP re-checked the source files and is rebuilding once under a new name.`;
    return "retry";
  }
  private async buildFailed(
    op: Operation,
    key: string,
    image: any,
    deskId: string,
    dockerfile: string,
    service?: string,
  ) {
    const link = this.deskLink(op.project_id!, deskId);
    const first = op.retried?.[key];
    const log = await this.logs?.settle(image.id, "build");
    const lines = log?.lines ?? [];
    const found = diagnostics(lines);
    const attempt = op.attempts?.[key]?.find((a) => a.image_id === image.id);
    const cause = attempt
      ? { kind: attempt.cause, reason: attempt.reason }
      : classify(lines);
    const coverage = !log
      ? "none"
      : log.complete
        ? "complete"
        : log.state === "live"
          ? "live"
          : "partial";
    op.status = "failed";
    op.failure = {
      stage: "build",
      service,
      dockerfile,
      image_id: image.id,
      image_name: image.name,
      first_image_name: first,
      desk_link: link,
      ...(lines.length ? { log_tail: lines.slice(-20) } : {}),
      ...(found.lines.length
        ? {
            diagnostics: found.lines,
            diagnostics_found: found.found,
            diagnostics_omitted: found.omitted,
          }
        : {}),
      log_coverage: coverage,
      log_lines_kept: lines.length,
      cause: cause.kind,
      cause_reason: cause.reason,
      ...(lines.length
        ? {
            logs_hint: `get_logs with image_id ${image.id} shows up to 500 of the ${lines.length} kept lines.`,
          }
        : {}),
    };
    const tries = first
      ? ` twice (${first}, then ${image.name} after re-checking the files)`
      : ` (${image.name})`;
    const covered =
      coverage === "complete"
        ? "The MCP followed the build log to its end."
        : coverage === "partial"
          ? "The kept build log may be incomplete (the connection broke or the MCP joined late)."
          : coverage === "live"
            ? "The build log was still streaming when this was written; it may be incomplete."
            : `No build log was captured: Constructor serves build logs only while the build runs. To see the error, open the desk (${link}), rebuild ${dockerfile} from the UI and watch the live log.`;
    const why =
      cause.kind === "compile"
        ? `Cause: the sources do not compile${attempt?.next?.startsWith("not rebuilt automatically") ? "; not rebuilt automatically, because an identical rebuild fails the same way" : ""}.`
        : cause.kind === "memory" || cause.kind === "image_name"
          ? `Cause: ${cause.reason}.`
          : cause.kind === "transient"
            ? `Likely cause: ${cause.reason}.`
            : `Cause unknown: ${cause.reason}.`;
    const errors = found.lines.length
      ? ` failure.diagnostics has ${found.found} error${found.found === 1 ? "" : "s"} from the build log${found.omitted ? ` (${found.omitted} left out)` : ""}; failure.log_tail has its last lines.`
      : lines.length
        ? " The log shows no error the MCP recognises; failure.log_tail has its last lines."
        : "";
    op.message = `Image build${service ? ` for ${service}` : ""} failed${tries}. ${why}${errors} ${covered} Fix the Dockerfile or source, then repeat the call with deployment_id and this service with its build (builds that succeeded are kept).`;
  }
  /** Poll public URLs after start until they answer or readinessSeconds pass. */
  private async ready(op: Operation, appId: string) {
    const seconds = this.api.config.readinessSeconds ?? 120;
    if (!seconds) return true;
    // Services this deployment started; one whose run time alone changed was not restarted.
    const ids = Object.entries(op.services)
      .filter(([name]) => op.started.includes(name))
      .map(([, id]) => id);
    for (const id of ids) this.logs?.follow(id, "service");
    const targets = (await this.app(op.project_id!, appId)).services
      .filter(
        (s: any) =>
          ids.includes(s.id) && s.ports?.some((p: any) => p.expose_to_internet),
      )
      .map((s: any) => publicService(s, op.project_id!, appId));
    op.readiness ??= { since: Date.now(), checks: {} };
    for (const t of targets) {
      if (op.readiness.checks[t.name]?.ok) continue;
      const status = await this.probeUrl(t.public_url!);
      op.readiness.checks[t.name] = {
        url: t.public_url!,
        status,
        ok: status !== null && status < 500,
      };
    }
    if (targets.every((t: any) => op.readiness!.checks[t.name].ok)) return true;
    if (Date.now() - op.readiness.since <= seconds * 1000) return false;
    // Not answering: services that printed nothing since start most likely exit before their first line.
    op.readiness.silent = [];
    op.readiness.oom = [];
    for (const [name, id] of Object.entries(op.services)) {
      if (!ids.includes(id) || !this.logs) continue;
      const log = await this.logs.peek(id, "service", 200);
      if (!log) op.readiness.silent.push(name);
      else if (outOfMemory(log.lines)) op.readiness.oom.push(name);
    }
    return true;
  }
  private root(project: string) {
    return `/projects/${e(project)}`;
  }
  private async page(path: string) {
    const d = await this.api.request("GET", path);
    if (
      !Array.isArray(d.results) ||
      (typeof d.total === "number" && d.total > d.results.length)
    )
      throw new ToolError(
        "incomplete_response",
        "API returned incomplete discovery results; refusing ambiguous resource selection.",
      );
    return d;
  }
  private async rows(path: string) {
    return (await this.page(path)).results as any[];
  }
  /**
   * The project's applications, and how many services the project owner runs now in all
   * their projects against how many may run at once (running_services; newer Constructor).
   */
  private async appList(project: string) {
    const d = await this.page(this.root(project) + "/applications");
    const r = d.running_services;
    return {
      apps: d.results as any[],
      running:
        typeof r?.running === "number" && typeof r?.limit === "number"
          ? { running: r.running as number, limit: r.limit as number }
          : undefined,
    };
  }
  /**
   * Running services in the projects of this project's owner that the key can list, soonest
   * to stop first. Only for the running-limit report: it reads every such project.
   */
  private async ownerRunning(project: any) {
    const owner = project?.owner?.id;
    const projects = (await this.rows("/projects")).filter(
      (p) => p.deployment_enabled && (!owner || p.owner?.id === owner),
    );
    const found: NonNullable<Operation["limit"]>["services"] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(6, projects.length) }, async () => {
        while (next < projects.length) {
          const p = projects[next++];
          let apps: any[] = [];
          try {
            apps = await this.apps(p.id);
          } catch (err) {
            if (err instanceof ToolError && err.code === "needs_key") throw err;
            continue;
          }
          for (const a of apps)
            for (const s of a.services ?? [])
              if (["running", "starting"].includes(s.status)) {
                const v = publicService(s, p.id, a.id);
                found.push({
                  project_id: p.id,
                  project_name: p.name,
                  application_id: a.id,
                  application_name: a.name,
                  service_name: s.name,
                  service_id: s.id,
                  status: s.status,
                  run_duration: s.run_duration,
                  expires_at: s.expires_at,
                  public_url: v.public_url,
                });
              }
        }
      }),
    );
    const at = (s: { expires_at?: string | null }) =>
      s.expires_at ? Date.parse(s.expires_at) : Infinity;
    return found.sort((a, b) => at(a) - at(b));
  }
  /**
   * The owner runs as many services as they may: the deployment waits (running_limit) with
   * what is running and the user's options. It continues on the next get_deployment.
   */
  private async holdForLimit(
    op: Operation,
    project: any,
    counts: { running: number; limit: number },
    needed: string[],
  ) {
    const visible = await this.ownerRunning(project).catch((err) => {
      if (err instanceof ToolError && err.code === "needs_key") throw err;
      return [];
    });
    op.status = "running_limit";
    op.limit = {
      running: counts.running,
      limit: counts.limit,
      needed,
      plan: op.plan,
      services: visible.slice(0, 20),
      not_visible: Math.max(0, counts.running - visible.length),
      checked_at: new Date().toISOString(),
    };
    op.message = `The owner of this project may run ${counts.limit} service${counts.limit === 1 ? "" : "s"} at a time${op.plan ? ` (${op.plan} account)` : ""}, and ${counts.running} ${counts.running === 1 ? "is" : "are"} running now; this deployment still has to start ${needed.length} (${needed.join(", ")}). It waits; nothing more was changed.`;
    await this.store.save(op);
    return this.view(op);
  }
  private async project(id: string) {
    const p = await this.api.request("GET", this.root(id));
    if (p.id !== id) bad("Project response does not match requested project.");
    if (p.archived || p.status === "archived") bad("Project is archived.");
    return p;
  }
  private async apps(project: string) {
    return this.rows(this.root(project) + "/applications");
  }
  private async app(project: string, id: string) {
    return (
      one(
        (await this.apps(project)).filter((a) => a.id === id),
        "Ambiguous application ID.",
      ) ?? bad("Application does not belong to this project or does not exist.")
    );
  }
  private async images(project: string, desk?: string) {
    return this.rows(
      this.root(project) + "/images" + (desk ? `?desk_id=${e(desk)}` : ""),
    );
  }
  async desk(project: string, id: string) {
    const d = await this.api.request("GET", `/desks/${e(id)}`);
    if (d.project_id !== project)
      bad("Disk does not belong to the selected project.");
    if (d.state && d.state !== "ready")
      throw new ToolError("not_ready", "Disk is not ready; retry later.");
    return d;
  }
  /**
   * The desk record plus a running file storage. A desk nobody opened recently has
   * its storage stopped (WebDAV answers 502/503), so start it as the browser does
   * and wait; it takes about 30-40 s.
   */
  async filesDesk(project: string, id: string) {
    let d = await this.desk(project, id);
    let status = d.filesystem?.status;
    if (status === undefined || status === "running") return d;
    if (status !== "starting") {
      d = await this.api.request("POST", `/desks/${e(id)}/filesystem`);
      status = d.filesystem?.status;
    }
    const until = Math.min(
      Date.now() + this.filesystemWaitMs,
      this.api.deadlineMs() - 5000,
    );
    while (status !== "running" && Date.now() < until) {
      await delay(Math.min(3000, Math.max(0, until - Date.now())));
      d = await this.desk(project, id);
      status = d.filesystem?.status;
    }
    if (status === "running") return d;
    throw new ToolError(
      "not_ready",
      `The desk's file storage was stopped (desk not used recently), so the MCP started it, as opening the desk in the browser does. It is still ${status ?? "starting"}; this takes about 30-40 s. Nothing was changed. Repeat the same call in a moment.`,
    );
  }
  /** An image a service can run: built here, or external (pulled, never built). */
  static usable(im: any) {
    return im?.source === "external"
      ? im.build_status !== "error"
      : im?.build_status === "done";
  }
  /**
   * The desk to use when the call names only the project: the only desk, a new one
   * when there is none and `create` is given, otherwise the user chooses.
   */
  async deskFor(project: string, create?: string): Promise<string> {
    await this.project(project);
    const desks = await this.rows(this.root(project) + "/desks");
    if (desks.length === 1) return desks[0].id;
    if (desks.length > 1)
      throw new ToolError(
        "desk_choice_required",
        `Project ${project} has ${desks.length} desks: ${desks.map((d) => `${d.name} (${d.id})`).join(", ")}. Nothing was changed. Ask the user which desk to use (name or link), then repeat the call with desk_url, or desk_id (build.desk_id for a service).`,
        undefined,
        undefined,
        {
          desks: desks.map((d) => ({
            id: d.id,
            name: d.name,
            desk_url: this.deskLink(project, d.id),
          })),
        },
      );
    if (!create)
      bad(
        `Project ${project} has no desk. Ask the user to create one in Constructor, or deploy a local folder (deploy_app creates a desk for it).`,
      );
    const d = await this.api.request("POST", this.root(project) + "/desks", {
      name: create,
    });
    return d.id;
  }
  /** Turn each service's `image` into the project's image_id when the project has it (by reference or name); others are left as `image`. */
  async resolveImages(project: string, services: any[]) {
    if (!services?.some((s) => s.image)) return services;
    const images = await this.images(project);
    return services.map((s) => {
      if (!s.image) return s;
      const want = s.image.trim();
      const ref = shortReference(want);
      const same = (im: any) =>
        typeof im.reference === "string" &&
        shortReference(im.reference) === ref;
      const hits = images.filter(
        (im) =>
          im.reference === want ||
          same(im) ||
          im.name === want ||
          im.id === want,
      );
      const im =
        hits.length > 1
          ? (hits.find((x) => x.reference === want) ??
            hits.find((x) => same(x) && DeploymentEngine.usable(x)) ??
            bad(
              `Image "${want}" for ${s.name} matches several images: ${hits.map((x) => x.id).join(", ")}. Pass image_id.`,
            ))
          : hits[0];
      // Not in the project: the caller registers it (registerExternal).
      if (!im) return s;
      const { image: _i, ...rest } = s;
      return { ...rest, image_id: im.id };
    });
  }
  /**
   * Add a public registry image to the project as an external image: no desk, no
   * build. Constructor reads the manifest at once and refuses a missing, private,
   * non-amd64 or malformed image with its reason. Undefined when this Constructor
   * has no such endpoint yet (the caller then builds it from FROM).
   */
  async registerExternal(
    project: string,
    service: string,
    reference: string,
    retried = false,
  ): Promise<any> {
    try {
      return await this.api.request(
        "POST",
        this.root(project) + "/images/external",
        { name: externalName(reference), reference },
      );
    } catch (err) {
      if (!(err instanceof ToolError) || err.code !== "api_error") throw err;
      if (err.status === 404 || err.status === 405) return undefined;
      // The project's deployment is off (switched off meanwhile, or the caller did not
      // check): switch it on and ask once more.
      if (!retried && /deployment is not enabled/i.test(err.reason ?? "")) {
        await this.ensureDeployment(project, false);
        return this.registerExternal(project, service, reference, true);
      }
      if ([400, 421, 422].includes(err.status ?? 0)) {
        const why = cleanReason(err.reason);
        throw new ToolError(
          "image_refused",
          `Service ${service}: Constructor refused image ${reference}${why ? `: ${why}` : ""}. Nothing was deployed. Only public images with a linux/amd64 variant can be used; check the name and tag (Docker Hub images as name:tag or user/name:tag). Tell the user, or use build with a Dockerfile instead.`,
          err.status,
          err.apiCode,
          { stage: "register", service, image: reference },
        );
      }
      throw err;
    }
  }
  /**
   * Deletes applications (with all their services), single services and images of one
   * project. Without confirm it only reports what would go, including public URLs and
   * volumes whose data is lost, for the user to approve once. An image that a service
   * not being deleted still uses is kept. Unfinished deployments of affected
   * applications are ended first, so they cannot recreate what was deleted.
   */
  async deleteResources(raw: unknown) {
    const i = deleteInput.parse(raw);
    if (
      !i.application_ids?.length &&
      !i.service_ids?.length &&
      !i.image_ids?.length
    )
      bad("Name at least one application, service or image to delete.");
    const project = i.project_id;
    await this.project(project);
    const apps = await this.apps(project);
    const images = await this.images(project);
    const not_found: string[] = [];
    const describe = (sv: any, app: any) => {
      const v = publicService(sv, project, app.id);
      return {
        service_id: sv.id,
        name: sv.name,
        application_id: app.id,
        application_name: app.name,
        public_url: v.public_url,
        volumes: (sv.volumes ?? []).map(
          (x: any) =>
            `${x.mount_point ?? x.name}${x.size_gb ? ` (${x.size_gb} GB)` : ""}`,
        ),
      };
    };
    const applications = [...new Set(i.application_ids ?? [])].flatMap((id) => {
      const app = apps.find((a) => a.id === id);
      if (!app) {
        not_found.push(`application ${id}`);
        return [];
      }
      return [
        {
          application_id: app.id,
          name: app.name,
          services: (app.services ?? []).map((sv: any) => describe(sv, app)),
        },
      ];
    });
    const goingApps = new Set(applications.map((a) => a.application_id));
    const services = [...new Set(i.service_ids ?? [])].flatMap((id) => {
      const app = apps.find((a) =>
        (a.services ?? []).some((sv: any) => sv.id === id),
      );
      if (!app) {
        not_found.push(`service ${id}`);
        return [];
      }
      // Goes with its application anyway.
      if (goingApps.has(app.id)) return [];
      return [
        describe(
          app.services.find((sv: any) => sv.id === id),
          app,
        ),
      ];
    });
    const goingServices = new Set([
      ...services.map((sv) => sv.service_id),
      ...applications.flatMap((a) =>
        a.services.map((sv: any) => sv.service_id),
      ),
    ]);
    const kept: { image_id: string; name: string; used_by: string[] }[] = [];
    const imageRows = [...new Set(i.image_ids ?? [])].flatMap((id) => {
      const im = images.find((x) => x.id === id);
      if (!im) {
        not_found.push(`image ${id}`);
        return [];
      }
      const used_by = apps.flatMap((a) =>
        (a.services ?? [])
          .filter((sv: any) => sv.image_id === id && !goingServices.has(sv.id))
          .map((sv: any) => `${a.name}/${sv.name}`),
      );
      if (used_by.length) {
        kept.push({ image_id: id, name: im.name, used_by });
        return [];
      }
      return [
        {
          image_id: id,
          name: im.name,
          source: im.source,
          reference: im.reference,
          desk_name: im.desk_name,
        },
      ];
    });
    const plan = { applications, services, images: imageRows };
    const count = applications.length + services.length + imageRows.length;
    const notes = [
      kept.length
        ? `Kept, still used by a service that stays: ${kept.map((k) => `${k.name} (${k.used_by.join(", ")})`).join("; ")}.`
        : "",
      not_found.length ? `Not in this project: ${not_found.join(", ")}.` : "",
    ].filter(Boolean);
    if (!count)
      return {
        status: "nothing_to_delete",
        message: ["Nothing was deleted.", ...notes].join(" "),
        kept_in_use: kept,
        not_found,
      };
    if (!i.confirm) {
      const volumes = [
        ...applications.flatMap((a) => a.services),
        ...services,
      ].flatMap((sv: any) =>
        sv.volumes.map(
          (v: string) => `${sv.application_name}/${sv.name}: ${v}`,
        ),
      );
      return {
        status: "confirm_required",
        message: [
          `${count} item${count > 1 ? "s" : ""} would be deleted. This cannot be undone; public URLs stop working${volumes.length ? ` and these volumes lose all their data: ${volumes.join("; ")}` : ""}. Nothing was changed: ask the user once to approve the whole list, then repeat the same call with confirm=true.`,
          ...notes,
        ].join(" "),
        delete: plan,
        kept_in_use: kept,
        not_found,
      };
    }
    // End unfinished deployments of these applications first, under the lock, so none of
    // them recreates a service after it is deleted.
    const touched = new Set([
      ...goingApps,
      ...services.map((sv) => sv.application_id),
    ]);
    const ended: string[] = [];
    await this.store.exclusive(async () => {
      for (const id of await this.store.ids()) {
        let op: Operation | undefined;
        try {
          op = await this.store.load(id);
        } catch {
          continue;
        }
        if (!op?.application_id || !touched.has(op.application_id)) continue;
        if (terminal.has(op.status)) continue;
        if (
          await this.end(
            op.id,
            "superseded",
            "Ended because its application or services were deleted (delete_resources).",
          )
        )
          ended.push(op.id);
      }
    });
    const results: {
      kind: string;
      id: string;
      name: string;
      result: string;
    }[] = [];
    const remove = async (
      kind: string,
      path: string,
      id: string,
      name: string,
    ) => {
      try {
        await this.api.request("DELETE", path);
        results.push({ kind, id, name, result: "deleted" });
      } catch (err) {
        if (!(err instanceof ToolError) || err.code === "needs_key") throw err;
        const gone =
          err.status === 404 ||
          (err.status === 421 && /not found/i.test(err.reason ?? ""));
        results.push({
          kind,
          id,
          name,
          result: gone
            ? "already_gone"
            : err.code === "api_error"
              ? `failed: ${err.message}`
              : `uncertain: ${err.message} Check with get_deployment or list_images.`,
        });
      }
    };
    // Services, then applications, then images: an image is free once its services are gone.
    for (const sv of services)
      await remove(
        "service",
        `/services/${e(sv.service_id)}`,
        sv.service_id,
        sv.name,
      );
    for (const a of applications)
      await remove(
        "application",
        `/applications/${e(a.application_id)}`,
        a.application_id,
        a.name,
      );
    for (const im of imageRows)
      await remove("image", `/images/${e(im.image_id)}`, im.image_id, im.name);
    const failed = results.filter(
      (r) => !/^(deleted|already_gone)$/.test(r.result),
    );
    return {
      status: failed.length ? "partial" : "deleted",
      message: [
        `Deleted ${results.length - failed.length} of ${results.length}${failed.length ? `; ${failed.length} not deleted (see results)` : ""}.`,
        ended.length
          ? `Ended unfinished deployment${ended.length > 1 ? "s" : ""} ${ended.join(", ")}.`
          : "",
        ...notes,
      ]
        .filter(Boolean)
        .join(" "),
      results,
      ended_deployments: ended,
      kept_in_use: kept,
      not_found,
    };
  }
  async listImages(raw: unknown) {
    const input = listInput.parse(raw);
    await this.project(input.project_id);
    if (input.desk_id) await this.desk(input.project_id, input.desk_id);
    const results = await this.images(input.project_id, input.desk_id);
    return {
      results: input.detailed
        ? results
        : results.map((x) => ({
            id: x.id,
            name: x.name,
            desk_id: x.desk_id,
            desk_name: x.desk_name,
            dockerfile: x.dockerfile,
            tag: x.tag,
            build_status: x.build_status,
            source: x.source,
            reference: x.reference,
          })),
      total: results.length,
    };
  }
  async deploy(raw: unknown) {
    const input = deployInput.parse(raw);
    return input.deployment_id
      ? this.resume(input, "deploy")
      : this.submit("deploy", input);
  }
  async update(raw: unknown) {
    const input = updateInput.parse(raw);
    return input.deployment_id
      ? this.resume(input, "update")
      : this.submit("update", input);
  }
  async buildImage(raw: unknown) {
    return this.submit("build", buildInput.parse(raw));
  }
  /** A job: an image build whose steps run the work; its log is the result. */
  async runJob(raw: unknown) {
    const i = jobInput.parse(raw);
    return this.submit("job", { ...i, name: `job-${i.name}` });
  }
  async lifecycle(kind: "start" | "stop", raw: unknown) {
    const { deployment_id, ...input } = lifecycleInput.parse(raw);
    if (kind === "stop" && input.run_duration)
      bad("run_duration is for start_app; stop_app takes none.");
    // A deployment names its project, application and the services it started.
    let cancelled: string | undefined;
    if (deployment_id) {
      let op = await this.store.load(deployment_id);
      if (!op) bad("Deployment ID not found.");
      // Stopping an unfinished deployment cancels it first: nothing resumes it afterwards.
      if (
        kind === "stop" &&
        !terminal.has(op.status) &&
        (await this.end(op.id, "cancelled", CANCELLED))
      ) {
        cancelled = op.id;
        op = (await this.store.load(op.id))!;
      }
      if (!op.application_id || !op.project_id) {
        if (cancelled) return this.view(op, false);
        bad(
          `Deployment ${deployment_id} has not created an application, so it runs no service.`,
        );
      }
      if (input.project_id && input.project_id !== op.project_id)
        bad("project_id does not match the project of this deployment.");
      if (input.application_id && input.application_id !== op.application_id)
        bad(
          "application_id does not match the application of this deployment.",
        );
      const names = Object.keys(op.services);
      input.project_id = op.project_id;
      input.application_id = op.application_id;
      input.service_names ??= names.length ? names : op.input?.service_names;
    }
    if (!input.application_id)
      bad(
        `${kind}_app needs application_id (get_deployment with no arguments lists them) or deployment_id.`,
      );
    input.project_id ??= await this.locateApplication(input.application_id);
    return this.submit(kind, input, cancelled);
  }
  private async submit(
    kind: Operation["kind"],
    input: any,
    cancelled?: string,
  ) {
    let uploaded = false;
    const id = await this.store.exclusive(async () => {
      input = { ...input };
      delete input.wait_seconds;
      delete input.deployment_id;
      const key = JSON.stringify({ ...input, files_uploaded: undefined });
      let id = input.request_id ?? randomUUID();
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        )
      ) {
        const h = createHash("sha256")
          .update(`${this.store.endpoint}|${kind}|${id}`)
          .digest("hex");
        id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
      }
      let op = await this.store.load(id);
      if (op) {
        if (
          op.kind !== kind ||
          (op.submission_key ??
            JSON.stringify({ ...op.input, files_uploaded: undefined })) !== key
        )
          bad("request_id was already used with different arguments.");
        uploaded = !!input.files_uploaded;
        return op.id;
      }
      // Validate known topology before any authenticated mutation; existing services are checked below.
      if (kind === "deploy") ordered(input.services);
      op = {
        id,
        kind,
        endpoint: this.store.endpoint,
        submission_key: key,
        input,
        status: "preparing",
        project_id: input.project_id,
        application_id: input.application_id,
        desks: Object.create(null),
        images: Object.create(null),
        services: Object.create(null),
        applied: [],
        stopped: [],
        started: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        ...(cancelled ? { cancelled } : {}),
      };
      // A run-time change alone touches no image or setting: other deployments go on.
      if (
        op.application_id &&
        ["update", "start", "stop"].includes(kind) &&
        !(kind === "update" && !input.services)
      )
        op.replaced = await this.supersede(op);
      await this.store.save(op);
      return op.id;
    });
    return this.drive(
      id,
      uploaded ? (op) => (op.input.files_uploaded = true) : undefined,
    );
  }
  /**
   * One step of a deployment under its own lock. When another process is in the middle of a
   * step, the deployment's view instead of "busy": that process carries it on. A call that
   * changes the deployment first (prepare) waits for the lock instead.
   */
  private async drive(id: string, prepare?: (op: Operation) => void) {
    const waitMs = prepare ? this.store.opLockWaitMs : 250;
    try {
      return await this.store.locked(
        id,
        async () => {
          const op = await this.store.load(id);
          if (!op) bad("Deployment ID not found.");
          prepare?.(op);
          return this.advance(op);
        },
        waitMs,
      );
    } catch (err) {
      if (!(err instanceof ToolError && err.code === "busy")) throw err;
      const op = await this.store.load(id);
      if (!op) bad("Deployment ID not found.");
      return this.view(op, false);
    }
  }
  /**
   * Ends an unfinished deployment, waiting for a step in progress to finish first, so it
   * cannot change anything afterwards. False when it had already ended.
   */
  private async end(id: string, status: string, message: string) {
    return this.store.locked(id, async () => {
      const op = await this.store.load(id);
      if (!op || terminal.has(op.status)) return false;
      op.status = status;
      op.message = message;
      delete op.pending;
      await this.store.save(op);
      return true;
    });
  }
  /**
   * Ends unfinished deployments of the same application, so an older one cannot apply its
   * images after the newer one. Builds it already submitted keep running on Constructor
   * but are not used. Each is ended under its own lock, after any step of it in progress.
   */
  private async supersede(op: Operation) {
    const replaced: NonNullable<Operation["replaced"]> = [];
    const mine = new Set(
      (op.input.services ?? []).map((s: ServiceInput) => s.name),
    );
    for (const id of await this.store.ids()) {
      let old: Operation | undefined;
      try {
        old = await this.store.load(id);
      } catch {
        continue;
      }
      if (
        !old ||
        old.id === op.id ||
        old.application_id !== op.application_id ||
        terminal.has(old.status) ||
        old.pending ||
        // Stopping a service to make room is what a deployment waiting for one asked for.
        (op.kind === "stop" && old.status === "running_limit")
      )
        continue;
      if (
        !(await this.end(
          old.id,
          "superseded",
          `Replaced by deployment ${op.id} for the same application; this one stopped here.`,
        ))
      )
        continue;
      replaced.push({
        deployment_id: old.id,
        services_not_included:
          op.kind === "update"
            ? (old.input.services ?? [])
                .map((s: ServiceInput) => s.name)
                .filter((n: string) => !mine.has(n))
            : [],
      });
    }
    return replaced.length ? replaced : undefined;
  }
  private async resume(input: any, kind: "deploy" | "update") {
    return this.store.locked(input.deployment_id, async () => {
      const op = await this.store.load(input.deployment_id);
      if (!op || op.kind !== kind)
        bad("Deployment ID not found or operation type does not match.");
      if (op.status === "cancelled")
        bad(
          "This deployment was cancelled. Send a new deploy_app or update_app instead.",
        );
      if (op.pending || op.status === "needs_reconciliation")
        bad(
          "Inspect the uncertain mutation in Constructor before submitting a new operation.",
        );
      if (input.project_id && input.project_id !== op.project_id)
        bad("Project does not match the saved deployment.");
      if (input.application_id && input.application_id !== op.application_id)
        bad("Application does not match the saved deployment.");
      const next = structuredClone(op.input.services) as ServiceInput[];
      if (input.services) {
        if (
          new Set(input.services.map((s: ServiceInput) => s.name)).size !==
          input.services.length
        )
          bad("Service overrides must be unique.");
        const images = op.project_id ? await this.images(op.project_id) : [];
        if (op.project_id)
          input.services = await this.resolveImages(
            op.project_id,
            input.services,
          );
        if (input.services.some((s: any) => s.image))
          bad(
            "In a resume, image must name an image already in the project; for a new registry image, send a new deploy_app or update_app.",
          );
        for (const override of input.services as ServiceInput[]) {
          const at = next.findIndex((s) => s.name === override.name);
          if (at < 0)
            bad(
              "Resume overrides can only change services already in this deployment.",
            );
          if (
            override.image_id &&
            !images.some(
              (im) =>
                im.id === override.image_id && DeploymentEngine.usable(im),
            )
          )
            bad("Replacement image is not successfully built in this project.");
          const saved = next[at];
          next[at] = {
            ...saved,
            ...override,
            ...(override.environment_variables
              ? {
                  environment_variables: {
                    ...saved.environment_variables,
                    ...override.environment_variables,
                  },
                }
              : {}),
            ...(override.build
              ? { build: { ...saved.build, ...override.build } }
              : {}),
          };
          if (override.image_id) delete next[at].build;
          if (override.build) delete next[at].image_id;
        }
        // Validate topology before changing saved inputs; references to unchanged live services are allowed.
        const existing =
          op.application_id && op.project_id
            ? (await this.app(op.project_id, op.application_id)).services
            : [];
        ordered(next, existing);
        for (const override of input.services as ServiceInput[]) {
          if (override.image_id || override.build)
            delete op.images[override.name];
          if (override.build) delete op.desks[override.name];
          op.applied = op.applied.filter((n) => n !== override.name);
          op.started = op.started.filter((n) => n !== override.name);
          const serviceId = op.services[override.name];
          op.stopped = op.stopped.filter((id) => id !== serviceId);
        }
        op.input.services = next;
      }
      if (input.files_uploaded) op.input.files_uploaded = true;
      if (input.services || !terminal.has(op.status)) {
        op.status = "preparing";
        delete op.failure;
        delete op.message;
      }
      await this.store.save(op);
      return this.advance(op);
    });
  }
  async observe(id: string) {
    const op = await this.store.load(id);
    if (!op) bad("Deployment ID not found.");
    return this.view(op, false);
  }
  /**
   * The project of an application, for an update that names only application_id. Earlier
   * deployments on this machine are asked first, then every project with deployment on; the
   * answer is used only when exactly one project has the application. Never by name.
   */
  async locateApplication(applicationId: string) {
    const check = async (project: string) => {
      try {
        return (await this.apps(project)).some((a) => a.id === applicationId);
      } catch (err) {
        if (err instanceof ToolError && err.code === "needs_key") throw err;
        return false;
      }
    };
    const known = new Set<string>();
    for (const id of await this.store.ids()) {
      const op = await this.store.load(id).catch(() => undefined);
      if (
        op?.application_id === applicationId &&
        op.project_id &&
        op.endpoint === this.store.endpoint
      )
        known.add(op.project_id);
    }
    for (const p of known) if (await check(p)) return p;
    const projects = (await this.rows("/projects")).filter(
      (p) => p.deployment_enabled,
    );
    const found: { id: string; name: string }[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(6, projects.length) }, async () => {
        while (next < projects.length) {
          const p = projects[next++];
          if (await check(p.id)) found.push({ id: p.id, name: p.name });
        }
      }),
    );
    if (found.length === 1) return found[0].id;
    bad(
      found.length
        ? `Application ${applicationId} is in several projects (${found.map((p) => `${p.name}: ${p.id}`).join(", ")}). Repeat update_app with the right project_id.`
        : `Application ${applicationId} was not found in any project with deployment on. Call get_deployment with no arguments: it lists every application with its project_id and service IDs. Then repeat update_app with project_id (or desk_url), application_id and the services.`,
    );
  }
  /** Map of every deployment-enabled project with its applications and services. */
  private async overview() {
    const all = await this.rows("/projects");
    const enabled = all.filter((p) => p.deployment_enabled);
    const projects: any[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(6, enabled.length) }, async () => {
        while (next < enabled.length) {
          const p = enabled[next++];
          const row: any = { project_id: p.id, project_name: p.name };
          try {
            row.applications = (await this.apps(p.id)).map((a) => ({
              application_id: a.id,
              application_name: a.name,
              services: (a.services ?? []).map((s: any) => {
                const v = publicService(s, p.id, a.id);
                return {
                  service_id: v.id,
                  service_name: v.name,
                  status: v.status,
                  ...(v.run_duration ? { run_duration: v.run_duration } : {}),
                  ...(v.expires_at !== undefined
                    ? { expires_at: v.expires_at }
                    : {}),
                  image_id: v.image_id,
                  public_url: v.public_url,
                  volumes: (v.volumes ?? []).map((x: any) => ({
                    name: x.name,
                    mount_point: x.mount_point,
                    size_gb: x.size_gb,
                  })),
                  ports: (v.ports ?? []).map((x: any) => ({
                    number: x.number,
                    public: !!x.expose_to_internet,
                  })),
                };
              }),
            }));
          } catch (err) {
            if (err instanceof ToolError && err.code === "needs_key") throw err;
            row.error =
              err instanceof ToolError
                ? err.message
                : "Could not load applications.";
          }
          projects.push(row);
        }
      }),
    );
    const order = new Map(enabled.map((p, n) => [p.id, n]));
    projects.sort(
      (a, b) => order.get(a.project_id)! - order.get(b.project_id)!,
    );
    const apps = projects.flatMap((p) => p.applications ?? []);
    return {
      summary: `${projects.length} of ${all.length} projects have deployment enabled; ${apps.length} applications, ${apps.reduce((n, a) => n + a.services.length, 0)} services. Statuses are native; started is not readiness.`,
      projects,
      projects_without_deployment: all
        .filter((p) => !p.deployment_enabled)
        .map((p) => p.name),
      readiness: "unverified",
    };
  }
  async get(raw: unknown) {
    const input = getInput.parse(raw);
    if (!input.deployment_id) {
      if (!input.project_id) return this.overview();
      const project = await this.project(input.project_id);
      if (input.application_id) {
        const a = await this.app(input.project_id, input.application_id);
        return {
          ...a,
          services: a.services.map((s: any) =>
            this.observed(publicService(s, input.project_id!, a.id)),
          ),
          readiness: "unverified",
        };
      }
      const [desks, images, list, hardware] = await Promise.all([
        this.rows(this.root(input.project_id) + "/desks"),
        this.images(input.project_id),
        this.appList(input.project_id),
        this.rows(this.root(input.project_id) + "/hardware-configurations"),
      ]);
      const applications = list.apps;
      const plan = planOf(project);
      return {
        project_id: input.project_id,
        ...(list.running ? { running_services: list.running } : {}),
        run_time: runTimeView(plan),
        desks: desks.map((d) => ({
          id: d.id,
          name: d.name,
          state: d.state,
          storage_size_gb: d.storage_size_gb,
        })),
        images: images.map((i) => ({
          id: i.id,
          name: i.name,
          desk_id: i.desk_id,
          dockerfile: i.dockerfile,
          build_status: i.build_status,
          tag: i.tag,
        })),
        hardware_options: hardwareOptions(
          plan === "trial"
            ? hardware.filter((h) => h.available_for_trial !== false)
            : hardware,
        ),
        applications: applications.map((a) => ({
          ...a,
          services: a.services.map((s: any) =>
            publicService(s, input.project_id!, a.id),
          ),
        })),
      };
    }
    if (!input.resume) {
      const op = await this.store.load(input.deployment_id!);
      if (!op) bad("Deployment ID not found.");
      return this.view(op, false);
    }
    return this.drive(
      input.deployment_id!,
      input.files_uploaded === undefined
        ? undefined
        : (op) => (op.input.files_uploaded = input.files_uploaded),
    );
  }
  private async mutate(
    op: Operation,
    method: string,
    path: string,
    body: unknown,
    apply: (data: any) => void,
  ) {
    const stage = /\/images$/.test(path)
      ? "build"
      : /\/start$/.test(path)
        ? "start"
        : /\/stop$/.test(path)
          ? "stop"
          : path.includes("/services")
            ? "configure"
            : "prepare";
    const targetId = /\/(start|stop)$/.test(path)
      ? path.split("/").at(-2)
      : path.split("/").at(-1);
    const named = (body as any)?.name
      ? (op.input.services ?? []).find((s: ServiceInput) =>
          namedFor(s.build?.name ?? s.name, (body as any)?.name),
        )
      : undefined;
    const mapped = Object.entries(op.services).find(
      ([, id]) => id === targetId,
    )?.[0];
    op.action = {
      stage,
      service:
        named?.name ??
        mapped ??
        (["start", "stop"].includes(stage) ? op.action?.service : undefined),
      dockerfile: stage === "build" ? (body as any)?.dockerfile : undefined,
    };
    op.pending = { method, path };
    await this.store.save(op);
    try {
      const result = await this.api.request(method, path, body);
      if (
        method === "POST" &&
        !/\/(start|stop)$/.test(path) &&
        !/^[a-zA-Z0-9_-]{4,128}$/.test(result?.id ?? "")
      )
        throw new ToolError(
          "uncertain_outcome",
          "Create response did not contain a valid resource ID. Inspect resources before retrying.",
        );
      apply(result);
      op.revision = (op.revision ?? 0) + 1;
      delete op.pending;
      await this.store.save(op);
    } catch (err) {
      if (err instanceof ToolError && err.code !== "uncertain_outcome") {
        delete op.pending;
        await this.store.save(op);
      }
      throw err;
    }
  }
  private async advance(op: Operation): Promise<any> {
    if (op.pending) {
      op.status = "needs_reconciliation";
      op.message =
        "A previous mutation has an uncertain outcome. Use get_deployment(project_id) or list_images to inspect resources, then start a new request using their IDs; do not blindly repeat creation.";
      await this.store.save(op);
      return this.view(op);
    }
    if (terminal.has(op.status)) return this.view(op);
    try {
      op.message = undefined;
      await this.api.request("GET", "/auth/session");
      if (op.kind === "build" || op.kind === "job")
        return await this.advanceBuild(op);
      if (op.kind === "start" || op.kind === "stop")
        return await this.advanceLifecycle(op);
      return await this.advanceApp(op);
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      if (err.code === "invalid_input") throw err;
      // Started meanwhile by someone else: the owner runs as many services as they may.
      if (err.apiCode === 230006 && op.project_id) {
        const [project, list] = await Promise.all([
          this.project(op.project_id),
          this.appList(op.project_id),
        ]);
        const app = list.apps.find((a) => a.id === op.application_id);
        const needed =
          op.kind === "start"
            ? (app?.services ?? [])
                .filter(
                  (s: any) =>
                    (!op.input.service_names ||
                      op.input.service_names.includes(s.name)) &&
                    !op.started.includes(s.id) &&
                    !["running", "starting"].includes(s.status),
                )
                .map((s: any) => s.name)
            : (op.input.services ?? [])
                .map((s: ServiceInput) => s.name)
                .filter((n: string) => !op.started.includes(n));
        return this.holdForLimit(
          op,
          project,
          list.running ?? { running: 0, limit: 0 },
          needed.length ? needed : [op.action?.service ?? "service"],
        );
      }
      // Constructor stops a starting service only once it runs or fails: try again shortly.
      if (
        err.apiCode === 230002 &&
        ["start", "stop"].includes(op.action?.stage ?? "")
      ) {
        op.status = "waiting";
        op.message = `Constructor did not ${op.action!.stage} ${op.action!.service ?? "the service"} in its current state (a starting service can be stopped only once it runs or fails); trying again.`;
        await this.store.save(op);
        return this.view(op);
      }
      let known = true;
      if (err.apiCode === 60003)
        err.message =
          "GPU hardware is not available on a trial account. Leave hardware out, or ask for a hardware option without a GPU.";
      else if (
        err.apiCode === 10001 &&
        op.action?.stage === "configure" &&
        err.reason
      )
        err.message = `Constructor refused the service settings: ${cleanReason(err.reason)}.`;
      else known = false;
      op.status =
        err.code === "needs_key"
          ? "needs_key"
          : err.code === "uncertain_outcome"
            ? "needs_reconciliation"
            : err.code === "connection_error" || err.code === "not_ready"
              ? "waiting"
              : "failed";
      op.message =
        op.status === "failed"
          ? `${err.message} Please check the logs in Constructor.`
          : err.message;
      if (err.code === "deployment_disabled") {
        op.failure = { stage: "prepare" };
        op.message = err.message;
      } else if (op.status === "failed") {
        op.failure = op.action ?? {
          stage: op.kind === "build" ? "build" : "deployment",
        };
        op.message = `${op.failure.stage} failed${op.failure.service ? ` for ${op.failure.service}` : ""}. ${known ? err.message : "Please check the logs in Constructor."}`;
        const id = op.failure.service && op.services[op.failure.service];
        const log = id && (await this.logs?.peek(id, "service", 200));
        if (log) {
          const found = diagnostics(log.lines);
          op.failure = {
            ...op.failure,
            log_tail: log.lines.slice(-20),
            ...(found.lines.length
              ? {
                  diagnostics: found.lines,
                  diagnostics_found: found.found,
                  diagnostics_omitted: found.omitted,
                }
              : {}),
            logs_hint: `get_logs with service_id ${id} shows up to 500 lines.`,
          };
          op.message = `${op.failure.stage} failed for ${op.failure.service}.${known ? ` ${err.message}` : ""}${oom(log.lines)} The last service log lines are in failure.log_tail (get_logs with the service ID shows up to 500).`;
        }
      }
      await this.store.save(op);
      return this.view(op);
    }
  }
  /**
   * Creates a project for a deployment that has no target (no project or desk named, not
   * running inside a desk), switches deployment on and returns it. Repeating the same
   * request (same name and application within a day) returns the same project: a ledger in
   * the state directory records the creation before and after the request, so a crash in
   * between adopts the project instead of creating a second one. A name already taken by
   * another project gets a number ("todo 2").
   */
  async createProject(name: string, application?: string) {
    const wanted = name.trim().replace(/\s+/g, " ");
    const key = createHash("sha256")
      .update(`${this.store.endpoint}|${wanted}|${application ?? ""}`)
      .digest("hex");
    const link = (id: string) =>
      `${this.api.config.baseUrl}/research/projects/${id}`;
    const found = await this.store.exclusive(async () => {
      const ledger = await this.store.created();
      const day = 24 * 60 * 60 * 1000;
      for (const k of Object.keys(ledger))
        if (Date.now() - ledger[k].at > day) delete ledger[k];
      const seen = ledger[key];
      const all = await this.rows("/projects");
      if (seen) {
        // Created before, or interrupted after asking Constructor: adopt that project.
        const mine = seen.project_id
          ? all.find((p) => p.id === seen.project_id)
          : all.find(
              (p) =>
                p.name === seen.name &&
                Date.parse(p.created_at ?? "") >= seen.at - 60000,
            );
        if (mine && !mine.archived) {
          ledger[key] = { ...seen, project_id: mine.id };
          await this.store.saveCreated(ledger);
          return { project: mine, created: false };
        }
      }
      const taken = new Set(all.map((p) => p.name));
      let unique = wanted;
      for (let n = 2; taken.has(unique); n++) unique = `${wanted} ${n}`;
      ledger[key] = { name: unique, at: Date.now() };
      await this.store.saveCreated(ledger);
      const project = await this.api.request("POST", "/projects", {
        name: unique,
        description: `Created by the Constructor Research MCP${application ? ` for ${application}` : ""}.`,
      });
      if (!/^[a-zA-Z0-9_-]{4,128}$/.test(project?.id ?? ""))
        throw new ToolError(
          "uncertain_outcome",
          "Creating the project returned no project ID. Check the user's projects (get_deployment) before trying again.",
        );
      ledger[key] = {
        name: unique,
        at: ledger[key].at,
        project_id: project.id,
      };
      await this.store.saveCreated(ledger);
      return { project, created: true };
    });
    // A new project may take a moment to become active.
    let project = found.project;
    for (
      let i = 0;
      i < 20 && project.status && project.status !== "active";
      i++
    ) {
      await delay(1000);
      project = await this.project(project.id);
    }
    await this.ensureDeployment(project.id, project.deployment_enabled);
    return {
      id: project.id as string,
      name: project.name as string,
      url: link(project.id),
      created: found.created,
    };
  }
  /** Switches on deployment; when the key may not, the operation stops with what to do instead. */
  private async enableDeployment(op: Operation, project: string) {
    try {
      await this.mutate(
        op,
        "POST",
        this.root(project) + "/deployment",
        { enabled: true },
        () => {
          op.status = "preparing";
        },
      );
    } catch (err) {
      throw ownerOnly(err);
    }
  }
  /**
   * Switches on deployment for a project that has it off, before anything else is added to
   * it: Constructor adds an external image only to a project with deployment on. Switching
   * it on twice is harmless, so this runs outside a saved operation.
   */
  async ensureDeployment(project: string, known?: boolean) {
    if (known ?? (await this.project(project)).deployment_enabled) return;
    try {
      await this.api.request("POST", this.root(project) + "/deployment", {
        enabled: true,
      });
    } catch (err) {
      throw ownerOnly(err);
    }
  }
  private async advanceBuild(op: Operation) {
    const i = op.input;
    await this.project(i.project_id);
    await this.desk(i.project_id, i.desk_id);
    if (!op.images.image) {
      const p = await this.project(i.project_id);
      if (!p.deployment_enabled) {
        await this.enableDeployment(op, i.project_id);
        return this.view(op);
      }
      if (await this.settling(op, i.desk_id)) return this.view(op);
      const body = {
        name: imageName(i.name, await this.images(i.project_id), false),
        dockerfile: i.dockerfile,
        ...(i.ephemeral_build_disk_size_gb === undefined
          ? {}
          : { ephemeral_build_disk_size_gb: i.ephemeral_build_disk_size_gb }),
      };
      await this.mutate(
        op,
        "POST",
        `/desks/${e(i.desk_id)}/images`,
        body,
        (d) => {
          op.images.image = d.id;
          op.status = "building";
        },
      );
      return this.view(op);
    }
    const image = (await this.images(i.project_id, i.desk_id)).find(
      (x) => x.id === op.images.image,
    );
    // A job whose result was read before a crash: its image may be gone already.
    if (op.kind === "job" && op.job) {
      await this.finishJob(op, image ?? { id: op.images.image }, op.job.built);
      await this.store.save(op);
      return this.view(op);
    }
    if (image) this.followLogs(op, [image]);
    op.status = image?.build_status === "done" ? "built" : "building";
    if (image?.build_status === "error") {
      const next = await this.buildError(op, "image", image, i);
      if (next === "fail")
        if (op.kind === "job") await this.finishJob(op, image, false);
        else
          await this.buildFailed(op, "image", image, i.desk_id, i.dockerfile);
    } else if (op.errorSeen) delete op.errorSeen.image;
    if (op.kind === "job" && image?.build_status === "done")
      await this.finishJob(op, image, true);
    await this.store.save(op);
    return this.view(op);
  }
  /**
   * A job's build ended: its result is what its log says (marked lines, exit code). Its image
   * was only the vehicle, so it is deleted unless the agent asked to keep it. The result is
   * saved before the delete, so a run that crashed in between finishes from it.
   */
  private async finishJob(op: Operation, image: any, built: boolean) {
    if (!op.job) {
      const log = await this.logs?.settle(image.id, "build");
      const lines = log?.lines ?? [];
      op.job = {
        ...jobResult(lines, built),
        built,
        image_deleted: false,
        log_coverage: !log
          ? "none"
          : log.complete
            ? "complete"
            : log.state === "live"
              ? "live"
              : "partial",
        log_tail: lines.slice(-20),
      };
      if (!built)
        await this.buildFailed(
          op,
          "image",
          image,
          op.input.desk_id,
          op.input.dockerfile,
        );
      await this.store.save(op);
    }
    const job = op.job;
    if (!op.input.keep_image && !job.image_deleted)
      try {
        await this.mutate(
          op,
          "DELETE",
          `/images/${e(image.id)}`,
          undefined,
          () => (job.image_deleted = true),
        );
      } catch (err) {
        // Best effort: a job's result does not depend on its image being gone.
        delete op.pending;
        if (!(err instanceof ToolError) || err.code === "needs_key") throw err;
        if (
          err.status === 404 ||
          (err.status === 421 && /not found/i.test(err.reason ?? ""))
        )
          job.image_deleted = true;
      }
    if (job.exit_code === 0) {
      op.status = "succeeded";
      delete op.failure;
      op.message = `Job finished: exit code 0${job.exit_from === "job" ? " (JOB-EXIT)" : ""}.`;
      return;
    }
    op.status = "failed";
    if (job.built)
      op.message = `Job finished: exit code ${job.exit_code} (JOB-EXIT). The build itself succeeded.`;
    else {
      // The build-failure advice (repeat with deployment_id) is for deployments, not jobs.
      const f = op.failure;
      const known =
        f?.cause && f.cause !== "unknown" ? ` Cause: ${f.cause_reason}.` : "";
      op.message =
        job.exit_code === null
          ? `Job failed: the build stopped before the job reported an exit code.${known} Fix the Dockerfile, then call run_job again.`
          : `Job failed: a RUN step ended with exit code ${job.exit_code}, which ends the build; its output is in the last log lines.${known}`;
    }
    op.failure = { ...op.failure, stage: "job", image_id: image.id };
  }
  private async advanceLifecycle(op: Operation) {
    const list = await this.appList(op.project_id!);
    const a =
      one(
        list.apps.filter((x) => x.id === op.application_id),
        "Ambiguous application ID.",
      ) ??
      bad("Application does not belong to this project or does not exist.");
    const requested =
      op.input.service_names ?? a.services.map((s: any) => s.name);
    for (const name of requested)
      if (!a.services.some((s: any) => s.name === name))
        bad(`Service ${name} does not exist in this application.`);
    const targets = a.services.filter((s: any) => requested.includes(s.name));
    const done = op.kind === "start" ? op.started : op.stopped;
    if (op.kind === "start") {
      const project = await this.project(op.project_id!);
      op.plan = planOf(project);
      const duration = op.input.run_duration;
      if (duration)
        checkDurations(
          op.plan,
          targets.map((s: any) => ({
            name: s.name,
            run_duration: duration,
            current: s.run_duration,
          })),
        );
      // Before the first start: is there room under the owner's limit for all of them?
      const needed = targets
        .filter(
          (s: any) =>
            !done.includes(s.id) && !["running", "starting"].includes(s.status),
        )
        .map((s: any) => s.name);
      if (
        list.running &&
        !done.length &&
        needed.length &&
        list.running.running + needed.length > list.running.limit
      )
        return this.holdForLimit(op, project, list.running, needed);
      delete op.limit;
      // The run time first: a running service keeps running, its stop time is recounted.
      if (duration)
        for (const s of targets) {
          if (op.applied.includes(s.id)) continue;
          if (s.run_duration === duration) {
            op.applied.push(s.id);
            continue;
          }
          op.action = { stage: "configure", service: s.name };
          await this.mutate(
            op,
            "PATCH",
            `/applications/${e(a.id)}/services/${e(s.id)}`,
            { run_duration: duration },
            () => {
              op.applied.push(s.id);
              op.status = "applying";
            },
          );
          return this.view(op);
        }
    }
    for (const s of targets) {
      if (done.includes(s.id)) continue;
      if (
        (op.kind === "start" && s.status === "stopping") ||
        (op.kind === "stop" && s.status === "starting")
      ) {
        // Constructor refuses both until the service settles.
        op.status = "waiting";
        await this.store.save(op);
        return this.view(op);
      }
      if (
        (op.kind === "stop" && ["stopped", "stopping"].includes(s.status)) ||
        (op.kind === "start" && ["running", "starting"].includes(s.status))
      ) {
        done.push(s.id);
        continue;
      }
      op.action = { stage: op.kind, service: s.name };
      await this.mutate(
        op,
        "POST",
        `/services/${e(s.id)}/${op.kind}`,
        undefined,
        () => {
          done.push(s.id);
          // A stop is finished when Constructor reports the services stopped (checked below).
          op.status =
            done.length === requested.length && op.kind === "start"
              ? "started"
              : "applying";
        },
      );
      return this.view(op);
    }
    if (op.kind === "stop") {
      const still = targets.filter((s: any) => s.status !== "stopped");
      const list = still.map((s: any) => `${s.name} (${s.status})`).join(", ");
      if (
        still.length &&
        Date.now() - Date.parse(op.created_at) < STOP_WAIT_MS
      ) {
        op.status = "stopping";
        op.message = `Stop requested; Constructor still reports ${list}.`;
        await this.store.save(op);
        return this.view(op);
      }
      op.message = still.length
        ? `Stop requested ${Math.round(STOP_WAIT_MS / 60000)} min ago, but Constructor still reports ${list}.`
        : undefined;
    }
    op.status = op.kind === "start" ? "started" : "stopped";
    await this.store.save(op);
    return this.view(op);
  }
  private async advanceApp(op: Operation): Promise<any> {
    const input = op.input;
    // A new project is created before the operation (createProject), so one is always set.
    if (!op.project_id)
      bad(
        "No project: pass desk_url or project_id, or project_name to create a new project.",
      );
    const project = await this.project(op.project_id);
    if (project.status && project.status !== "active")
      throw new ToolError(
        "not_ready",
        "Project is not active yet; retry later.",
      );
    const { apps: applications, running } = await this.appList(op.project_id);
    let app = op.application_id
      ? one(
          applications.filter((a) => a.id === op.application_id),
          "Ambiguous application ID.",
        )
      : undefined;
    if (op.application_id && !app)
      bad("Application does not belong to this project or does not exist.");
    if (!app && applications.some((a) => a.name === input.application_name))
      bad(
        "Application name already exists. Use update_app with its application ID.",
      );
    op.plan = planOf(project);
    // update_app with run_duration and no services: the run time of the whole application.
    if (!input.services) return this.advanceRunTime(op, app);
    const services: ServiceInput[] = ordered(
      input.services,
      app?.services ?? [],
    );
    const [images, hardware] = await Promise.all([
      this.images(op.project_id),
      this.rows(this.root(op.project_id) + "/hardware-configurations"),
    ]);
    const existing = (s: ServiceInput) => {
      const old = s.service_id
        ? (app?.services ?? []).find((x: any) => x.id === s.service_id)
        : one(
            (app?.services ?? []).filter((x: any) => x.name === s.name),
            "Service name is ambiguous; provide service_id.",
          );
      if (s.service_id && !old)
        bad("service_id does not belong to this application.");
      if (
        old &&
        old.name !== s.name &&
        (app?.services ?? []).some(
          (x: any) => x.name === s.name && x.id !== old.id,
        )
      )
        bad("Service name is already used.");
      return old;
    };
    // A trial owner can choose only the options marked for trial.
    const choices =
      op.plan === "trial"
        ? hardware.filter((h) => h.available_for_trial !== false)
        : hardware;
    const projectDefault = choices.find(
      (h) => h.id === project.default_hardware_configuration_id && usable(h),
    );
    /** Requested minimums pick the smallest fitting option; otherwise keep the current, or use the project's default, or the smallest. */
    const hardwareFor = (s: ServiceInput, old: any) => {
      if (!s.hardware)
        return (
          old?.hardware_configuration_id ??
          projectDefault?.id ??
          fitting(choices, {})?.id
        );
      const hw = fitting(choices, s.hardware);
      if (!hw)
        bad(
          `No available hardware meets ${JSON.stringify(s.hardware)} for ${s.name}${op.plan === "trial" ? " on a trial account" : ""}. Options: ${JSON.stringify(hardwareOptions(choices))}.`,
        );
      return hw.id;
    };
    /** Only the run time of an existing service changes: no restart, no rebuild. */
    const runTimeOnly = (s: ServiceInput, old: any) =>
      !!old &&
      !!(s.run_duration ?? input.run_duration) &&
      Object.keys(s).every((k) =>
        ["name", "service_id", "run_duration"].includes(k),
      );
    const resolvedIds = new Set<string>();
    for (const s of services) {
      const old = existing(s);
      if (old && resolvedIds.has(old.id))
        bad(
          "Each existing service can be targeted only once, whether selected by name or ID.",
        );
      if (old) resolvedIds.add(old.id);
      if (!old && !s.image_id && !s.build)
        bad(`New service ${s.name} requires image_id or build.`);
      if (s.image_id) {
        const im = images.find((x) => x.id === s.image_id);
        if (!DeploymentEngine.usable(im))
          bad(
            `Image for ${s.name} is missing, or not successfully built, in this project.`,
          );
      }
      const hw = hardwareFor(s, old);
      if (!hw || !hardware.some((h) => h.id === hw && !h.removed))
        bad(`No valid hardware configuration for ${s.name}.`);
      if (s.build?.desk_id) await this.desk(op.project_id, s.build.desk_id);
      for (const key of ["ports", "volumes"] as const) {
        for (const item of s[key] ?? []) {
          if (item.id && !old?.[key].some((v: any) => v.id === item.id))
            bad(`Unknown ${key} ID for ${s.name}.`);
        }
      }
    }
    checkDurations(
      op.plan,
      services.map((s) => ({
        name: s.name,
        run_duration: s.run_duration ?? input.run_duration,
        current: existing(s)?.run_duration,
      })),
    );
    // Removing or changing an existing volume wipes its data: ask the user once for the whole list.
    const wiped: string[] = [];
    for (const s of services) {
      const old = existing(s);
      if (!old || s.volumes === undefined) continue;
      for (const v of old.volumes ?? []) {
        const next = s.volumes.find((x) =>
          x.id ? x.id === v.id : x.name === v.name,
        );
        if (!next)
          wiped.push(`${s.name}: ${v.name} (${v.mount_point}) removed`);
        else if (
          next.name !== v.name ||
          next.mount_point !== v.mount_point ||
          next.size_gb !== v.size_gb
        )
          wiped.push(`${s.name}: ${v.name} (${v.mount_point}) changed`);
      }
    }
    if (wiped.length && !input.confirm_volume_wipe) {
      op.status = "confirm_required";
      op.volumes_to_wipe = wiped;
      op.message = `These volumes would lose all their data: ${wiped.join("; ")}. Nothing was changed. Ask the user once; after approval repeat the same call with confirm_volume_wipe=true.`;
      await this.store.save(op);
      return this.view(op);
    }
    // Before building: is there room under the owner's running-services limit for every
    // service this deployment starts? Checked until it first changes a service.
    if (
      running &&
      !op.applied.length &&
      !op.stopped.length &&
      !op.started.length
    ) {
      const needed = services
        .filter((s) => {
          const old = existing(s);
          return (
            !runTimeOnly(s, old) &&
            !(old && ["running", "starting"].includes(old.status))
          );
        })
        .map((s) => s.name);
      if (needed.length && running.running + needed.length > running.limit)
        return this.holdForLimit(op, project, running, needed);
    }
    delete op.limit;
    if (!project.deployment_enabled) {
      await this.enableDeployment(op, op.project_id);
      return this.view(op);
    }
    const builds = services.filter((s) => s.build);
    for (const s of builds) {
      if (op.desks[s.name]) continue;
      if (s.build!.desk_id) {
        op.desks[s.name] = s.build!.desk_id;
        continue;
      }
      const desks = await this.rows(this.root(op.project_id) + "/desks");
      // One shared upload disk for all sources without an explicit disk.
      const shared = Object.entries(op.desks).find(
        ([name]) => !services.find((s) => s.name === name)?.build?.desk_id,
      )?.[1];
      const chosen = shared ?? (desks.length === 1 ? desks[0].id : undefined);
      if (chosen) {
        op.desks[s.name] = chosen;
        continue;
      }
      await this.mutate(
        op,
        "POST",
        this.root(op.project_id) + "/desks",
        {
          name: `${input.application_name ?? app?.name ?? "application"}-source`,
        },
        (d) => {
          op.desks[s.name] = d.id;
          op.status = "preparing";
        },
      );
      return this.view(op);
    }
    if (builds.length && !input.files_uploaded) {
      op.status = "needs_upload";
      op.message =
        "Upload the source files and Dockerfiles to the listed disks with sync_files, then call get_deployment with files_uploaded=true.";
      await this.store.save(op);
      return this.view(op);
    }
    for (const s of builds) {
      const deskId = op.desks[s.name];
      await this.desk(op.project_id, deskId);
      if (op.images[s.name]) continue;
      if (await this.settling(op, deskId)) return this.view(op);
      const b = s.build!;
      const body = {
        name: imageName(b.name ?? s.name, images, !b.name),
        dockerfile: b.dockerfile!,
        ...(b.ephemeral_build_disk_size_gb === undefined
          ? {}
          : { ephemeral_build_disk_size_gb: b.ephemeral_build_disk_size_gb }),
      };
      await this.mutate(
        op,
        "POST",
        `/desks/${e(deskId)}/images`,
        body,
        (im) => {
          op.images[s.name] = im.id;
          op.status = "building";
        },
      );
      return this.view(op);
    }
    this.followLogs(op, images);
    for (const s of builds) {
      const im = images.find((x) => x.id === op.images[s.name]);
      if (im?.build_status === "error") {
        const source = {
          desk_id: op.desks[s.name],
          dockerfile: s.build!.dockerfile!,
          local_path: s.build!.local_path,
          remote_path: s.build!.remote_path,
        };
        const next = await this.buildError(op, s.name, im, source);
        op.status = "building";
        if (next === "fail")
          await this.buildFailed(
            op,
            s.name,
            im,
            source.desk_id,
            source.dockerfile,
            s.name,
          );
        await this.store.save(op);
        return this.view(op);
      }
      if (op.errorSeen) delete op.errorSeen[s.name];
      if (im?.build_status !== "done") {
        op.status = "building";
        await this.store.save(op);
        return this.view(op);
      }
    }
    if (!app) {
      await this.mutate(
        op,
        "POST",
        this.root(op.project_id) + "/applications",
        { name: input.application_name },
        (a) => {
          op.application_id = a.id;
          op.status = "configuring";
        },
      );
      return this.view(op);
    }
    for (const s of services) {
      let old = existing(s);
      if (old) op.services[s.name] = old.id;
      const serviceId = op.services[s.name] ?? old?.id;
      if (runTimeOnly(s, old)) {
        if (op.applied.includes(s.name)) continue;
        await this.mutate(
          op,
          "PATCH",
          `/applications/${e(app.id)}/services/${e(old.id)}`,
          { run_duration: s.run_duration ?? input.run_duration },
          () => {
            op.applied.push(s.name);
            op.status = "configuring";
          },
        );
        return this.view(op);
      }
      if (!op.applied.includes(s.name)) {
        // Constructor stops a starting service only once it runs or fails.
        if (old && old.status === "starting" && !op.stopped.includes(old.id)) {
          op.status = "waiting";
          op.message = `Waiting for ${s.name} to finish starting before it is updated (Constructor stops a service only once it runs or fails).`;
          await this.store.save(op);
          return this.view(op);
        }
        if (old && old.status === "running" && !op.stopped.includes(old.id)) {
          await this.mutate(
            op,
            "POST",
            `/services/${e(old.id)}/stop`,
            undefined,
            () => {
              op.stopped.push(old.id);
              op.status = "configuring";
            },
          );
          return this.view(op);
        }
        if (old && old.status === "stopping") {
          op.status = "waiting";
          await this.store.save(op);
          return this.view(op);
        }
        const body = this.serviceBody(
          s,
          old,
          op,
          hardwareFor(s, old),
          app.services,
        );
        const path = old
          ? `/applications/${e(app.id)}/services/${e(old.id)}`
          : `/applications/${e(app.id)}/services`;
        await this.mutate(op, old ? "PATCH" : "POST", path, body, (d) => {
          op.services[s.name] = old?.id ?? d.id;
          op.applied.push(s.name);
          op.status = "configuring";
        });
        return this.view(op);
      }
      if (!op.started.includes(s.name)) {
        if (!serviceId) bad("Service ID missing from checkpoint.");
        await this.mutate(
          op,
          "POST",
          `/services/${e(serviceId)}/start`,
          undefined,
          () => {
            op.started.push(s.name);
            op.status = "starting";
          },
        );
        // A restarted container starts with an empty log: follow from the start.
        this.logs?.follow(serviceId, "service");
        return this.view(op);
      }
    }
    // Only run times changed: nothing was restarted.
    if (!services.some((s) => op.started.includes(s.name))) {
      op.status = "updated";
      op.message = `Run time set: ${services.map((s) => `${s.name} ${s.run_duration ?? input.run_duration}`).join(", ")}. Nothing was rebuilt or restarted; a running service keeps running and stops when the new run time, counted from its last start, ends.`;
      await this.store.save(op);
      return this.view(op);
    }
    if (!(await this.ready(op, app.id))) {
      op.status = "verifying";
      await this.store.save(op);
      return this.view(op);
    }
    op.status = "started";
    await this.store.save(op);
    return this.view(op);
  }
  /** update_app with run_duration and no services: one request for the whole application. */
  private async advanceRunTime(op: Operation, app: any) {
    const value = op.input.run_duration;
    checkDurations(
      op.plan,
      (app.services ?? []).map((s: any) => ({
        name: s.name,
        run_duration: value,
        current: s.run_duration,
      })),
    );
    if (!op.applied.includes("*")) {
      await this.mutate(
        op,
        "PATCH",
        `/applications/${e(app.id)}/services`,
        { run_duration: value },
        () => {
          op.applied.push("*");
          op.status = "configuring";
        },
      );
      return this.view(op);
    }
    op.status = "updated";
    op.message = `Run time of every service of ${app.name ?? app.id} set to ${value}. Nothing was rebuilt or restarted; ${value === "unlimited" ? "running services now run until stopped" : `a running service stops ${value} after its last start`}.`;
    await this.store.save(op);
    return this.view(op);
  }
  private serviceBody(
    s: ServiceInput,
    old: any,
    op: Operation,
    hardwareId?: string,
    existingServices: any[] = [],
  ) {
    const ports =
      s.ports === undefined
        ? (old?.ports ?? [])
        : s.ports.map((p) => ({
            ...p,
            ...(!p.id && old?.ports.find((v: any) => v.number === p.number)
              ? { id: old.ports.find((v: any) => v.number === p.number).id }
              : {}),
          }));
    const volumes =
      s.volumes === undefined
        ? (old?.volumes ?? [])
        : s.volumes.map((v) => ({
            ...v,
            ...(!v.id && old?.volumes.find((x: any) => x.name === v.name)
              ? { id: old.volumes.find((x: any) => x.name === v.name).id }
              : {}),
          }));
    const env = new Map<string, any>(
      (old?.environment_variables ?? []).map((v: any) => [v.name, v]),
    );
    for (const [name, raw] of Object.entries(s.environment_variables ?? {})) {
      let value: string;
      if (typeof raw === "string") value = raw;
      else if (raw.exposure === "public") {
        const target =
          existingServices.find((s) => s.id === op.services[raw.service]) ??
          existingServices.find((s) => s.name === raw.service);
        if (!target) bad(`Public service ${raw.service} has not been created.`);
        value = target.link ?? `https://${target.id}.constructor.pro`;
      } else
        value = `${raw.scheme ? raw.scheme + "://" : ""}${internal(op.project_id!, op.application_id!, raw.service, raw.port!)}`;
      env.set(name, {
        ...(env.get(name)?.id ? { id: env.get(name).id } : {}),
        name,
        value,
      });
    }
    // Left out, a new service gets Constructor's default and an existing one keeps its own.
    const runDuration = s.run_duration ?? op.input.run_duration;
    return {
      name: s.name,
      image_id: op.images[s.name] ?? s.image_id ?? old?.image_id,
      hardware_configuration_id: hardwareId,
      ports,
      volumes,
      environment_variables: [...env.values()],
      ...(runDuration ? { run_duration: runDuration } : {}),
    };
  }
  /** readiness: http_ok / not_responding / no_public_url once checked, else unverified. */
  readinessView(op: Operation) {
    const checks = op.readiness?.checks ?? {};
    const names = Object.keys(checks);
    if (op.status !== "started" || !op.readiness)
      return {
        readiness: "unverified",
        message: op.message ?? (op.status === "started" ? NOTICE : undefined),
      };
    const failing = names.filter((n) => !checks[n].ok);
    const readiness = !names.length
      ? "no_public_url"
      : failing.length
        ? "not_responding"
        : "http_ok";
    return {
      readiness,
      readiness_checks: names.length ? checks : undefined,
      message:
        op.message ??
        (readiness === "http_ok"
          ? `Started; the public URL answers (${names.map((n) => `${n} ${checks[n].url}: HTTP ${checks[n].status}`).join(", ")}).`
          : readiness === "no_public_url"
            ? "Started. No public port, so readiness was not checked over HTTP."
            : `Started, but ${failing.map((n) => `${n} (${checks[n].url}: ${checks[n].status === null ? "no answer" : `HTTP ${checks[n].status}`})`).join(", ")} is not answering yet after ${this.api.config.readinessSeconds ?? 120} s; a slow start may still answer, so check the URL again before calling it broken. ${op.readiness.oom?.length ? `${op.readiness.oom.join(", ")} ran out of memory: set hardware.ram_gb higher (guide hardware). ` : ""}${silentHint(op.readiness.silent)}`),
    };
  }
  /**
   * The builds of this operation: each service's current image with its status, name and
   * age, plus what the kept build log shows (coverage, steps with their durations, the step
   * running now). Constructor reports only build_status; the rest comes from the log stamps.
   */
  private async buildViews(op: Operation, all: any[]) {
    const views = [];
    for (const [service, id] of Object.entries(op.images)) {
      const im = all.find((x) => x.id === id);
      const log = await this.logs
        ?.peek(id, "build", 2000)
        .catch(() => undefined);
      const lines = log?.lines ?? [];
      const st = steps(lines);
      views.push({
        service,
        id,
        name: im?.name,
        build_status: im?.build_status ?? "unknown",
        ...(im?.created_at ? { requested_at: im.created_at } : {}),
        log: {
          coverage: !log
            ? "none"
            : log.complete
              ? "complete"
              : log.state === "live"
                ? "live"
                : "partial",
          lines_kept: lines.length,
          ...(log?.last_received_at
            ? { last_line_at: log.last_received_at }
            : {}),
          ...(st.length ? { steps: st } : {}),
        },
      });
    }
    return views;
  }
  private async view(op: Operation, cache = true): Promise<any> {
    let services: any[] = [];
    let images: any[] = [];
    try {
      if (op.project_id && Object.keys(op.images).length)
        images = await this.buildViews(op, await this.images(op.project_id));
      if (op.application_id && op.project_id) {
        const a = await this.app(op.project_id, op.application_id);
        services = a.services.map((s: any) => {
          const v = this.observed(
            publicService(s, op.project_id!, op.application_id!),
          );
          const failed = op.failure?.service === s.name;
          const attempted =
            (failed && op.failure?.image_id) || op.images[s.name];
          // Whether the service runs what this operation built: never assume it does.
          return attempted
            ? {
                ...v,
                attempted_image_id: attempted,
                runs_attempted_image: v.image_id === attempted,
              }
            : v;
        });
      }
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
    }
    const end = terminal.has(op.status)
      ? Date.parse(op.updated_at)
      : Date.now();
    const result = {
      deployment_id: op.id,
      operation: op.kind,
      status: op.status,
      project_id: op.project_id,
      application_id: op.application_id,
      application_name: op.input?.application_name,
      created_at: op.created_at,
      elapsed_seconds: Math.max(
        0,
        Math.round((end - Date.parse(op.created_at)) / 1000),
      ),
      images,
      services,
      failure: op.failure,
      build_retried: op.retried,
      ...(op.attempts ? { build_attempts: op.attempts } : {}),
      replaced: op.replaced,
      volumes_to_wipe: op.volumes_to_wipe,
      ...(!["build", "job", "stop"].includes(op.kind)
        ? { run_time: runTimeView(op.plan) }
        : {}),
      ...(op.job ? { job: op.job } : {}),
      ...(op.status === "running_limit" && op.limit
        ? { running_limit: { ...op.limit, options: limitOptions(op) } }
        : {}),
      ...this.readinessView(op),
      ...(op.status === "needs_upload"
        ? {
            upload_targets: Object.entries(op.desks).map(
              ([service, desk_id]) => ({
                service,
                desk_id,
                dockerfile: op.input.services.find(
                  (s: ServiceInput) => s.name === service,
                )?.build?.dockerfile,
                project_url: `${this.api.config.baseUrl}/research/projects/${op.project_id}`,
              }),
            ),
          }
        : {}),
      next_action: nextAction(op.status, {
        final: terminal.has(op.status),
        job: op.kind === "job",
      }),
    };
    if (cache) {
      op.result = result;
      await this.store.save(op);
    }
    return result;
  }
}

/**
 * Docker Hub references in the short form Constructor accepts: docker.io/library/nginx:1.27
 * is refused (HYP-3189), nginx:1.27 works. Other registries are left as given.
 */
export function shortReference(reference: string) {
  const r = reference.trim();
  const m =
    /^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\/(.+)$/i.exec(r);
  return m ? m[1].replace(/^library\/(?=[^/]+$)/, "") : r;
}
/** True when the reference pins a tag or digest; without one it means latest, which moves. */
export function hasTag(reference: string) {
  return reference.includes("@") || reference.split("/").at(-1)!.includes(":");
}
/** Image name for a reference (Constructor allows 30 characters): repository and tag. */
export function externalName(reference: string) {
  const name = reference
    .split("/")
    .at(-1)!
    .split("@")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 30)
    .replace(/^-+|-+$/g, "");
  return name || "image";
}
/** Constructor's refusal reason as one short line, never anything that looks like a key. */
function cleanReason(reason?: string) {
  if (!reason) return undefined;
  const line = reason
    .replace(/rk-[A-Za-z0-9_-]+/g, "rk-…")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300)
    .replace(/[.\s]+$/, "");
  return line || undefined;
}
