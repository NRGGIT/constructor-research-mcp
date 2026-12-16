import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolve } from "node:path";
import { platform, finish, P, I } from "./platform.js";
import {
  CORE_BUDGET,
  DESCRIPTION_BUDGET,
  NEXT_BUDGET,
  TOPICS,
  TOPIC_NAMES,
  core,
  nextAction,
} from "../src/guide.js";
import { buildInput, deployInput } from "../src/schemas.js";
import { classify, diagnostics } from "../src/diagnose.js";
import { lintDockerfile } from "../src/files.js";
import { DeploymentRuntime } from "../src/runtime.js";

// What an agent reads: short core instructions, short descriptions, rules read on demand,
// one home per rule, and text results only (agent-experience review, 16 Dec 2026).

/**
 * Budget for everything tools/list sends; 0.7.0's descriptions and schemas alone were 34 KB.
 * Fifteen tools fit in 28,000 characters; run_job added about 2,300.
 */
const TOOLS_BUDGET = 30500;

async function connect(env: Record<string, string> = {}) {
  const f = await platform();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, "../dist/server.js")],
    env: {
      PATH: process.env.PATH!,
      CONSTRUCTOR_BASE_URL: f.config.baseUrl,
      CONSTRUCTOR_API_PATH: f.config.apiPath,
      CONSTRUCTOR_KEY_FILE: f.config.keyFile,
      CONSTRUCTOR_STATE_DIR: f.config.stateDir,
      CONSTRUCTOR_READINESS_SECONDS: "0",
      CONSTRUCTOR_UPLOAD_SETTLE_SECONDS: "0",
      ...env,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "agent-text", version: "1.0.0" });
  await client.connect(transport);
  return {
    f,
    client,
    close: async () => {
      await client.close();
      await f.close();
    },
  };
}

const sentences = (text: string) =>
  text
    .split(/(?<=[.:;])\s+|\n/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 40);

test("instructions, descriptions and schemas stay within their budgets, and results are text only", async () => {
  const c = await connect();
  try {
    const instructions = c.client.getInstructions() ?? "";
    assert.ok(instructions.length <= CORE_BUDGET, `${instructions.length}`);
    const { tools } = await c.client.listTools();
    for (const t of tools)
      assert.ok(
        (t.description ?? "").length <= DESCRIPTION_BUDGET,
        `${t.name}: ${t.description?.length}`,
      );
    const size = JSON.stringify(tools).length;
    assert.ok(size <= TOOLS_BUDGET, `tools/list is ${size} characters`);
    // Every topic a text points to exists.
    const all = instructions + JSON.stringify(tools);
    for (const m of all.matchAll(/guide\(?\s*([a-z_]+(?:, [a-z_]+)*)/g))
      for (const name of m[1].split(", "))
        if (name !== "topic")
          assert.ok(TOPIC_NAMES.includes(name as any), `unknown topic ${name}`);
    // No structuredContent unless asked for: clients show it instead of the text.
    const r: any = await c.client.callTool({
      name: "get_deployment",
      arguments: {},
    });
    assert.equal(r.structuredContent, undefined);
    assert.match(r.content[0].text, /application_id/);
    const g: any = await c.client.callTool({
      name: "guide",
      arguments: { topic: "volumes" },
    });
    assert.match(g.content[0].text, /^volumes:\n- .*1 to 2000 GB/);
  } finally {
    await c.close();
  }
});

test("inside a desk, the instructions name the desk and stay within the budget", async () => {
  const c = await connect({
    ROLOS_PROJECT_ID: P,
    ROLOS_DESK_ID: "dddd1111",
    CONSTRUCTOR_DESK_ROOT: "/home/coder/project",
  });
  try {
    const instructions = c.client.getInstructions() ?? "";
    assert.ok(instructions.length <= CORE_BUDGET, `${instructions.length}`);
    assert.match(instructions, /runs inside Constructor desk dddd1111/);
    assert.doesNotMatch(instructions, /call deploy_app with project_name/);
  } finally {
    await c.close();
  }
});

test("each rule has one home: no sentence repeats across instructions, descriptions and topics", async () => {
  const c = await connect();
  try {
    const { tools } = await c.client.listTools();
    const texts = [
      core(),
      ...tools.map((t) => t.description ?? ""),
      ...Object.values(TOPICS).flat(),
    ];
    const seen = new Map<string, number>();
    for (const s of texts.flatMap(sentences))
      seen.set(s, (seen.get(s) ?? 0) + 1);
    const twice = [...seen].filter(([, n]) => n > 1).map(([s]) => s);
    assert.deepEqual(twice, []);
    // The contradictions the review found are gone.
    const everything = texts.join("\n");
    assert.doesNotMatch(everything, /never end the turn/i);
    assert.doesNotMatch(everything, /Test the image locally \(docker build/);
    assert.match(core(), /ends the wait: ask them/);
  } finally {
    await c.close();
  }
});

test("next_action stays short, apart from the wait command it names", () => {
  const wait =
    "npx -y -p constructor-research-mcp@latest constructor-research-wait 7caee2fa-a0a0-4ee8-87a5-e68bb9520f21";
  for (const status of [
    "failed",
    "needs_key",
    "needs_upload",
    "running_limit",
    "confirm_required",
    "needs_reconciliation",
    "building",
  ]) {
    const text = nextAction(status, { wait }) ?? "";
    assert.ok(
      text.replace(wait, "").length <= NEXT_BUDGET,
      `${status}: ${text.length}`,
    );
  }
  assert.equal(nextAction("started", { final: true }), undefined);
  assert.match(nextAction("building", { wait })!, /exit 3: run it again/);
});

test("volumes take 1 to 2000 GB and the build disk 1 to 1000 GB", () => {
  const service = (size_gb: number) => ({
    project_id: P,
    application_name: "app",
    services: [
      {
        name: "db",
        image_id: I,
        volumes: [{ name: "data", mount_point: "/data", size_gb }],
      },
    ],
  });
  for (const n of [1, 10, 2000])
    assert.equal(deployInput.safeParse(service(n)).success, true, `${n}`);
  for (const n of [0, 2001])
    assert.equal(deployInput.safeParse(service(n)).success, false, `${n}`);
  const build = {
    project_id: P,
    desk_id: "dddd1111",
    dockerfile: "/Dockerfile",
    name: "web",
  };
  assert.equal(
    buildInput.safeParse({ ...build, ephemeral_build_disk_size_gb: 1 }).success,
    true,
  );
});

test("a short base image name is a fix for the user, not a pull problem; running out of memory is not retried", () => {
  const short = classify([
    "STEP 1/6: FROM axllent/mailpit:v1.21.8 AS mailpit",
    'Error: creating build container: short-name "axllent/mailpit:v1.21.8" did not resolve to an alias and no unqualified-search registries are defined in "/etc/containers/registries.conf"',
  ]);
  assert.equal(short.kind, "image_name");
  assert.match(short.reason, /FROM docker\.io\/axllent\/mailpit:v1\.21\.8/);
  const memory = classify([
    "STEP 4/6: RUN cargo build --release",
    "   Compiling serde v1.0.200",
    "Killed",
    'Error: building at STEP "RUN cargo build --release": exit status 137',
  ]);
  assert.equal(memory.kind, "memory");
  assert.equal(classify([]).kind, "unknown");
  assert.match(classify([]).reason, /builder trouble/);
  // The builder's own Error: line comes first.
  const d = diagnostics([
    "npm error code ELIFECYCLE",
    "",
    'Error: building at STEP "RUN npm run build": exit status 1',
  ]);
  assert.match(d.lines[0], /^Error: building at STEP/);
});

test("lint: short FROM names get docker.io; localhost is flagged only where it breaks the app", () => {
  const lint = (body: string) =>
    lintDockerfile("Dockerfile", `${body}\nEXPOSE 8080\n`, [8080]);
  assert.match(
    lint(
      "FROM --platform=linux/amd64 axllent/mailpit:v1.21 AS mail\nFROM node:22",
    ).join(" "),
    /FROM axllent\/mailpit:v1\.21 has no registry.*docker\.io\/axllent\/mailpit:v1\.21/,
  );
  for (const ok of [
    "FROM node:22",
    "FROM docker.io/axllent/mailpit:v1.21",
    "FROM ghcr.io/org/app:1.2",
    "FROM localhost/app",
    "FROM ${BASE}/app",
  ])
    assert.deepEqual(lint(ok), [], ok);
  // A test image that runs its own database: localhost inside the container is fine.
  assert.deepEqual(
    lint(
      'FROM postgres:16\nRUN pg_ctl start && psql -h localhost -c "select 1"\nCMD sh -c "PGHOST=localhost pg_ctl start && npm test -- --db postgres://localhost:5432/t"',
    ),
    [],
  );
  assert.match(
    lint(
      'FROM python:3.12\nCMD ["uvicorn", "app:app", "--host", "127.0.0.1"]',
    ).join(" "),
    /listen on 0\.0\.0\.0/,
  );
  assert.match(
    lint("FROM node:22\nENV API_URL=http://localhost:3000").join(" "),
    /reference in environment_variables/,
  );
});

test("stop_app takes a deployment_id and says stopping until Constructor reports the services stopped", async () => {
  const f = await platform();
  const mcp = new DeploymentRuntime(f.engine, 20);
  try {
    const web = {
      name: "web",
      image_id: I,
      ports: [{ number: 5000, expose_to_internet: true }],
    };
    const deployed = await finish(
      f.engine,
      await f.engine.deploy({
        project_id: P,
        application_name: "tests",
        services: [web],
      }),
    );
    assert.equal(deployed.status, "started");
    f.db.slowStop = true;
    const stopping = await mcp.lifecycle("stop", {
      deployment_id: deployed.deployment_id,
      wait_seconds: 1,
    });
    assert.equal(stopping.status, "stopping");
    assert.match(stopping.message, /still reports web \(stopping\)/);
    for (const s of f.db.applications[0].services) s.status = "stopped";
    const stopped = await mcp.get({
      deployment_id: stopping.deployment_id,
      wait_seconds: 5,
    });
    assert.equal(stopped.status, "stopped");
    // Without an application or a deployment, it says what it needs.
    await assert.rejects(
      () => f.engine.lifecycle("stop", { project_id: P }),
      /application_id .* or deployment_id/,
    );
  } finally {
    await mcp.close();
    await f.close();
  }
});

test("get_deployment with resume=false waits for another process to change the status", async () => {
  const f = await platform();
  const mcp = new DeploymentRuntime(f.engine, 20);
  try {
    f.db.runningLimit = 0;
    const r = await mcp.deploy({
      project_id: P,
      application_name: "stack",
      services: [{ name: "web", image_id: I }],
      wait_seconds: 1,
    });
    assert.equal(r.status, "running_limit");
    const begun = Date.now();
    const watched = mcp.get({
      deployment_id: r.deployment_id,
      resume: false,
      wait_seconds: 5,
    });
    // Another process (here: the store directly) moves it on.
    setTimeout(async () => {
      const op = (await f.engine.store.load(r.deployment_id))!;
      op.status = "superseded";
      await f.engine.store.save(op);
    }, 300);
    const seen = await watched;
    assert.equal(seen.status, "superseded");
    assert.ok(Date.now() - begun < 4000);
  } finally {
    await mcp.close();
    await f.close();
  }
});
