import { test } from "node:test";
import assert from "node:assert/strict";
import { platform, finish, P, A, I, H } from "./platform.js";
import { DeploymentRuntime } from "../src/runtime.js";
import { render } from "../src/text.js";
import { waitFor, summary, EXIT } from "../src/wait.js";

const web = {
  name: "web",
  image_id: I,
  ports: [{ number: 5000, expose_to_internet: true }],
};
const api = {
  name: "api",
  image_id: I,
  ports: [{ number: 8000, expose_to_internet: false }],
};
const deploy = (f: any, extra: any = {}) =>
  f.engine
    .deploy({
      project_id: P,
      application_name: "stack",
      services: [web, api],
      ...extra,
    })
    .then((r: any) => finish(f.engine, r));
const services = (f: any) => f.db.applications[0].services as any[];
const byName = (f: any, name: string) =>
  services(f).find((s: any) => s.name === name);
const writes = (f: any) =>
  f.db.mutations.map((m: any) => `${m.method} ${m.path}`) as string[];

test("a deployment tells when each service stops, its run time and what the owner may choose", async () => {
  const f = await platform();
  try {
    const r = await deploy(f, {
      run_duration: "unlimited",
      services: [web, { ...api, run_duration: "2h" }],
    });
    assert.equal(r.status, "started");
    assert.equal(byName(f, "web").run_duration, "unlimited");
    assert.equal(byName(f, "api").run_duration, "2h");
    assert.equal(r.run_time.owner_plan, "paid");
    assert.ok(r.run_time.allowed.includes("unlimited"));
    const text = render(r);
    assert.match(
      text,
      /- web .*running; runs until stopped \(run time unlimited\)/,
    );
    assert.match(
      text,
      /- api .*running; stops by itself at \d{4}-\d\d-\d\d \d\d:\d\d UTC \(in 1h 59m|2h 0m; run time 2h\)/,
    );
    assert.match(
      text,
      /Run time \(owner: paid; allowed: 2h, 6h, 12h, 24h, 3d, unlimited\)/,
    );
    assert.match(text, /Tell the user when the app stops/);

    // Left out, a new service gets Constructor's default and nothing is sent.
    const g = await platform();
    try {
      await deploy(g);
      const body = g.db.mutations.find(
        (m: any) => m.method === "POST" && /\/services$/.test(m.path),
      ).body;
      assert.equal("run_duration" in body, false);
      assert.equal(g.db.applications[0].services[0].run_duration, "6h");
    } finally {
      await g.close();
    }
  } finally {
    await f.close();
  }
});

test("a stopped service whose run time ran out says so, and start_app starts it again", async () => {
  const f = await platform();
  try {
    await deploy(f);
    f.db.expire(byName(f, "web").id);
    const seen = await f.engine.get({ project_id: P, application_id: A });
    assert.match(
      render(seen),
      /service web .*status stopped; its run time \(6h\) ended at .* UTC, unless it was stopped earlier; start_app starts it again/,
    );
    const r = await finish(
      f.engine,
      await f.engine.lifecycle("start", {
        project_id: P,
        application_id: A,
        service_names: ["web"],
        run_duration: "24h",
      }),
    );
    assert.equal(r.status, "started");
    assert.equal(byName(f, "web").status, "running");
    assert.equal(byName(f, "web").run_duration, "24h");
    // The run time was set first, then the start counted it from now.
    const at = writes(f).lastIndexOf(
      `POST /services/${byName(f, "web").id}/start`,
    );
    assert.ok(
      writes(f).lastIndexOf(
        `PATCH /applications/${A}/services/${byName(f, "web").id}`,
      ) < at,
    );
    await assert.rejects(
      f.engine.lifecycle("stop", {
        project_id: P,
        application_id: A,
        run_duration: "2h",
      }),
      /run_duration is for start_app/,
    );
  } finally {
    await f.close();
  }
});

test("changing only the run time rebuilds and restarts nothing", async () => {
  const f = await platform();
  try {
    await deploy(f);
    const before = writes(f).length;
    const webStart = byName(f, "web").started_at;
    // The whole application, in one request.
    let r = await finish(
      f.engine,
      await f.engine.update({
        project_id: P,
        application_id: A,
        run_duration: "3d",
      }),
    );
    assert.equal(r.status, "updated");
    assert.deepEqual(writes(f).slice(before), [
      `PATCH /applications/${A}/services`,
    ]);
    assert.deepEqual(
      services(f).map((s) => s.run_duration),
      ["3d", "3d"],
    );
    assert.equal(byName(f, "web").status, "running");
    assert.equal(byName(f, "web").started_at, webStart);
    assert.match(
      render(r),
      /Run time of every service of stack set to 3d\. Nothing was rebuilt or restarted/,
    );
    // One service: only its run time is sent, and it keeps running.
    const mark = writes(f).length;
    r = await finish(
      f.engine,
      await f.engine.update({
        project_id: P,
        application_id: A,
        services: [{ name: "api", run_duration: "12h" }],
      }),
    );
    assert.equal(r.status, "updated");
    assert.deepEqual(writes(f).slice(mark), [
      `PATCH /applications/${A}/services/${byName(f, "api").id}`,
    ]);
    assert.deepEqual(f.db.mutations.at(-1).body, { run_duration: "12h" });
    assert.equal(byName(f, "api").status, "running");
    // An update that changes a setting sends the run time with it, or keeps the current one.
    const next = writes(f).length;
    r = await finish(
      f.engine,
      await f.engine.update({
        project_id: P,
        application_id: A,
        services: [{ name: "web", environment_variables: { MODE: "x" } }],
      }),
    );
    assert.equal(r.status, "started");
    const patch = f.db.mutations
      .slice(next)
      .find((m: any) => m.method === "PATCH");
    assert.equal("run_duration" in patch.body, false);
    assert.equal(byName(f, "web").run_duration, "3d");
  } finally {
    await f.close();
  }
});

test("a trial owner: longer run times are refused before any change, and GPU-free hardware is chosen", async () => {
  const f = await platform();
  try {
    f.db.plan = "trial";
    f.db.hardware = [
      {
        id: "big",
        name: "big",
        cpu_count: 1,
        ram_gb: 2,
        gpu: null,
        available_for_trial: false,
        removed: false,
        availability: { status: "high" },
      },
      {
        id: H,
        name: "small",
        cpu_count: 2,
        ram_gb: 4,
        gpu: null,
        available_for_trial: true,
        removed: false,
        availability: { status: "high" },
      },
    ];
    const n = f.db.mutations.length;
    await assert.rejects(
      f.engine
        .deploy({
          project_id: P,
          application_name: "stack",
          run_duration: "unlimited",
          services: [web],
        })
        .then((r: any) => finish(f.engine, r)),
      /trial account, which runs a service for 2h, 6h or 12h at most; web: unlimited is not allowed\. Nothing was changed/,
    );
    assert.equal(f.db.mutations.length, n);
    const r = await deploy(f, { run_duration: "12h", services: [web] });
    assert.equal(r.status, "started");
    assert.equal(r.run_time.owner_plan, "trial");
    assert.deepEqual(r.run_time.allowed, ["2h", "6h", "12h"]);
    assert.equal(byName(f, "web").hardware_configuration_id, H);
    // Constructor refuses it too, when the MCP could not tell (older server).
    await assert.rejects(
      f.engine.update({ project_id: P, application_id: A, run_duration: "3d" }),
      /trial account/,
    );
  } finally {
    await f.close();
  }
});

test("the project's default hardware is used when the service names none", async () => {
  const f = await platform();
  try {
    f.db.hardware = [
      {
        id: H,
        name: "small",
        cpu_count: 1,
        ram_gb: 4,
        gpu: null,
        removed: false,
        availability: { status: "high" },
      },
      {
        id: "medium",
        name: "medium",
        cpu_count: 4,
        ram_gb: 16,
        gpu: null,
        removed: false,
        availability: { status: "high" },
      },
    ];
    f.db.defaultHardware = "medium";
    await deploy(f, { services: [web] });
    assert.equal(byName(f, "web").hardware_configuration_id, "medium");
  } finally {
    await f.close();
  }
});

test("over the running-services limit: the deployment waits before building, lists what runs and the options; it continues once a place is free", async () => {
  const f = await platform();
  const mcp = new DeploymentRuntime(f.engine, 20);
  try {
    f.db.runningLimit = 3;
    f.db.otherRunning = 2;
    const r = await mcp.deploy({
      project_id: P,
      application_name: "stack",
      services: [web, api],
      wait_seconds: 5,
    });
    assert.equal(r.status, "running_limit");
    assert.equal(r.execution, "paused");
    // Nothing created: no application, no service.
    assert.equal(f.db.applications.length, 0);
    assert.deepEqual(r.running_limit.needed, ["web", "api"]);
    assert.equal(r.running_limit.running, 2);
    assert.equal(r.running_limit.limit, 3);
    assert.equal(r.running_limit.not_visible, 2);
    const text = render(r);
    assert.match(
      text,
      /may run 3 services at a time \(paid account\), and 2 are running now; this deployment still has to start 2 \(web, api\)/,
    );
    assert.match(text, /2 more running in projects this key cannot list/);
    assert.match(
      text,
      /Options to offer the user:\n  1\. Start fewer services: send a new deploy_app with at most 1 service/,
    );
    assert.match(
      text,
      /Ask Constructor support to raise the limit of 3 running services/,
    );
    assert.match(
      text,
      /Do not stop or delete anything the user did not choose/,
    );
    // The waiter says the same and needs the user.
    const w = await waitFor(mcp, [r.deployment_id], {
      maxMs: 1000,
      pollMs: 20,
    });
    assert.equal(w.code, EXIT.attention);
    assert.match(summary(w), /Options to offer the user/);
    // A place is freed elsewhere: the next check continues the deployment.
    f.db.otherRunning = 0;
    const next = await mcp.get({
      deployment_id: r.deployment_id,
      wait_seconds: 10,
    });
    assert.equal(next.status, "started");
    assert.equal(next.running_limit, undefined);
    assert.deepEqual(
      services(f).map((s) => s.status),
      ["running", "running"],
    );
  } finally {
    await mcp.close();
    await f.close();
  }
});

test("running services the key can see are listed soonest-to-stop first, with the IDs stop_app needs", async () => {
  const f = await platform();
  try {
    await deploy(f, { services: [web, { ...api, run_duration: "2h" }] });
    f.db.runningLimit = 2;
    const r = await finish(
      f.engine,
      await f.engine.update({
        project_id: P,
        application_id: A,
        services: [{ name: "worker", image_id: I }],
      }),
    );
    assert.equal(r.status, "running_limit");
    assert.deepEqual(
      r.running_limit.services.map((s: any) => s.service_name),
      ["api", "web"],
    );
    assert.equal(r.running_limit.not_visible, 0);
    const text = render(r);
    assert.match(
      text,
      /project \/ stack \/ api \(project_id: c98d\w+, application_id: daf7\w+, service_id: service\d+\): running; stops by itself at/,
    );
    assert.match(
      text,
      /1\. Stop 1 running service the user no longer needs .*stop_app/,
    );
    assert.match(
      text,
      /2\. Wait: stack\/api stops by itself at .* UTC when its run time ends/,
    );
    // No place to start fewer: that option is left out.
    assert.doesNotMatch(text, /Start fewer services/);
    // The user stops api: the update continues.
    await finish(
      f.engine,
      await f.engine.lifecycle("stop", {
        project_id: P,
        application_id: A,
        service_names: ["api"],
      }),
    );
    const next = await finish(
      f.engine,
      await f.engine.get({ deployment_id: r.deployment_id }),
    );
    assert.equal(next.status, "started");
    assert.equal(byName(f, "worker").status, "running");
  } finally {
    await f.close();
  }
});

test("a start refused for the limit mid-deployment waits for the user instead of failing", async () => {
  const f = await platform();
  try {
    let r = await f.engine.deploy({
      project_id: P,
      application_name: "stack",
      services: [web],
    });
    // Step until the service exists but is not started yet, then someone else takes the place.
    for (let n = 0; n < 10 && !services(f).length; n++)
      r = await f.engine.get({ deployment_id: r.deployment_id });
    f.db.runningLimit = 1;
    f.db.otherRunning = 1;
    r = await finish(f.engine, r);
    assert.equal(r.status, "running_limit");
    assert.equal(r.failure, undefined);
    assert.deepEqual(r.running_limit.needed, ["web"]);
    f.db.otherRunning = 0;
    r = await finish(
      f.engine,
      await f.engine.get({ deployment_id: r.deployment_id }),
    );
    assert.equal(r.status, "started");
  } finally {
    await f.close();
  }
});

test("start_app checks the limit for all its services first; stop and update wait for a starting service", async () => {
  const f = await platform();
  try {
    await deploy(f);
    await finish(
      f.engine,
      await f.engine.lifecycle("stop", { project_id: P, application_id: A }),
    );
    f.db.runningLimit = 1;
    const n = f.db.mutations.length;
    const r = await finish(
      f.engine,
      await f.engine.lifecycle("start", { project_id: P, application_id: A }),
    );
    assert.equal(r.status, "running_limit");
    assert.equal(f.db.mutations.length, n);
    assert.doesNotMatch(render(r), /Start fewer services/);
    f.db.runningLimit = 10;
    await finish(
      f.engine,
      await f.engine.lifecycle("start", { project_id: P, application_id: A }),
    );
    // A service still starting: Constructor refuses to stop it, so the MCP waits.
    byName(f, "web").status = "starting";
    let s = await f.engine.lifecycle("stop", {
      project_id: P,
      application_id: A,
      service_names: ["web"],
    });
    assert.equal(s.status, "waiting");
    let u = await f.engine.update({
      project_id: P,
      application_id: A,
      services: [{ name: "web", environment_variables: { A: "1" } }],
    });
    u = await f.engine.get({ deployment_id: u.deployment_id });
    assert.equal(u.status, "waiting");
    assert.match(u.message, /Waiting for web to finish starting/);
    assert.equal(
      writes(f).filter(
        (w) => w === `POST /services/${byName(f, "web").id}/stop`,
      ).length,
      1,
    );
    byName(f, "web").status = "running";
    u = await finish(f.engine, u);
    assert.equal(u.status, "started");
  } finally {
    await f.close();
  }
});

test("get_deployment for a project shows the owner's running services and limit", async () => {
  const f = await platform();
  try {
    await deploy(f);
    const r = await f.engine.get({ project_id: P });
    assert.deepEqual(r.running_services, { running: 2, limit: 10 });
    assert.match(
      render(r),
      /Running services of the project owner \(all their projects\): 2 of 10 allowed at a time\./,
    );
    const o = await f.engine.get({});
    assert.match(render(o), /service web .*status running; stops by itself at/);
  } finally {
    await f.close();
  }
});
