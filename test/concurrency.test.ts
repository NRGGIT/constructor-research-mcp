import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { platform, finish, P, D, I } from "./platform.js";
import { PlatformApi } from "../src/api.js";
import { StateStore } from "../src/store.js";
import { DeploymentEngine } from "../src/deployment.js";
import { DeploymentRuntime } from "../src/runtime.js";
import { FileManager, OWNER_MARK } from "../src/files.js";
import { deployment } from "../src/text.js";

// Six agents deployed in parallel through one state directory (15-16 Dec 2026): 91 calls were
// refused as busy by the single machine-wide lock, paused runs could not be cancelled and
// started later on their own, and repeat uploads asked again for the MCP's own files.

const web = (name = "web") => ({
  name,
  image_id: I,
  ports: [{ number: 5000, expose_to_internet: true }],
});

test("two processes: one deployment's step does not block another deployment or a read of it", async () => {
  const f = await platform();
  // Process A, whose step on deployment X is slow (Constructor answers after 1.5 s).
  const apiA = new PlatformApi(f.config);
  const engineA = new DeploymentEngine(apiA, new StateStore(f.config));
  engineA.probeUrl = f.engine.probeUrl;
  try {
    // Deployment X: a build that is still running.
    f.db.dav.set("web", null);
    f.db.dav.set("web/Dockerfile", Buffer.from("FROM node:22\nEXPOSE 5000\n"));
    const x = await f.engine.buildImage({
      project_id: P,
      desk_id: D,
      dockerfile: "/web/Dockerfile",
      name: "web",
    });
    let slow = false;
    const request = apiA.request.bind(apiA);
    apiA.request = (async (...args: Parameters<typeof request>) => {
      if (slow && args[1] === "/auth/session")
        await new Promise((r) => setTimeout(r, 1500));
      return request(...args);
    }) as typeof apiA.request;
    slow = true;
    const stepA = engineA.get({
      deployment_id: x.deployment_id,
      resume: true,
      wait_seconds: 0,
    });
    await new Promise((r) => setTimeout(r, 200));
    // Process B (the shared fake engine): a new deployment and a read of X, both at once.
    const begun = Date.now();
    const y = await finish(
      f.engine,
      await f.engine.deploy({
        project_id: P,
        application_name: "y",
        services: [web()],
      }),
    );
    assert.equal(y.status, "started");
    const seen = await f.engine.get({
      deployment_id: x.deployment_id,
      resume: true,
      wait_seconds: 0,
    });
    assert.equal(seen.deployment_id, x.deployment_id);
    assert.ok(Date.now() - begun < 1200, `${Date.now() - begun} ms`);
    await stepA;
  } finally {
    await f.close();
  }
});

test("stop_app with a deployment_id cancels a deployment waiting for a place; nothing starts it later", async () => {
  const f = await platform();
  const mcp = new DeploymentRuntime(f.engine, 20);
  try {
    f.db.runningLimit = 0;
    const r = await mcp.deploy({
      project_id: P,
      application_name: "obsolete",
      services: [web()],
      wait_seconds: 1,
    });
    assert.equal(r.status, "running_limit");
    const stop = await mcp.lifecycle("stop", {
      deployment_id: r.deployment_id,
      wait_seconds: 1,
    });
    assert.equal(stop.status, "cancelled");
    assert.match(stop.message, /Cancelled with stop_app/);
    // A place frees up: checking it, or a new MCP process starting, does not resume it.
    f.db.runningLimit = 10;
    await new DeploymentRuntime(f.engine, 20).recover();
    const later = await mcp.get({
      deployment_id: r.deployment_id,
      wait_seconds: 1,
    });
    assert.equal(later.status, "cancelled");
    assert.equal(f.db.applications.length, 0);
    await assert.rejects(
      () =>
        f.engine.deploy({
          deployment_id: r.deployment_id,
          services: [web()],
        }),
      /cancelled/,
    );
  } finally {
    await mcp.close();
    await f.close();
  }
});

test("a new MCP process does not resume another session's paused deployment", async () => {
  const f = await platform();
  try {
    f.db.runningLimit = 0;
    const r = await f.engine.deploy({
      project_id: P,
      application_name: "theirs",
      services: [web()],
    });
    assert.equal(r.status, "running_limit");
    f.db.runningLimit = 10;
    const other = new DeploymentRuntime(f.engine, 20);
    await other.recover();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await other.close();
    assert.equal(
      (await f.engine.store.load(r.deployment_id))!.status,
      "running_limit",
    );
    assert.equal(f.db.applications.length, 0);
  } finally {
    await f.close();
  }
});

test("stopping a deployment that is still building cancels it before any service starts", async () => {
  const f = await platform();
  const mcp = new DeploymentRuntime(f.engine, 20);
  try {
    f.db.dav.set("web", null);
    f.db.dav.set("web/Dockerfile", Buffer.from("FROM node:22\nEXPOSE 5000\n"));
    f.db.buildStatus = "in_progress";
    const r = await mcp.deploy({
      project_id: P,
      application_name: "slow",
      files_uploaded: true,
      services: [
        {
          name: "web",
          build: { desk_id: D, dockerfile: "/web/Dockerfile" },
          ports: [{ number: 5000, expose_to_internet: true }],
        },
      ],
      wait_seconds: 1,
    });
    assert.equal(r.status, "building");
    const stop = await mcp.lifecycle("stop", {
      deployment_id: r.deployment_id,
      wait_seconds: 1,
    });
    assert.match(
      stop.message ?? "",
      new RegExp(`Cancelled deployment ${r.deployment_id}|Cancelled with`),
    );
    f.db.buildStatus = "done";
    const later = await mcp.get({
      deployment_id: r.deployment_id,
      wait_seconds: 1,
    });
    assert.equal(later.status, "cancelled");
    assert.ok(
      f.db.applications.every((a: any) =>
        a.services.every((s: any) => s.status !== "running"),
      ),
    );
  } finally {
    await mcp.close();
    await f.close();
  }
});

test("a deployment's own build folder is replaced without asking; other folders still ask", async () => {
  const f = await platform();
  const files = new FileManager(f.api, f.engine);
  try {
    const src = join(f.dir, "tests");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "Dockerfile"), "FROM node:22\nEXPOSE 8080\n");
    await writeFile(join(src, "spec.js"), "one");
    const input = {
      project_id: P,
      desk_id: D,
      local_path: src,
      remote_path: "runs/tests",
    };
    const first = await files.sync(input, { owned: true });
    assert.equal(first.status, "synced");
    assert.ok(f.db.dav.has(`runs/tests/${OWNER_MARK}`));
    await writeFile(join(src, "spec.js"), "two!");
    // A deployment from the same local folder: replaced, no question.
    const again = await files.sync(input, { owned: true });
    assert.equal(again.status, "synced");
    assert.equal(f.db.dav.get("runs/tests/spec.js")!.toString(), "two!");
    // sync_files (not a deployment) still asks before replacing.
    await writeFile(join(src, "spec.js"), "three");
    assert.equal((await files.sync(input)).status, "confirm_required");
    // Another local folder into the same disk folder is not the owner: it asks.
    const other = join(f.dir, "other");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "spec.js"), "theirs");
    assert.equal(
      (await files.sync({ ...input, local_path: other }, { owned: true }))
        .status,
      "confirm_required",
    );
    // A folder that existed before: asks once; after the user's yes it is the MCP's.
    f.db.dav.set("old", null);
    f.db.dav.set("old/spec.js", Buffer.from("user"));
    const old = { ...input, remote_path: "old" };
    assert.equal(
      (await files.sync(old, { owned: true })).status,
      "confirm_required",
    );
    assert.equal(
      (await files.sync({ ...old, confirm: true }, { owned: true })).status,
      "synced",
    );
    await writeFile(join(src, "spec.js"), "four");
    assert.equal((await files.sync(old, { owned: true })).status, "synced");
  } finally {
    await f.close();
  }
});

test("a file the MCP itself wrote earlier is not someone else's", async () => {
  const f = await platform();
  const files: any = new FileManager(f.api, f.engine);
  try {
    const src = join(f.dir, "one");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "a.txt"), "mine");
    const local = {
      rel: "a.txt",
      abs: join(src, "a.txt"),
      size: 4,
      sha256: "",
    };
    // It landed after all (the move answered late): counted as uploaded.
    f.db.dav.set(".rolos-temp", null);
    f.db.dav.set("a.txt", Buffer.from("mine"));
    assert.equal(await files.upload(D, local, "a.txt", false), "uploaded");
    // A half-written copy from an earlier attempt of this process: replaced.
    f.db.dav.set("b.txt", Buffer.from("mi"));
    files.unfinished.add(`${D}|b.txt`);
    assert.equal(await files.upload(D, local, "b.txt", false), "uploaded");
    assert.equal(f.db.dav.get("b.txt")!.toString(), "mine");
    // Anyone else's file stays.
    f.db.dav.set("c.txt", Buffer.from("user"));
    assert.match(await files.upload(D, local, "c.txt", false), /someone else/);
    assert.equal(f.db.dav.get("c.txt")!.toString(), "user");
  } finally {
    await f.close();
  }
});

test("a quiet live build log says so, and that the MCP reconnects", () => {
  const text = deployment({
    deployment_id: "7caee2fa-a0a0-4ee8-87a5-e68bb9520f21",
    operation: "deploy",
    status: "building",
    execution: "background",
    images: [
      {
        service: "web",
        name: "web-1",
        id: "img1",
        build_status: "in_progress",
        log: {
          coverage: "live",
          lines_kept: 3,
          last_line_at: new Date(Date.now() - 5 * 60000).toISOString(),
        },
      },
    ],
  });
  assert.match(text, /no new line for 5m \d+s: a long step may print nothing/);
});
