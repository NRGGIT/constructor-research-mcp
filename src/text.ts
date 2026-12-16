// The text of every tool result: the only thing the agent reads. The MCP sends no
// structuredContent by default (Claude Code and Codex show it to the agent instead of this
// text, as raw JSON), so the text carries what the agent acts on: real IDs, public URLs,
// statuses, what failed and how to read more. Values Constructor did not return read
// "unavailable"; nothing is guessed.
import { clock, duration } from "./diagnose.js";

/** Longest text for one result; lists beyond it are cut with a count. */
export const MAX_TEXT = 12000;
const NA = "unavailable";

const val = (v: unknown) =>
  v === undefined || v === null || v === "" ? NA : String(v);

/** Joins lines and cuts the result to MAX_TEXT, saying so. */
function finish(lines: (string | false | undefined | null)[]) {
  const out = lines.filter((l): l is string => !!l).join("\n");
  if (out.length <= MAX_TEXT) return out;
  const cut = out.slice(0, MAX_TEXT);
  const end = cut.lastIndexOf("\n");
  return `${end > 0 ? cut.slice(0, end) : cut}\n… cut to ${MAX_TEXT} characters; ask for less (one project or application) to see the rest.`;
}

/** Up to `max` items of a list, then a line saying how many more there are. */
function some<T>(items: T[], max: number, line: (x: T) => string[]) {
  const out = items.slice(0, max).flatMap(line);
  if (items.length > max)
    out.push(
      `  … and ${items.length - max} more; ask for one project or application to see them.`,
    );
  return out;
}

function volumes(s: any) {
  const v = (s.volumes ?? []).map(
    (x: any) =>
      `${x.mount_point ?? x.name}${x.size_gb ? ` (${x.size_gb} GB)` : ""}`,
  );
  return v.length ? ` volumes: ${v.join(", ")};` : "";
}

/**
 * When a service stops by itself: Constructor stops it when its run time, counted from its
 * last start, ends. Whether a stopped service ran out of time or was stopped is not reported.
 */
export function runTime(s: any) {
  const d = s.run_duration;
  const end = s.expires_at ? Date.parse(s.expires_at) : NaN;
  if (["running", "starting"].includes(s.status)) {
    if (d === "unlimited") return " runs until stopped (run time unlimited);";
    if (!isNaN(end))
      return ` stops by itself at ${clock(s.expires_at)} (in ${duration((end - Date.now()) / 1000)}; run time ${val(d)});`;
    return d ? ` run time ${d};` : "";
  }
  if (s.status === "stopped" && !isNaN(end) && end <= Date.now())
    return ` its run time${d ? ` (${d})` : ""} ended at ${clock(s.expires_at)}, unless it was stopped earlier; start_app starts it again;`;
  return d ? ` run time ${d};` : "";
}

/** One line for a service of an application, as get_deployment returns it. */
function serviceLine(s: any) {
  const id = s.id ?? s.service_id;
  const name = s.name ?? s.service_name;
  return `  - service ${val(name)} (service_id: ${val(id)}): status ${val(s.status)};${runTime(s)} image_id ${val(s.image_id)};${volumes(s)} public URL: ${s.public_url ?? "none (no public port)"}`;
}

/** An application with its services; for update_app the agent needs all of these IDs. */
function applicationLines(a: any, project?: string) {
  const id = a.id ?? a.application_id;
  const name = a.name ?? a.application_name;
  return [
    `- application ${val(name)} (application_id: ${val(id)}${project ? `, project_id: ${project}` : ""})`,
    ...((a.services ?? []).length
      ? some(a.services, 30, (s) => [serviceLine(s)])
      : ["  - no services"]),
  ];
}

const UPDATE_HINT =
  "To change an application, call update_app with project_id (or desk_url), application_id and the services to change; existing services keep their IDs and volumes. To change only how long services run, call update_app with application_id and run_duration.";

/** The owner's running services against their limit. */
const counts = (r: any) =>
  r?.running !== undefined
    ? `Running services of the project owner (all their projects): ${r.running} of ${r.limit} allowed at a time.`
    : undefined;

/** get_deployment with no arguments: every project with deployment on. */
function overview(r: any) {
  return finish([
    r.summary,
    ...some(r.projects ?? [], 40, (p: any) => [
      `Project ${val(p.project_name)} (project_id: ${val(p.project_id)})${p.error ? `: applications could not be loaded (${p.error})` : ""}`,
      ...(p.applications ?? []).flatMap((a: any) => applicationLines(a)),
      ...(p.applications && !p.applications.length
        ? ["- no applications"]
        : []),
    ]),
    r.projects_without_deployment?.length
      ? `Projects without deployment: ${r.projects_without_deployment.length}.`
      : undefined,
    UPDATE_HINT,
  ]);
}

/** get_deployment with a project: its desks, images and applications. */
function project(r: any) {
  return finish([
    `Project ${r.project_id}.`,
    counts(r.running_services),
    r.run_time?.note
      ? `Run time (owner: ${r.run_time.owner_plan}; allowed: ${r.run_time.allowed.join(", ")}): ${r.run_time.note}`
      : undefined,
    `Applications (${r.applications.length}):`,
    ...(r.applications.length
      ? some(r.applications, 30, (a: any) => applicationLines(a))
      : ["- none"]),
    r.desks?.length
      ? `Desks: ${r.desks.map((d: any) => `${val(d.name)} (desk_id: ${val(d.id)}, ${val(d.state)})`).join("; ")}.`
      : undefined,
    r.images?.length
      ? `Images (${r.images.length}): ${r.images
          .slice(0, 30)
          .map(
            (i: any) =>
              `${val(i.name)} (image_id: ${val(i.id)}, ${val(i.build_status)})`,
          )
          .join(
            "; ",
          )}${r.images.length > 30 ? `; … ${r.images.length - 30} more` : ""}.`
      : undefined,
    UPDATE_HINT,
  ]);
}

/** get_deployment with project and application_id. */
function application(r: any) {
  return finish([
    `Project ${val(r.project_id)}.`,
    ...applicationLines(r),
    UPDATE_HINT,
  ]);
}

function images(r: any) {
  return finish([
    `${r.total} image${r.total === 1 ? "" : "s"}:`,
    ...some(r.results ?? [], 60, (i: any) => [
      `- ${val(i.name)} (image_id: ${val(i.id)}): ${val(i.build_status)}${i.source === "external" ? `, external ${val(i.reference)}` : i.dockerfile ? `, ${i.dockerfile}${i.desk_name ? ` on desk ${i.desk_name}` : ""}` : ""}`,
    ]),
  ]);
}

/** ", no new line for N min …" for a live build log that has been quiet for two minutes. */
function quiet(last?: string) {
  const seconds = last ? (Date.now() - Date.parse(last)) / 1000 : 0;
  return seconds >= 120
    ? `; no new line for ${duration(seconds)}: a long step may print nothing, or the stream stalled and the MCP reconnects`
    : "";
}

/** A build of this deployment: status, age, log coverage and steps with their durations. */
function buildLines(b: any, running: boolean) {
  const age =
    running && b.requested_at
      ? `, requested ${duration((Date.now() - Date.parse(b.requested_at)) / 1000)} ago`
      : "";
  const log = b.log ?? {};
  const coverage =
    log.coverage === "complete"
      ? `build log followed to its end (${log.lines_kept} lines kept)`
      : log.coverage === "live"
        ? `build log live (${log.lines_kept} lines so far${quiet(log.last_line_at)})`
        : log.coverage === "partial"
          ? `build log may be incomplete (${log.lines_kept} lines kept)`
          : "no build log captured";
  const out = [
    `  - build ${val(b.service)}: image ${val(b.name)} (image_id: ${val(b.id)}) ${val(b.build_status)}${age}; ${coverage}.`,
  ];
  const st: any[] = log.steps ?? [];
  if (st.length)
    out.push(
      `    steps (from log timestamps; estimates, pull time included): ${st
        .map(
          (s) =>
            `${s.step} ${s.last && running ? `running for ${duration(s.seconds)} so far` : duration(s.seconds)}`,
        )
        .join(" | ")}`,
    );
  return out;
}

/** A finished run_job: exit code and where it came from, its marked result lines, its image. */
function jobLines(j: any) {
  if (!j) return [];
  const out = [
    `Job: exit code ${j.exit_code ?? "not reported"}${j.exit_code === null ? "" : j.exit_from === "job" ? " (from its JOB-EXIT line)" : " (from the build)"}; job log ${j.log_coverage}; image ${j.image_deleted ? "deleted" : "kept"}.`,
  ];
  if (j.result?.length)
    out.push(
      `Result lines (JOB-RESULT${j.result_omitted ? `; ${j.result_omitted} earlier left out` : ""}):`,
      ...j.result.map((l: string) => `    ${l}`),
    );
  // A failing test prints its output before the builder's error line.
  else if (j.log_tail?.length)
    out.push(
      "No JOB-RESULT lines; last log lines:",
      ...j.log_tail.map((l: string) => `    ${l}`),
    );
  return out;
}

/** deploy_app, update_app, build_image, start/stop and get_deployment(deployment_id). */
export function deployment(r: any) {
  const running = r.execution === "background" || r.status === "building";
  const elapsed =
    typeof r.elapsed_seconds === "number"
      ? `${running ? "running for" : "took"} ${duration(r.elapsed_seconds)}`
      : undefined;
  const f = r.failure;
  const lines: (string | undefined | false)[] = [
    `Deployment ${r.deployment_id} (${val(r.operation)}): ${r.status}${elapsed ? `, ${elapsed}` : ""}.`,
    r.operation === "build" || r.operation === "job"
      ? `Project ${val(r.project_id)}.`
      : `Project ${val(r.project_id)}; application ${r.application_name ? `${r.application_name} ` : ""}(application_id: ${r.application_id ?? "not created yet"}).`,
    r.message,
    ...jobLines(r.job),
  ];
  const svcs: any[] = r.services ?? [];
  if (svcs.length) {
    lines.push("Services (as Constructor reports them now):");
    for (const s of svcs.slice(0, 30)) {
      const image =
        s.attempted_image_id === undefined
          ? `image_id ${val(s.image_id)}`
          : s.runs_attempted_image
            ? `runs the image this deployment built (${s.image_id})`
            : `runs image ${val(s.image_id)}, NOT the image this deployment attempted (${s.attempted_image_id})`;
      const ready = r.readiness_checks?.[s.name];
      lines.push(
        `  - ${val(s.name)} (service_id: ${val(s.id)}): ${val(s.status)};${runTime(s)} ${image};${volumes(s)} public URL: ${s.public_url ?? "none (no public port)"}${ready ? `; answered ${ready.status === null ? "nothing" : `HTTP ${ready.status}`}` : ""}${s.restarts_seen ? `; ${s.restarts_seen} restart(s) seen` : ""}`,
      );
    }
    if (svcs.length > 30)
      lines.push(`  … and ${svcs.length - 30} more services.`);
  } else if (r.application_id)
    lines.push(
      "Services: unavailable (Constructor did not return the application).",
    );
  const builds: any[] = r.images ?? [];
  if (builds.length) {
    lines.push("Builds of this deployment:");
    for (const b of builds) lines.push(...buildLines(b, running));
  }
  const attempts = Object.entries(r.build_attempts ?? {}) as [string, any[]][];
  // Earlier attempts; the current image's outcome is in the build list and the failure.
  const current = new Set(builds.map((b) => b.id));
  for (const [service, list] of attempts)
    for (const a of list.filter((a) => !current.has(a.image_id)))
      lines.push(
        `  - failed build of ${service}: ${val(a.image_name)} (image_id: ${a.image_id}), cause ${a.cause}: ${a.reason}${a.next ? `; ${a.next}` : ""}.`,
      );
  if (f) {
    lines.push(
      `Failure: stage ${val(f.stage)}${f.service ? `, service ${f.service}` : ""}${f.image_id ? `, image ${val(f.image_name)} (image_id: ${f.image_id})` : ""}${f.dockerfile ? `, Dockerfile ${f.dockerfile}` : ""}${f.cause ? `; cause ${f.cause}${f.cause_reason ? ` (${f.cause_reason})` : ""}` : ""}.`,
    );
    if (f.diagnostics?.length) {
      lines.push(
        `Errors from the ${["build", "job"].includes(f.stage) ? "build" : "service"} log (${f.diagnostics_found} found${f.diagnostics_omitted ? `, ${f.diagnostics_omitted} left out` : ""}):`,
        ...f.diagnostics.map((l: string) => `    ${l}`),
      );
    } else if (f.log_tail?.length && !r.job)
      lines.push(
        "Last log lines:",
        ...f.log_tail.slice(-20).map((l: string) => `    ${l}`),
      );
    if (f.log_coverage)
      lines.push(
        `Log coverage: ${f.log_coverage}${f.log_coverage === "complete" ? "" : f.log_coverage === "none" ? " (nothing was captured)" : " (diagnostics may be missing lines)"}.`,
      );
    if (f.logs_hint) lines.push(f.logs_hint);
  }
  const l = r.running_limit;
  if (r.status === "running_limit" && l) {
    lines.push(
      `Running services: ${l.running} of ${l.limit} allowed at a time for the project owner${l.plan ? ` (${l.plan} account)` : ""}; this deployment needs ${l.needed.length} more (${l.needed.join(", ")}).`,
    );
    if (l.services?.length) {
      lines.push("Running now, soonest to stop first:");
      for (const s of l.services)
        lines.push(
          `  - ${val(s.project_name)} / ${val(s.application_name)} / ${s.service_name} (project_id: ${s.project_id}, application_id: ${s.application_id}, service_id: ${s.service_id}): ${s.status};${runTime(s)} public URL: ${s.public_url ?? "none"}`,
        );
    }
    if (l.not_visible)
      lines.push(
        `${l.not_visible} more running in projects this key cannot list.`,
      );
    lines.push(
      "Options to offer the user:",
      ...(l.options ?? []).map((o: string, n: number) => `  ${n + 1}. ${o}`),
    );
  }
  if (
    r.run_time?.note &&
    ["started", "updated", "running_limit"].includes(r.status)
  )
    lines.push(
      `Run time (owner: ${r.run_time.owner_plan}; allowed: ${r.run_time.allowed.join(", ")}): ${r.run_time.note}`,
    );
  if (r.volumes_to_wipe?.length)
    lines.push(
      `Volumes that would lose data: ${r.volumes_to_wipe.join("; ")}.`,
    );
  if (r.status === "started" && r.readiness)
    lines.push(`Readiness: ${r.readiness}.`);
  if (r.next_action) lines.push(`Next: ${r.next_action}`);
  return finish(lines);
}

/** The text an agent reads for a tool's result. */
export function render(result: any): string {
  if (typeof result?.text === "string") return result.text;
  if (result?.deployment_id && result.status) return deployment(result);
  if (Array.isArray(result?.projects)) return overview(result);
  if (result?.project_id && Array.isArray(result.applications))
    return project(result);
  if (result?.id && result.project_id && Array.isArray(result.services))
    return application(result);
  if (Array.isArray(result?.results) && typeof result.total === "number")
    return images(result);
  if (result?.status)
    return finish([
      `${result.status}${result.message ? `: ${result.message}` : ""}`,
      result.next_action ? `Next: ${result.next_action}` : undefined,
    ]);
  // Anything else: the data itself, bounded.
  return finish([JSON.stringify(result, null, 1)]);
}
