import { setTimeout as delay } from "node:timers/promises";
import { DeploymentEngine, terminal } from "./deployment.js";
import { nextAction } from "./guide.js";
import { ToolError } from "./api.js";
import { waitCommand } from "./config.js";
import {
  buildInput,
  jobInput,
  deployInput,
  updateInput,
  lifecycleInput,
  getInput,
} from "./schemas.js";

/** Waiting for the user: a key, an upload, or a free place under the running-services limit. */
export const paused = new Set(["needs_key", "needs_upload", "running_limit"]);
/** Tells the agent which unfinished deployments a new one ended, and what they changed that it does not. */
function replacedNote(
  replaced?: { deployment_id: string; services_not_included: string[] }[],
) {
  if (!replaced?.length) return undefined;
  const dropped = [
    ...new Set(replaced.flatMap((r) => r.services_not_included)),
  ];
  return `Replaced unfinished deployment ${replaced.map((r) => r.deployment_id).join(", ")} of this application${
    dropped.length
      ? `; its changes to ${dropped.join(", ")} are not applied (repeat update_app including them if they should still change)`
      : ""
  }.`;
}
interface Running {
  controller: AbortController;
  task: Promise<void>;
}

/** Owns execution. The agent submits intent and observes results, never engine steps. */
export class DeploymentRuntime {
  private active = new Map<string, Running>();
  private closed = false;
  constructor(
    readonly engine: DeploymentEngine,
    private readonly pollMilliseconds = 5000,
  ) {}

  /**
   * After a start, carries on the deployments a closed process left mid-way, from the last two
   * hours. Paused ones (waiting for a key, an upload or a free place) stay paused: they may
   * belong to another session, and continue only when someone checks them by ID.
   */
  async recover() {
    const since = Date.now() - 2 * 60 * 60 * 1000;
    for (const id of await this.engine.store.ids()) {
      try {
        const op = await this.engine.store.load(id);
        if (
          op &&
          !terminal.has(op.status) &&
          !paused.has(op.status) &&
          Date.parse(op.updated_at) > since
        )
          this.wake(id);
      } catch {
        /* Corrupt/foreign checkpoints must not prevent MCP startup. */
      }
    }
  }
  async close() {
    this.closed = true;
    for (const job of this.active.values()) job.controller.abort();
    await Promise.allSettled([...this.active.values()].map((j) => j.task));
  }
  async deploy(raw: unknown) {
    const i = deployInput.parse(raw);
    if (i.deployment_id) await this.pause(i.deployment_id);
    return this.execute(() => this.engine.deploy(i), i.wait_seconds);
  }
  async update(raw: unknown) {
    const i = updateInput.parse(raw);
    if (i.deployment_id) await this.pause(i.deployment_id);
    return this.execute(() => this.engine.update(i), i.wait_seconds);
  }
  async buildImage(raw: unknown) {
    const i = buildInput.parse(raw);
    return this.execute(() => this.engine.buildImage(i), i.wait_seconds);
  }
  async job(raw: unknown) {
    const i = jobInput.parse(raw);
    return this.execute(() => this.engine.runJob(i), i.wait_seconds);
  }
  async lifecycle(kind: "start" | "stop", raw: unknown) {
    const i = lifecycleInput.parse(raw);
    // A deployment that is about to be cancelled stops running here first.
    if (kind === "stop" && i.deployment_id) await this.pause(i.deployment_id);
    return this.execute(() => this.engine.lifecycle(kind, i), i.wait_seconds);
  }
  async get(raw: unknown) {
    const i = getInput.parse(raw);
    if (!i.deployment_id)
      return this.engine.api.withBudget(20000, () => this.engine.get(i));
    const start = Date.now();
    if (i.files_uploaded !== undefined) {
      await this.pause(i.deployment_id);
      await this.engine.api.withBudget(15000, () =>
        this.engine.get({ ...i, resume: true }),
      );
    }
    const left = () =>
      Math.max(0, i.wait_seconds * 1000 - (Date.now() - start));
    let op = await this.engine.store.load(i.deployment_id);
    // Paused for the user: check again now (a key saved, a place freed under the limit), and
    // while waiting for a place, keep checking (every two polls) until wait_seconds are up.
    if (
      (op?.status === "needs_key" || op?.status === "running_limit") &&
      i.resume &&
      i.files_uploaded === undefined
    ) {
      for (;;) {
        await this.pause(i.deployment_id);
        try {
          await this.engine.api.withBudget(15000, () =>
            this.engine.get({ ...i, resume: true }),
          );
        } catch (err) {
          if (!(err instanceof ToolError && err.code === "busy")) throw err;
        }
        op = await this.engine.store.load(i.deployment_id);
        if (
          op?.status !== "running_limit" ||
          left() < this.pollMilliseconds * 2 ||
          this.closed
        )
          break;
        await delay(this.pollMilliseconds * 2);
      }
    }
    if (!op) throw new ToolError("invalid_input", "Deployment ID not found.");
    if (i.resume && op.status !== "needs_upload" && !terminal.has(op.status))
      this.wake(i.deployment_id);
    // Observing only: wait for another process to change the status, up to wait_seconds.
    const result = await this.wait(
      i.deployment_id,
      left(),
      i.resume ? undefined : op.status,
    );
    if (["started", "stopped", "built", "updated"].includes(result.status)) {
      try {
        const live = await this.engine.api.withBudget(3000, () =>
          this.engine.observe(i.deployment_id!),
        );
        if (live.services?.length) result.services = live.services;
        if (live.images?.length) result.images = live.images;
      } catch {
        /* Preserve the last known result if a read-only refresh is unavailable. */
      }
    }
    return result;
  }
  private async execute(fn: () => Promise<any>, seconds: number) {
    const start = Date.now();
    const result = await this.engine.api.withBudget(15000, fn);
    if (!terminal.has(result.status) && !paused.has(result.status))
      this.wake(result.deployment_id);
    return this.wait(
      result.deployment_id,
      Math.max(0, seconds * 1000 - (Date.now() - start)),
    );
  }
  private async pause(id: string) {
    const job = this.active.get(id);
    if (job) {
      job.controller.abort();
      await job.task;
    }
  }
  private wake(id: string) {
    if (this.closed || this.active.has(id)) return;
    const job: Running = {
      controller: new AbortController(),
      task: Promise.resolve(),
    };
    this.active.set(id, job);
    job.task = this.run(id, job.controller.signal).finally(() => {
      if (this.active.get(id) === job) this.active.delete(id);
    });
  }
  private async run(id: string, signal: AbortSignal) {
    const deadline = Date.now() + 60 * 60 * 1000;
    while (!signal.aborted && !this.closed) {
      try {
        const before = await this.engine.store.load(id);
        if (!before || terminal.has(before.status)) return;
        await this.engine.store.beat(id);
        if (Date.now() > deadline)
          throw new ToolError(
            "execution_timeout",
            "Deployment execution exceeded one hour. Please check the logs in Constructor.",
          );
        const result = await this.engine.api.withBudget(20000, () =>
          this.engine.get({ deployment_id: id, resume: true, wait_seconds: 0 }),
        );
        if (terminal.has(result.status) || paused.has(result.status)) return;
        const after = await this.engine.store.load(id);
        if (
          ["building", "waiting", "stopping"].includes(result.status) &&
          (after?.revision ?? 0) === (before.revision ?? 0)
        )
          await delay(this.pollMilliseconds, undefined, { signal });
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof ToolError && err.code === "busy") {
          await delay(Math.min(1000, this.pollMilliseconds), undefined, {
            signal,
          }).catch(() => {});
          continue;
        }
        // API failures normally become structured engine results. Persist unexpected local failures too.
        try {
          await this.engine.store.locked(id, async () => {
            const op = await this.engine.store.load(id);
            if (!op) return;
            op.status = op.pending ? "needs_reconciliation" : "failed";
            op.message =
              err instanceof ToolError
                ? `${err.message} Please check the logs in Constructor.`
                : "Deployment execution failed. Please check the logs in Constructor.";
            op.failure = { stage: "execution" };
            await this.engine.store.save(op);
          });
        } catch (writeError) {
          if (writeError instanceof ToolError && writeError.code === "busy") {
            await delay(Math.min(1000, this.pollMilliseconds), undefined, {
              signal,
            }).catch(() => {});
            continue;
          }
        }
        return;
      }
    }
  }
  private async snapshot(id: string) {
    const op = await this.engine.store.load(id);
    if (!op) throw new ToolError("invalid_input", "Deployment ID not found.");
    // Derived from the checkpoint itself: op.result may predate the final step.
    const ready = this.engine.readinessView(op);
    return {
      ...(op.result ??
        (await this.engine.api.withBudget(15000, () =>
          this.engine.observe(id),
        ))),
      deployment_id: op.id,
      operation: op.kind,
      status: op.status,
      project_id: op.project_id,
      application_id: op.application_id,
      created_at: op.created_at,
      elapsed_seconds: Math.max(
        0,
        Math.round(
          ((terminal.has(op.status) || paused.has(op.status)
            ? Date.parse(op.updated_at)
            : Date.now()) -
            Date.parse(op.created_at)) /
            1000,
        ),
      ),
      readiness: ready.readiness,
      readiness_checks: ready.readiness_checks,
      message:
        [
          op.cancelled &&
            `Cancelled deployment ${op.cancelled}: nothing more is built or started for it.`,
          ready.message ?? op.result?.message,
          replacedNote(op.replaced),
        ]
          .filter(Boolean)
          .join(" ") || undefined,
      replaced: op.replaced,
      volumes_to_wipe: op.volumes_to_wipe,
      failure: op.failure,
      ...(op.job ? { job: op.job } : {}),
      updated_at: op.updated_at,
      execution: terminal.has(op.status)
        ? "finished"
        : paused.has(op.status)
          ? "paused"
          : "background",
      next_action: nextAction(op.status, {
        final: terminal.has(op.status),
        job: op.kind === "job",
        wait: waitCommand(this.engine.api.config, [op.id]),
      }),
    };
  }
  /** Until the deployment finishes or pauses; with `from`, until its status is no longer that. */
  private async wait(id: string, milliseconds: number, from?: string) {
    const deadline = Date.now() + milliseconds;
    let result = await this.snapshot(id);
    while (
      !terminal.has(result.status) &&
      (from === undefined
        ? !paused.has(result.status)
        : result.status === from) &&
      Date.now() < deadline &&
      !this.closed
    ) {
      await delay(Math.min(100, deadline - Date.now()));
      result = await this.snapshot(id);
    }
    return result;
  }
}
