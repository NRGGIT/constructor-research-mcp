// What a build or service log says, for an agent that reads only text: the errors in it, how
// long each build step took, and whether a rebuild could help. Everything here works on the
// lines the MCP kept (LogFollower); Constructor itself reports no stages, timings or causes.

const STAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) ?/;

/**
 * Masks what looks like a secret in a log line: access keys, bearer tokens, credentials in
 * URLs and NAME=value pairs whose name says token, secret, password or key. Applied to every
 * line the MCP keeps, so neither tool output nor the files in the state directory carry them.
 */
export function redact(line: string) {
  return line
    .replace(/\brk-[A-Za-z0-9_-]{6,}/g, "rk-…")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 …")
    .replace(/(:\/\/[^\s/:@]+):[^\s/@]+@/g, "$1:…@")
    .replace(
      /\b([A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1$2…",
    );
}

/** The time of a kept line, if stamped. */
export const stampOf = (line: string) => STAMP.exec(line)?.[1];
/** A kept line without its time stamp. */
export const text = (line: string) =>
  line.replace(STAMP, "").replace(/^#\d+ \d+(\.\d+)? /, "");

/** Where an error block starts; the lines after it, up to a blank one or the next block, belong to it. */
const START = [
  /^error(\[E\d+\])?: /, // rustc, cargo
  /^error: could not compile/,
  /\berror TS\d+:/, // tsc
  /^(npm (ERR!|error)|ERR_PNPM_|error Command failed|yarn error)/i,
  /^Traceback \(most recent call last\):/,
  /^(SyntaxError|TypeError|ReferenceError|ModuleNotFoundError|ImportError|NameError): /,
  /^[\w./-]+\.(go|py|ts|tsx|js|java|kt|c|cc|cpp|h|cs|rb|php):\d+(:\d+)?: (fatal )?error/i,
  /^\S+\.java:\d+: error:/,
  /\b(FATAL|ERROR)\b[: ]/,
  /\b(failed to solve|did not complete successfully|returned a non-zero code|exit code: [1-9]\d*|exit status [1-9]\d*|executor failed running)/i,
  /^Error: /,
  /^(COPY|ADD) failed|failed to compute cache key|no such file or directory/i,
  /\b(Killed|OOMKilled|out of memory|Cannot allocate memory)\b|exit code:? 137\b/i,
];
/** Lines that continue a block: compiler context, code frames and notes. */
const CONTINUE = /^(\s+|-->|\s*\||\s*= (note|help)|\s*\^|\s*at\s|\d+ \|)/;
const NOISE =
  /^(warning(\[\w+\])?: |\s*Compiling |\s*Downloaded |\s*Downloading )/;

export interface Diagnostics {
  /** Error excerpts, oldest first, at most `blocks` blocks and `chars` characters. */
  lines: string[];
  /** Error blocks found, and how many were left out to keep the excerpt short. */
  found: number;
  omitted: number;
}

/**
 * Every error the log shows, not only the last lines: compiler errors with their location
 * lines, failed Dockerfile steps, tracebacks. Bounded, so a long log cannot flood the reply;
 * when blocks are left out, the first and the last ones are kept (the first error is usually
 * the cause, the last says which step failed).
 */
export function diagnostics(
  lines: string[],
  { blocks = 12, perBlock = 8, chars = 4000 } = {},
): Diagnostics {
  const all: string[][] = [];
  let current: string[] | undefined;
  const seen = new Set<string>();
  for (const raw of lines) {
    const line = text(raw).trimEnd();
    if (!line.trim()) {
      current = undefined;
      continue;
    }
    if (NOISE.test(line)) {
      current = undefined;
      continue;
    }
    if (START.some((r) => r.test(line))) {
      const key = line.replace(/\s+/g, " ");
      if (seen.has(key)) {
        current = undefined;
        continue;
      }
      seen.add(key);
      current = [line];
      all.push(current);
      continue;
    }
    if (current && CONTINUE.test(line) && current.length < perBlock)
      current.push(line);
    else if (current && !CONTINUE.test(line)) current = undefined;
  }
  // Keep the first blocks and the last two when there are too many.
  let kept = all;
  if (all.length > blocks)
    kept = [...all.slice(0, blocks - 2), ...all.slice(-2)];
  // The builder's own "Error: ..." line names the failed step or the cause: it comes first.
  kept = [
    ...kept.filter((b) => /^Error: /.test(b[0])),
    ...kept.filter((b) => !/^Error: /.test(b[0])),
  ];
  const out: string[] = [];
  let size = 0;
  let used = 0;
  for (const block of kept) {
    const cost = block.reduce((n, l) => n + l.length + 1, 0);
    if (size + cost > chars && used) break;
    out.push(...block.map((l) => (l.length > 400 ? l.slice(0, 400) + "…" : l)));
    size += cost;
    used++;
  }
  return { lines: out, found: all.length, omitted: all.length - used };
}

/**
 * Why a build failed, as far as its log tells:
 * - compile: the sources do not build (compiler errors). A rebuild of the same sources fails
 *   the same way, so the MCP does not rebuild on its own.
 * - transient: pulling, network or builder trouble, or files that had not reached the
 *   builder yet. One automatic rebuild may help.
 * - memory: the build ran out of memory (Killed, exit 137). The same build fails the same way.
 * - image_name: the builder could not resolve a short base image name (FROM user/image). The
 *   registries.conf it mentions made this look like a pull problem; a rebuild cannot help.
 * - unknown: no log, or nothing in it the MCP recognises.
 */
export type FailureKind =
  "compile" | "transient" | "memory" | "image_name" | "unknown";
const MEMORY =
  /\b(OOMKilled|out of memory|Cannot allocate memory|heap out of memory)\b|exit (code|status):? 137\b|signal: killed|^Killed$/i;
const SHORT_NAME =
  /short-name .* did not resolve|unqualified-search registries|did not resolve to an alias/i;
const TRANSIENT = [
  /spurious network error|failed to (download|fetch)|could ?n[o']t resolve host|ETIMEDOUT|ECONNRESET|EAI_AGAIN/i,
  /i\/o timeout|connection (reset|refused)|TLS handshake timeout|context deadline exceeded|temporary failure in name resolution|no such host/i,
  /toomanyrequests|rate limit|\b50[234]\b.*(Service Unavailable|Bad Gateway|Gateway Time-?out)|unexpected EOF/i,
  /registries\.conf|error (pulling|initializing) image|failed to pull|pull access denied|manifest unknown|error creating overlay mount|no space left on device/i,
  /(COPY|ADD) failed|failed to compute cache key|"\/[^"]+": not found|stat .*: no such file or directory/i,
];
const COMPILE = [
  /^error\[E\d+\]: /, // rustc; a bare "error:" is also cargo's network trouble
  /\berror TS\d+:/,
  /^[\w./-]+\.(go|java|kt|c|cc|cpp|h|cs|ts|tsx|js):\d+(:\d+)?: (fatal )?error/i,
  /^\S+\.java:\d+: error:/,
  /^(SyntaxError|TypeError|ReferenceError): /,
  /Failed to compile|Build failed with \d+ errors?|error: could not compile/i,
];
export function classify(lines: string[]): {
  kind: FailureKind;
  reason: string;
} {
  if (!lines.length)
    return {
      kind: "unknown",
      reason:
        "no build log was captured; that usually means builder trouble, not the sources",
    };
  const plain = lines.map(text);
  const hit = (patterns: RegExp[]) =>
    plain.find((l) => patterns.some((r) => r.test(l)));
  const name = hit([SHORT_NAME]);
  if (name) {
    const image = /short-name "([^"]+)"/.exec(name)?.[1];
    return {
      kind: "image_name",
      reason: `the builder could not resolve the short image name${image ? ` ${image}` : ""}; write it with its registry, e.g. FROM docker.io/${image ?? "<user>/<image>"}`,
    };
  }
  const memory = hit([MEMORY]);
  if (memory)
    return {
      kind: "memory",
      reason: `the build ran out of memory (${memory.trim().slice(0, 120)}); build with less parallelism (cargo build -j 2, NODE_OPTIONS=--max-old-space-size=2048)`,
    };
  const compile = hit(COMPILE);
  if (compile)
    return {
      kind: "compile",
      reason: `the log shows a compile error (${compile.trim().slice(0, 160)})`,
    };
  const transient = hit(TRANSIENT);
  if (transient)
    return {
      kind: "transient",
      reason: `the log points to a pull, network, builder or file-transfer problem (${transient.trim().slice(0, 160)})`,
    };
  return {
    kind: "unknown",
    reason: plain.some((l) => START.some((r) => r.test(l)))
      ? "the log shows errors, but not whether a rebuild could help"
      : "the log shows no error the MCP recognises",
  };
}

export interface Step {
  step: string;
  at: string;
  /** Seconds until the next step started, or until the last line for the last step. */
  seconds: number;
  /** The last step ran until the log ended (its duration may be cut short). */
  last?: boolean;
}
/**
 * Build steps and how long each took, from the stamps of the kept lines: "STEP 2/9: RUN …"
 * (buildah), "Step 2/9 : RUN …" (docker) and "#7 [2/9] RUN …" (BuildKit). An estimate:
 * Constructor reports no build stages, and a step's time includes pulling its base image.
 */
export function steps(lines: string[], max = 15): Step[] {
  const found: { step: string; at: string }[] = [];
  const header =
    /^(STEP \d+\/\d+: .*|Step \d+\/\d+ : .*|#\d+ \[(?:[\w-]+ )?\d+\/\d+\] .*)$/;
  let lastStamp: string | undefined;
  for (const raw of lines) {
    const at = stampOf(raw);
    if (at) lastStamp = at;
    const line = text(raw).trim();
    if (!at || !header.test(line)) continue;
    const step = line.replace(/^#\d+ /, "");
    if (found.some((f) => f.step === step)) continue;
    found.push({
      step: step.length > 120 ? step.slice(0, 120) + "…" : step,
      at,
    });
  }
  const out = found.map((f, n) => {
    const end = found[n + 1]?.at ?? lastStamp ?? f.at;
    return {
      ...f,
      seconds: Math.max(
        0,
        Math.round((Date.parse(end) - Date.parse(f.at)) / 1000),
      ),
      ...(n === found.length - 1 ? { last: true } : {}),
    };
  });
  // The longest steps matter most when there are many.
  if (out.length <= max) return out;
  const keep = new Set(
    [...out]
      .sort((a, b) => b.seconds - a.seconds)
      .slice(0, max)
      .map((s) => s.at + s.step),
  );
  return out.filter((s) => keep.has(s.at + s.step));
}

/** "5m 11s", "42s", "1h 3m". */
export function duration(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** "2026-12-09 18:40 UTC": a moment an agent can repeat to the user. */
export function clock(iso: string) {
  const d = new Date(iso);
  return isNaN(+d)
    ? iso
    : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** What to tell the agent when a service log shows the service ran out of memory. */
export function outOfMemory(lines: string[]) {
  const hit = lines.map(text).find((l) => MEMORY.test(l));
  return hit
    ? `The log shows it ran out of memory (${hit.trim().slice(0, 120)}): set hardware.ram_gb higher. See guide hardware.`
    : undefined;
}

/** Lines a job prints to report its result; the MCP returns them in full (bounded). */
const RESULT_LINE = /^JOB-RESULT:\s?(.*)$/;
const RESULT_BEGIN = /^JOB-RESULT-BEGIN\b/;
const RESULT_END = /^JOB-RESULT-END\b/;
/** The job's own exit code, for a Dockerfile that keeps the build green: echo "JOB-EXIT: $?". */
const JOB_EXIT = /^JOB-EXIT:\s*(\d+)\s*$/;
/** buildah/docker: the exit status of the step that failed. */
const STEP_EXIT = /\bexit (?:status|code):? (\d+)\b/i;

export interface JobResult {
  /** 0 when the build succeeded and no JOB-EXIT said otherwise; null when unknown. */
  exit_code: number | null;
  /** Where the exit code came from. */
  exit_from: "job" | "build";
  /** Lines the job marked with JOB-RESULT: or between JOB-RESULT-BEGIN and JOB-RESULT-END. */
  result: string[];
  /** Marked lines left out to keep the result short. */
  result_omitted: number;
}

/**
 * What a job printed in its build log: its marked result lines and its exit code. A job
 * whose step fails ends the build with "exit status N"; a job that must report results even
 * when tests fail ends its step with echo "JOB-EXIT: $?" and keeps the build green.
 */
export function jobResult(
  lines: string[],
  built: boolean,
  { max = 200, chars = 8000 } = {},
): JobResult {
  const plain = lines.map((l) => text(l).trimEnd());
  const marked: string[] = [];
  let open = false;
  let own: number | undefined;
  let step: number | undefined;
  for (const l of plain) {
    const t = l.trim();
    const exit = JOB_EXIT.exec(t);
    if (exit) own = Number(exit[1]);
    const failed = STEP_EXIT.exec(t);
    if (failed) step = Number(failed[1]);
    if (RESULT_BEGIN.test(t)) open = true;
    else if (RESULT_END.test(t)) open = false;
    else if (open) marked.push(l);
    else {
      const m = RESULT_LINE.exec(t);
      if (m) marked.push(m[1]);
    }
  }
  // The last lines matter most when there are too many.
  let kept = marked.slice(-max);
  while (kept.join("\n").length > chars) kept = kept.slice(1);
  return {
    exit_code: own ?? (built ? 0 : (step ?? null)),
    exit_from: own === undefined ? "build" : "job",
    result: kept,
    result_omitted: marked.length - kept.length,
  };
}
