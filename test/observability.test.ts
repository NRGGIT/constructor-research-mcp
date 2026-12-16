// What an agent can see when it reads only the text of a result (OpenCode): IDs, URLs,
// build progress and failures, without structuredContent. Fixtures only; no live Research.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { platform, P, A, D, I, H } from "./platform.js";
import { DeploymentRuntime } from "../src/runtime.js";
import { render, MAX_TEXT } from "../src/text.js";
import { classify, diagnostics, redact, steps } from "../src/diagnose.js";
import { summary, waitFor, EXIT } from "../src/wait.js";

const run = promisify(execFile);
async function eventually(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail("condition not reached");
    await delay(20);
  }
}
/** A stamped build log line, `s` seconds into the build; nanoseconds keep stamps unique, as real ones are. */
let ns = 0;
const at = (s: number, text: string) =>
  `2026-12-02T13:${String(51 + Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.${String(++ns).padStart(9, "0")}Z ${text}`;
const SECRET = "hunter2-very-secret";

/** An existing application: a backend with a volume and a secret, and a public frontend. */
function existing(db: any) {
  db.applications.push({
    id: A,
    name: "grants",
    project_id: P,
    services: [
      {
        id: "svcback01",
        name: "backend",
        image_id: I,
        status: "running",
        hardware_configuration_id: H,
        ports: [{ id: "port1", number: 8080, expose_to_internet: false }],
        volumes: [
          { id: "vol1", name: "data", mount_point: "/data", size_gb: 10 },
        ],
        environment_variables: [
          { id: "env1", name: "DATABASE_PASSWORD", value: SECRET },
        ],
        link: null,
      },
      {
        id: "svcfront01",
        name: "frontend",
        image_id: I,
        status: "running",
        hardware_configuration_id: H,
        ports: [{ id: "port2", number: 3000, expose_to_internet: true }],
        volumes: [],
        environment_variables: [],
        link: "https://svcfront01.constructor.pro",
      },
    ],
  });
}

/** The Rust failure of the evidence, as a builder prints it: pull, copy, compile errors. */
const RUST_LOG = [
  at(0, "STEP 1/4: FROM registry.example/course-builder:1.80"),
  at(5, "Trying to pull registry.example/course-builder:1.80..."),
  at(70, "STEP 2/4: WORKDIR /app"),
  at(71, "STEP 3/4: COPY . ."),
  at(83, "STEP 4/4: RUN cargo build --release"),
  at(84, "   Compiling grants-backend v0.1.0 (/app)"),
  at(85, "error[E0432]: unresolved import `grants`"),
  at(85, " --> src/program.rs:3:5"),
  at(85, "  |"),
  at(85, "3 | use grants::Course;"),
  at(85, "  |     ^^^^^^ no `grants` in the root"),
  at(85, ""),
  at(85, "error[E0308]: mismatched types"),
  at(85, " --> src/select.rs:41:20"),
  at(85, "   = note: expected `SecureSelect`, found `Vec<_>`"),
  at(
    86,
    "error: could not compile `grants-backend` (lib) due to 2 previous errors",
  ),
  at(86, "API_TOKEN=supersecret123 rk-abcdef1234567 were in the environment"),
  at(
    86,
    'Error: building at STEP "RUN cargo build --release": exit status 101',
  ),
];

test("diagnostics: every compiler error with its location, secrets masked, steps timed", () => {
  const found = diagnostics(RUST_LOG.map(redact));
  assert.equal(found.found >= 3, true);
  const text = found.lines.join("\n");
  assert.match(text, /error\[E0432\]: unresolved import `grants`/);
  assert.match(text, /--> src\/program\.rs:3:5/);
  assert.match(text, /error\[E0308\]: mismatched types/);
  assert.match(text, /exit status 101/);
  assert.doesNotMatch(
    RUST_LOG.map(redact).join("\n"),
    /supersecret123|rk-abcdef1234567/,
  );
  assert.equal(classify(RUST_LOG).kind, "compile");
  assert.equal(
    classify([
      at(1, "Error: registries.conf must be in v2 format but is in v1"),
    ]).kind,
    "transient",
  );
  assert.equal(classify([]).kind, "unknown");
  assert.equal(classify([at(1, "something went wrong")]).kind, "unknown");
  const st = steps(RUST_LOG);
  assert.deepEqual(
    st.map((s) => [s.step.slice(0, 12), s.seconds]),
    [
      ["STEP 1/4: FR", 70],
      ["STEP 2/4: WO", 1],
      ["STEP 3/4: CO", 12],
      ["STEP 4/4: RU", 3],
    ],
  );
  // Many errors: bounded, first and last kept, the rest counted.
  const many = Array.from(
    { length: 40 },
    (_, n) => `error[E0${100 + n}]: problem ${n}`,
  );
  const bounded = diagnostics(many);
  assert.equal(bounded.found, 40);
  assert.equal(bounded.omitted, 28);
  assert.match(bounded.lines.at(-1)!, /problem 39/);
  assert.equal(
    redact("postgres://app:pa55word@db:5432/x"),
    "postgres://app:…@db:5432/x",
  );
  assert.equal(
    redact("Authorization: Bearer abcdefghijklmnop"),
    "Authorization: Bearer …",
  );
});

test("text: long discovery output is bounded and says where the rest is; missing values read unavailable", () => {
  const projects = [
    {
      project_id: P,
      project_name: "big",
      applications: Array.from({ length: 400 }, (_, n) => ({
        application_id: `app${n}`,
        application_name: `app-${n}`,
        services: [{ service_id: `svc${n}`, service_name: "web" }],
      })),
    },
  ];
  const text = render({ summary: "1 project.", projects });
  assert.ok(text.length <= MAX_TEXT + 100, String(text.length));
  assert.match(text, /cut to \d+ characters; ask for less/);
  assert.match(text, /status unavailable; image_id unavailable/);
  // Data with no dedicated form is shown, not pointed at.
  assert.match(render({ something: 1 }), /"something": 1/);
});

test("text only (stdio): discover an existing app, update it by its IDs, keep the volume; missing and unknown project", async () => {
  const f = await platform();
  existing(f.db);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, "../dist/server.js")],
    env: {
      PATH: process.env.PATH!,
      CONSTRUCTOR_BASE_URL: f.config.baseUrl,
      CONSTRUCTOR_KEY_FILE: f.config.keyFile,
      CONSTRUCTOR_STATE_DIR: f.config.stateDir,
      CONSTRUCTOR_STRUCTURED_CONTENT: "1",
      CONSTRUCTOR_READINESS_SECONDS: "0",
      CONSTRUCTOR_UPLOAD_SETTLE_SECONDS: "0",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "text-only", version: "1.0.0" });
  /** What a text-only client sees. */
  const say = async (name: string, args: any) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { text: r.content[0].text as string, error: !!r.isError };
  };
  try {
    await client.connect(transport);
    // Before 0.6.7 this was "Discovery result: … See structuredContent for details."
    const map = await say("get_deployment", {});
    assert.doesNotMatch(map.text, /See structuredContent/);
    const project = /project_id: ([a-z0-9]+)/.exec(map.text)?.[1];
    const app = /application grants \(application_id: ([a-z0-9]+)/.exec(
      map.text,
    )?.[1];
    const backend = /service backend \(service_id: ([a-z0-9]+)\)/.exec(
      map.text,
    )?.[1];
    assert.deepEqual([project, app, backend], [P, A, "svcback01"]);
    assert.match(
      map.text,
      /service frontend .*public URL: https:\/\/svcfront01\.constructor\.pro/,
    );
    assert.match(map.text, /volumes: \/data \(10 GB\)/);
    assert.doesNotMatch(map.text, new RegExp(SECRET));

    const one = await say("get_deployment", { project_id: project });
    assert.match(
      one.text,
      /service backend \(service_id: svcback01\): status running/,
    );
    assert.match(one.text, /update_app with project_id/);

    // Without project_id: the only project that has the application is used, and said so.
    const update = await say("update_app", {
      application_id: app,
      services: [{ service_id: backend, name: "backend", image_id: I }],
      wait_seconds: 20,
    });
    assert.equal(update.error, false, update.text);
    assert.match(update.text, new RegExp(`Used project_id ${P}`));
    const id = /Deployment ([0-9a-f-]{36})/.exec(update.text)![1];
    let status = update.text;
    for (let n = 0; n < 20 && !/: started/.test(status); n++)
      status = (
        await say("get_deployment", { deployment_id: id, wait_seconds: 5 })
      ).text;
    assert.match(status, /: started/);
    assert.match(status, /backend \(service_id: svcback01\): running/);
    assert.match(
      status,
      /frontend \(service_id: svcfront01\).*https:\/\/svcfront01\.constructor\.pro/,
    );
    assert.doesNotMatch(status, new RegExp(SECRET));
    // The backend keeps its identity and its volume.
    const patch = f.db.mutations.find(
      (m: any) => m.method === "PATCH" && m.path.endsWith("/svcback01"),
    );
    assert.deepEqual(
      patch.body.volumes.map((v: any) => v.id),
      ["vol1"],
    );
    assert.equal(f.db.applications.length, 1, "no new application");

    const unknown = await say("update_app", {
      application_id: "nope0000",
      services: [{ name: "backend", image_id: I }],
    });
    assert.equal(unknown.error, true);
    assert.match(
      unknown.text,
      /not found in any project.*get_deployment with no arguments/,
    );
  } finally {
    await client.close();
    await f.close();
  }
});

test("update without project_id: an application in two projects is not guessed", async () => {
  const f = await platform();
  try {
    const engine: any = f.engine;
    engine.rows = async () => [
      { id: P, name: "one", deployment_enabled: true },
      { id: "pppp2222", name: "two", deployment_enabled: true },
    ];
    engine.apps = async () => [{ id: A, name: "same" }];
    await assert.rejects(
      () => f.engine.locateApplication(A),
      /in several projects \(one: .*two: pppp2222\)/,
    );
  } finally {
    await f.close();
  }
});

const build = {
  project_id: P,
  application_name: "grants",
  files_uploaded: true,
  wait_seconds: 0,
  services: [
    {
      name: "backend",
      build: { desk_id: D, dockerfile: "/backend/Dockerfile" },
      ports: [{ number: 8080, expose_to_internet: false }],
    },
  ],
};

test("a compile error fails at once with every error, the build steps and complete-log coverage; no identical rebuild; the waiter agrees and exits 2", async () => {
  const f = await platform();
  const runtime = new DeploymentRuntime(f.engine, 20);
  try {
    const r = await runtime.deploy(build);
    await eventually(() => f.db.images.length === 2);
    const image = f.db.images.at(-1);
    f.db.log(image.id, ...RUST_LOG.slice(0, 5));
    await eventually(() => f.db.logRequests > 0);
    // Still running: elapsed time, live log and the step running now.
    await delay(100);
    const live = render(
      await runtime.get({ deployment_id: r.deployment_id, wait_seconds: 0 }),
    );
    assert.match(live, /: building, running for \d+s\./);
    assert.match(
      live,
      /build backend: image .* in_progress(, requested .* ago)?; build log live/,
    );
    assert.match(
      live,
      /STEP 4\/4: RUN cargo build --release running for \d+s so far/,
    );

    f.db.log(image.id, ...RUST_LOG.slice(5));
    await delay(100);
    image.build_status = "error";
    f.db.endLog(image.id);
    const done = await runtime.get({
      deployment_id: r.deployment_id,
      wait_seconds: 10,
    });
    assert.equal(done.status, "failed", JSON.stringify(done));
    assert.equal(
      f.db.images.length,
      2,
      "no automatic rebuild of the same sources",
    );
    assert.equal(done.failure.cause, "compile");
    assert.equal(done.failure.log_coverage, "complete");
    assert.match(
      done.build_attempts.backend[0].next,
      /not rebuilt automatically/,
    );
    const text = render(done);
    assert.match(
      text,
      /Image build for backend failed \(backend.*\)\. Cause: the sources do not compile; not rebuilt automatically/,
    );
    assert.match(text, /Errors from the build log \(\d+ found\):/);
    assert.match(
      text,
      /error\[E0432\]: unresolved import `grants`\n\s+--> src\/program\.rs:3:5/,
    );
    assert.match(text, /error\[E0308\]: mismatched types/);
    assert.match(text, /Log coverage: complete\./);
    assert.match(
      text,
      /STEP 1\/4: FROM registry\.example\/course-builder:1\.80 1m 10s/,
    );
    assert.match(text, new RegExp(`get_logs with image_id ${image.id}`));
    assert.doesNotMatch(
      JSON.stringify(done) + text,
      /supersecret123|rk-abcdef1234567/,
    );

    // The waiter prints the same outcome and, run directly, exits 2.
    const waited = await waitFor(runtime, [r.deployment_id], {
      maxMs: 2000,
      pollMs: 20,
    });
    assert.equal(waited.code, EXIT.attention);
    const failureLine = (s: string) =>
      s.split("\n").find((l) => l.startsWith("Failure:"));
    assert.equal(failureLine(summary(waited)), failureLine(text));
    const cli = await run(
      process.execPath,
      [
        resolve(import.meta.dirname, "../dist/wait.js"),
        r.deployment_id,
        "--max-minutes",
        "0.2",
      ],
      {
        env: {
          ...process.env,
          CONSTRUCTOR_BASE_URL: f.config.baseUrl,
          CONSTRUCTOR_KEY_FILE: f.config.keyFile,
          CONSTRUCTOR_STATE_DIR: f.config.stateDir,
          CONSTRUCTOR_STRUCTURED_CONTENT: "1",
        },
      },
    ).then(
      (x) => ({ code: 0, stdout: x.stdout }),
      (e: any) => ({ code: e.code, stdout: e.stdout }),
    );
    assert.equal(cli.code, EXIT.attention);
    assert.equal(failureLine(cli.stdout), failureLine(text));
  } finally {
    await runtime.close();
    await f.close();
  }
});

test("a builder or pull failure is rebuilt once, and the reason is recorded", async () => {
  const f = await platform();
  const runtime = new DeploymentRuntime(f.engine, 20);
  try {
    const r = await runtime.deploy(build);
    await eventually(() => f.db.images.length === 2);
    const image = f.db.images.at(-1);
    f.db.log(
      image.id,
      at(0, "STEP 1/2: FROM node:22"),
      at(1, "Error: registries.conf must be in v2 format but is in v1"),
    );
    await eventually(() => f.db.logRequests > 0);
    await delay(50);
    image.build_status = "error";
    f.db.endLog(image.id);
    await eventually(() => f.db.images.length === 3);
    f.db.images.at(-1).build_status = "done";
    const done = await runtime.get({
      deployment_id: r.deployment_id,
      wait_seconds: 10,
    });
    assert.equal(done.status, "started", JSON.stringify(done));
    const [first] = done.build_attempts.backend;
    assert.equal(first.cause, "transient");
    assert.match(first.next, /rebuilt once .*likely transient/);
    assert.match(
      render(done),
      /failed build of backend: .*cause transient: .*registries\.conf/,
    );
  } finally {
    await runtime.close();
    await f.close();
  }
});

test("a failed update says the running service still runs its old image, not the attempted one", async () => {
  const f = await platform();
  existing(f.db);
  const runtime = new DeploymentRuntime(f.engine, 20);
  try {
    const r = await runtime.update({
      project_id: P,
      application_id: A,
      files_uploaded: true,
      wait_seconds: 0,
      services: [
        {
          service_id: "svcback01",
          name: "backend",
          build: { desk_id: D, dockerfile: "/backend/Dockerfile" },
        },
      ],
    });
    await eventually(() => f.db.images.length === 2);
    // No log captured, twice: the cause is unknown, so one rebuild, then the failure.
    f.db.images.at(-1).build_status = "error";
    await eventually(() => f.db.images.length === 3);
    f.db.images.at(-1).build_status = "error";
    const done = await runtime.get({
      deployment_id: r.deployment_id,
      wait_seconds: 10,
    });
    assert.equal(done.status, "failed");
    const backend = done.services.find((s: any) => s.name === "backend");
    assert.equal(backend.status, "running");
    assert.equal(backend.image_id, I);
    assert.equal(backend.runs_attempted_image, false);
    const text = render(done);
    assert.match(
      text,
      new RegExp(
        `backend \\(service_id: svcback01\\): running; runs image ${I}, NOT the image this deployment attempted \\(${done.failure.image_id}\\)`,
      ),
    );
    assert.match(text, /Log coverage: none/);
    assert.match(text, /cause unknown/);
    assert.equal(
      f.db.mutations.filter((m: any) => m.path.includes("/services/svcback01"))
        .length,
      0,
      "the running backend was not touched",
    );
  } finally {
    await runtime.close();
    await f.close();
  }
});
