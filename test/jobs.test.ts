// run_job and build.archive (P3 of the agent-experience review, 16 Dec 2026): agents ran
// test suites as services that held a running-service place for hours, and uploaded
// thousands of files one by one. Fixtures only; no live Constructor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { platform, P, D } from "./platform.js";
import { DeploymentRuntime } from "../src/runtime.js";
import { render } from "../src/text.js";
import { jobResult } from "../src/diagnose.js";
import { packBuild, rewriteDockerfile, writeTar } from "../src/archive.js";

const run = promisify(execFile);
async function eventually(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail("condition not reached");
    await delay(20);
  }
}
let ns = 0;
const at = (s: number, text: string) =>
  `2026-12-16T10:00:${String(s % 60).padStart(2, "0")}.${String(++ns).padStart(9, "0")}Z ${text}`;

const job = {
  project_id: P,
  desk_id: D,
  dockerfile: "/tests/Dockerfile",
  name: "tests",
  wait_seconds: 0,
};

async function started(f: any) {
  f.db.dav.set("tests", null);
  f.db.dav.set(
    "tests/Dockerfile",
    Buffer.from("FROM docker.io/python:3.12\nCOPY . .\nRUN pytest -q\n"),
  );
  const runtime = new DeploymentRuntime(f.engine, 20);
  const r = await runtime.job(job);
  await eventually(() => f.db.images.length === 2);
  return { runtime, r, image: f.db.images.at(-1) };
}

test("a job reports its JOB-EXIT code and JOB-RESULT lines, then its image is deleted; it is a result, not a service", async () => {
  const f = await platform();
  const { runtime, r, image } = await started(f);
  try {
    assert.equal(image.name, "job-tests");
    f.db.log(
      image.id,
      at(0, "STEP 1/3: FROM docker.io/python:3.12"),
      at(9, 'STEP 3/3: RUN pytest -q; echo "JOB-EXIT: $?"'),
      at(30, "..F."),
      at(31, "JOB-RESULT: 41 passed, 1 failed in 12.3s"),
      at(31, "JOB-RESULT-BEGIN"),
      at(31, "FAILED tests/test_api.py::test_login"),
      at(31, "JOB-RESULT-END"),
      at(31, "JOB-EXIT: 1"),
      at(32, "COMMIT job-tests"),
    );
    await eventually(() => f.db.logRequests > 0);
    await delay(100);
    image.build_status = "done";
    f.db.endLog(image.id);
    const done = await runtime.get({
      deployment_id: r.deployment_id,
      wait_seconds: 10,
    });
    assert.equal(done.status, "failed", JSON.stringify(done));
    assert.equal(done.job.exit_code, 1);
    assert.equal(done.job.exit_from, "job");
    assert.deepEqual(done.job.result, [
      "41 passed, 1 failed in 12.3s",
      "FAILED tests/test_api.py::test_login",
    ]);
    assert.ok(
      !f.db.images.some((i: any) => i.id === image.id),
      "the job's image is deleted",
    );
    assert.equal(f.db.applications.length, 0, "no application, no service");
    const text = render(done);
    assert.match(
      text,
      /Job: exit code 1 \(from its JOB-EXIT line\); job log complete; image deleted\./,
    );
    assert.match(text, /FAILED tests\/test_api\.py::test_login/);
    assert.match(text, /a failing test is a result/);
    assert.doesNotMatch(text, /application_id/);
  } finally {
    await runtime.close();
    await f.close();
  }
});

test("a job whose step fails ends with the step's exit status, is not rebuilt, and keep_image keeps its image", async () => {
  const f = await platform();
  f.db.dav.set("tests", null);
  f.db.dav.set(
    "tests/Dockerfile",
    Buffer.from("FROM docker.io/python:3.12\nRUN pytest -q\n"),
  );
  const runtime = new DeploymentRuntime(f.engine, 20);
  try {
    const r = await runtime.job({ ...job, keep_image: true });
    await eventually(() => f.db.images.length === 2);
    const image = f.db.images.at(-1);
    f.db.log(
      image.id,
      at(0, "STEP 2/2: RUN pytest -q"),
      at(5, "E   AssertionError: 2 != 3"),
      at(
        6,
        'Error: building at STEP "RUN pytest -q": while running runtime: exit status 1',
      ),
    );
    await eventually(() => f.db.logRequests > 0);
    await delay(100);
    image.build_status = "error";
    f.db.endLog(image.id);
    const done = await runtime.get({
      deployment_id: r.deployment_id,
      wait_seconds: 10,
    });
    assert.equal(done.status, "failed", JSON.stringify(done));
    assert.equal(done.job.exit_code, 1);
    assert.equal(done.job.exit_from, "build");
    assert.equal(done.failure.stage, "job");
    assert.equal(f.db.images.length, 2, "a failed job is never rebuilt");
    assert.ok(
      f.db.images.some((i: any) => i.id === image.id),
      "kept",
    );
    const text = render(done);
    assert.match(text, /Job: exit code 1 \(from the build\); .*image kept\./);
    assert.match(
      text,
      /a RUN step ended with exit code 1, which ends the build/,
    );
    assert.doesNotMatch(text, /repeat the call with deployment_id/);
    assert.match(text, /Errors from the build log/);
    assert.match(text, /AssertionError: 2 != 3/);
  } finally {
    await runtime.close();
    await f.close();
  }
});

test("a job that ends green succeeds; with no result lines its last log lines are shown", async () => {
  const f = await platform();
  const { runtime, r, image } = await started(f);
  try {
    f.db.log(
      image.id,
      at(0, "STEP 3/3: RUN pytest -q"),
      at(4, "42 passed in 3.1s"),
    );
    await eventually(() => f.db.logRequests > 0);
    await delay(100);
    image.build_status = "done";
    f.db.endLog(image.id);
    const done = await runtime.get({
      deployment_id: r.deployment_id,
      wait_seconds: 10,
    });
    assert.equal(done.status, "succeeded", JSON.stringify(done));
    assert.equal(done.next_action, undefined);
    const text = render(done);
    assert.match(text, /Job: exit code 0 \(from the build\)/);
    assert.match(
      text,
      /No JOB-RESULT lines; last log lines:\n[\s\S]*42 passed in 3\.1s/,
    );

    // A run that crashed after deleting the image, before saving: it finishes from the saved
    // result instead of waiting for an image that is gone.
    const op = (await f.engine.store.load(r.deployment_id))!;
    op.status = "building";
    op.job!.image_deleted = false;
    await f.engine.store.save(op);
    const again = await f.engine.get({
      deployment_id: r.deployment_id,
      resume: true,
      wait_seconds: 0,
    });
    assert.equal(again.status, "succeeded", JSON.stringify(again));
    assert.equal(again.job.image_deleted, true);
    assert.equal(f.db.images.length, 1, "nothing rebuilt");
  } finally {
    await runtime.close();
    await f.close();
  }
});

test("job results: marked lines, blocks, the last ones when there are too many, exit codes", () => {
  const many = Array.from({ length: 300 }, (_, n) => `JOB-RESULT: line ${n}`);
  const r = jobResult(many, true);
  assert.equal(r.result.length, 200);
  assert.equal(r.result.at(-1), "line 299");
  assert.equal(r.result_omitted, 100);
  assert.equal(r.exit_code, 0);
  assert.equal(jobResult(["JOB-EXIT: 3"], true).exit_code, 3);
  assert.equal(
    jobResult(["error: exit status 2"], false).exit_code,
    2,
    "a failed step's status",
  );
  assert.equal(jobResult([], false).exit_code, null, "nothing reported");
});

test("archive: COPY and ADD read from the unpacked context stage; other stages, URLs and heredocs stay", () => {
  const { text, notes } = rewriteDockerfile(
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE=python:3.12",
      "FROM ${BASE} AS build",
      "COPY . .",
      "COPY ./requirements.txt /app/",
      'COPY --chown=1000:1000 ["src/", "/app/src/"]',
      "ADD https://example.org/x.tgz /opt/",
      "ADD vendor.tar.gz /opt/",
      "RUN --mount=type=bind,source=scripts,target=/s sh /s/a.sh",
      "RUN --mount=type=cache,target=/root/.cache pip install -r req.txt",
      "COPY <<EOF /etc/conf",
      "COPY not-a-copy",
      "EOF",
      "FROM docker.io/nginx:1.27",
      "COPY --from=build /app /usr/share/nginx/html",
      "COPY --from=0 /app/x /x",
      "COPY nginx.conf \\",
      "  /etc/nginx/nginx.conf",
    ].join("\n"),
  );
  const lines = text.split("\n");
  assert.deepEqual(lines.slice(0, 5), [
    "# syntax=docker/dockerfile:1",
    "ARG BASE=python:3.12",
    "FROM scratch AS mcp-context",
    "ADD context.tar /",
    "FROM ${BASE} AS build",
  ]);
  assert.ok(lines.includes("COPY --from=mcp-context / ."));
  assert.ok(lines.includes("COPY --from=mcp-context /requirements.txt /app/"));
  assert.ok(
    lines.includes(
      'COPY --from=mcp-context --chown=1000:1000 ["/src","/app/src/"]',
    ),
  );
  assert.ok(lines.includes("ADD https://example.org/x.tgz /opt/"));
  assert.ok(lines.includes("COPY --from=mcp-context /vendor.tar.gz /opt/"));
  assert.match(notes.join(" "), /vendor\.tar\.gz now copies the archive/);
  assert.ok(
    lines.includes(
      "RUN --mount=type=bind,source=scripts,target=/s,from=mcp-context sh /s/a.sh",
    ),
  );
  assert.ok(
    lines.includes(
      "RUN --mount=type=cache,target=/root/.cache pip install -r req.txt",
    ),
  );
  assert.ok(lines.includes("COPY <<EOF /etc/conf"));
  assert.ok(lines.includes("COPY not-a-copy"), "a heredoc body is left alone");
  assert.ok(lines.includes("COPY --from=build /app /usr/share/nginx/html"));
  assert.ok(lines.includes("COPY --from=1 /app/x /x"), "stage numbers shift");
  assert.ok(
    lines.includes("COPY --from=mcp-context /nginx.conf /etc/nginx/nginx.conf"),
  );
  assert.throws(
    () => rewriteDockerfile("FROM scratch AS mcp-context\n"),
    /already has a stage named mcp-context/,
  );
});

test("archive: a deterministic tar any tar reads, with modes, long names and excludes", async () => {
  const f = await platform();
  try {
    const src = join(f.dir, "many");
    const deep = join(src, "a".repeat(60), "b".repeat(60), "c".repeat(60));
    await mkdir(deep, { recursive: true });
    await mkdir(join(src, "node_modules"), { recursive: true });
    await mkdir(join(src, "empty"), { recursive: true });
    await writeFile(
      join(src, "Dockerfile"),
      "FROM docker.io/python:3.12\nCOPY . /app\n",
    );
    await writeFile(join(src, "run.sh"), "#!/bin/sh\necho hi\n");
    await chmod(join(src, "run.sh"), 0o755);
    await writeFile(join(src, "node_modules", "x.js"), "skip");
    await writeFile(join(src, "data.csv"), "skip");
    await writeFile(join(deep, "ü-long-name.txt"), "deep");
    await writeFile(join(src, ".dockerignore"), "*.csv\n");

    const one = join(f.dir, "one.tar");
    const two = join(f.dir, "two.tar");
    await writeTar(src, ["*.csv"], one);
    await writeTar(src, ["*.csv"], two);
    assert.deepEqual(await readFile(one), await readFile(two), "same bytes");

    const out = join(f.dir, "out");
    await mkdir(out);
    await run("tar", ["-xf", one, "-C", out]);
    const listed = (await run("tar", ["-tf", one])).stdout.split("\n");
    assert.ok(!listed.some((l) => l.includes("node_modules")));
    assert.ok(!listed.some((l) => l.includes("data.csv")));
    assert.ok(listed.includes("empty/"));
    assert.equal(
      await readFile(
        join(
          out,
          "a".repeat(60),
          "b".repeat(60),
          "c".repeat(60),
          "ü-long-name.txt",
        ),
        "utf8",
      ),
      "deep",
    );
    assert.equal((await stat(join(out, "run.sh"))).mode & 0o777, 0o755);

    // packBuild: the tar and the rewritten Dockerfile, side by side.
    const packed = await packBuild(src);
    assert.equal(packed.dockerfile, "Dockerfile");
    assert.match(
      await readFile(join(packed.dir, "Dockerfile"), "utf8"),
      /^FROM scratch AS mcp-context\nADD context\.tar \/\nFROM docker\.io\/python:3\.12\nCOPY --from=mcp-context \/ \/app\n$/,
    );
    assert.equal(packed.files, 4);
  } finally {
    await f.close();
  }
});

async function connect(f: any) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, "../dist/server.js")],
    env: {
      PATH: process.env.PATH!,
      CONSTRUCTOR_BASE_URL: f.config.baseUrl,
      CONSTRUCTOR_KEY_FILE: f.config.keyFile,
      CONSTRUCTOR_STATE_DIR: f.config.stateDir,
      CONSTRUCTOR_UPLOAD_SETTLE_SECONDS: "0",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "jobs", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

test("run_job by desk link uploads local_path as one archive and builds the rewritten Dockerfile, with no service warnings", async () => {
  const f = await platform();
  const app = join(f.dir, "suite");
  await mkdir(join(app, "tests"), { recursive: true });
  await writeFile(
    join(app, "Dockerfile"),
    "FROM docker.io/python:3.12\nCOPY . /app\nRUN cd /app && pytest -q\n",
  );
  for (let n = 0; n < 30; n++)
    await writeFile(
      join(app, "tests", `test_${n}.py`),
      `def test_${n}(): pass\n`,
    );
  const client = await connect(f);
  try {
    const r: any = await client.callTool({
      name: "run_job",
      arguments: {
        desk_url: `${f.config.baseUrl}/research/projects/${P}/desks/${D}`,
        build: { local_path: app, archive: true },
        wait_seconds: 0,
      },
    });
    const text = r.content[0].text;
    assert.equal(r.isError, undefined, text);
    assert.equal(r.structuredContent, undefined);
    assert.match(text, /\(job\)/);
    assert.match(text, /uploaded as one archive \(31 files/);
    assert.doesNotMatch(text, /EXPOSE/, "a job serves nothing");
    assert.ok(f.db.dav.has("suite/context.tar"));
    assert.ok(!f.db.dav.has("suite/tests"), "files go inside the archive");
    assert.match(
      f.db.dav.get("suite/Dockerfile").toString(),
      /^FROM scratch AS mcp-context\n/,
    );
    await eventually(() =>
      f.db.images.some(
        (i: any) =>
          i.name === "job-tests" && i.dockerfile === "/suite/Dockerfile",
      ),
    );
  } finally {
    await client.close();
    await f.close();
  }
});
