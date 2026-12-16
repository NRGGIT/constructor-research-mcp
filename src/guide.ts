// Everything the MCP tells an agent about how to work with it, in one place. The server
// instructions hold only the core rules; the rest is read on demand with the guide tool, and
// tool descriptions, schema descriptions and next_action texts point to a topic instead of
// repeating it. A rule lives in exactly one place here: change it here, not in a copy.
import { z } from "zod";
import type { LocalDesk } from "./desk.js";

/** Longest core instructions; Claude Code cuts server instructions at about 4,100 characters. */
export const CORE_BUDGET = 2000;
/** Longest tool description. */
export const DESCRIPTION_BUDGET = 400;
/** Longest next_action, without the wait command it may carry. */
export const NEXT_BUDGET = 300;

const WHERE =
  "Where: use the project or desk the user named (a desk link goes in desk_url). If they named none, do not ask: call deploy_app with project_name (one to three words) and tell the user a new project was created. Never pick an existing project yourself.";

/** Where to act, inside the Constructor desk this MCP runs in. */
const whereInDesk = (d: LocalDesk) =>
  `Where: this MCP runs inside Constructor desk ${d.deskId} of project ${d.projectId}, and that desk's disk is the local folder ${d.root}. Edit files there with your own tools; tools use this desk by default (guide where_to_act).`;

/** The server instructions: the rules an agent needs before its first call, most important first. */
export function core(desk?: LocalDesk) {
  return [
    "Key: the user sets their access key outside the chat. On needs_key, pass the result's instructions to the user. Never ask for the key, read the key file or call Constructor's API yourself; if the tools cannot do something, tell the user.",
    desk ? whereInDesk(desk) : WHERE,
    "Ask the user once, for the whole list, before replacing, renaming or deleting files or resources: those tools return confirm_required first. Creating folders and uploading new files need no question.",
    "Deploy: one deploy_app or update_app for the whole app; build.local_path uploads the folder with the Dockerfile first. The MCP builds, links and starts services in the background; never do those steps yourself.",
    "Wait: run the wait command that next_action names; it returns within 9 minutes (exit 3: run it again). Without a shell, call get_deployment with wait_seconds=45 until it is finished. When the user asked for a deployment, answer when it is finished: the public URL, or the failed stage and its errors. A result that needs the user (needs_key, confirm_required, desk_choice_required, running_limit) ends the wait: ask them.",
    "Running limit: stop nothing the user did not choose. On running_limit, tell the user what is running and offer the listed options; with no user to ask, report it to whoever started you.",
    "Run time: services stop by themselves when run_duration ends (default 6h); tell the user when.",
    "Started is not ready: the result says whether the public URL answers.",
    "Tests and other one-off tasks: run_job, not a deployed service.",
    `More rules, read when needed: guide(topic) with ${TOPIC_NAMES.join(", ")}. Results name the topic that applies.`,
  ].join("\n");
}

/** The topics of the guide tool. Each one is the only home of its rules. */
export const TOPICS = {
  dockerfile: [
    "One Dockerfile per service, named Dockerfile or <name>.dockerfile; docker-compose is not supported.",
    "The build context is the folder that holds the Dockerfile, as in a local docker build there. The Dockerfile builds everything itself: no setup script the user runs before the build.",
    "The app listens on 0.0.0.0 on a fixed port and EXPOSEs it. A service has at most one public port.",
    "Other services of the app are reached through references in environment_variables ({service, port}), never localhost; do not bake compose-style hosts (db:5432) into ENV. localhost is fine for a process inside the same container, such as a test database.",
    "Files uploaded to a desk lose the executable bit: RUN chmod 0755 any script you COPY and run.",
    "Write base images with their registry, e.g. FROM docker.io/axllent/mailpit:v1.21: the builder may not resolve a short name like axllent/mailpit.",
    "nginx: use only the IPv4 listen line (no listen [::]).",
    "If docker is available locally, build and run the image there first; it is faster than a failed remote build.",
    "The MCP checks each Dockerfile before building and lists warnings in the result.",
  ],
  images: [
    "A service can run a public registry image unchanged: services[].image = repo:tag (prefer a fixed tag over latest).",
    "If the project already has that image (list_images shows source and reference), it is used; otherwise the MCP adds it as an external image, with no desk and no build.",
    "Constructor checks it at once (public, linux/amd64, tag exists); a refusal returns image_refused with the reason: tell the user.",
    "The service's port must be the one the image listens on. To add files or change the image, build your own Dockerfile FROM it.",
  ],
  volumes: [
    "A volume is a persistent disk of one service, 1 to 2000 GB (size_gb); services cannot share one.",
    "Its data survives restarts and image changes, and is wiped when the service is deleted or the volume is removed or changed (name, mount_point or size_gb).",
    "On update, omit volumes to keep them; a supplied list replaces the current one. A change that wipes data returns confirm_required: ask the user, then repeat with confirm_volume_wipe=true.",
  ],
  files: [
    "build.local_path in deploy_app, update_app or run_job uploads that folder, then builds; files matched by its .dockerignore are skipped. sync_files uploads without building.",
    "Only new and changed files are sent (size and SHA-256); nothing on the disk is deleted. Replacing existing files needs confirm=true, after the user approved the list.",
    "Always skipped: .git, node_modules, .env, .venv, __pycache__, .DS_Store and files over 100 MB.",
    "A large folder may take several calls: on in_progress, repeat the same call; finished files are skipped.",
    "For thousands of files, set build.archive=true: the folder goes up as one tar file and the Dockerfile's COPY and ADD read from it. An ADD of a local .tar or .zip then copies the file without unpacking it.",
    "After a needs_upload pause: upload with sync_files, then get_deployment with files_uploaded=true.",
  ],
  hardware: [
    "Leave hardware out for ordinary web apps: the default is used and existing services keep theirs.",
    "Set minimums (cpu, ram_gb, gpu) when the service needs more: test suites, compilers or a database inside one container, models or large data in memory, a GPU. The smallest option that meets them is chosen; get_deployment with desk_url lists hardware_options.",
    "Exit code 137 or 'Killed' in a log means out of memory: raise ram_gb. A build that runs out of memory needs less parallelism (cargo build -j 2, NODE_OPTIONS=--max-old-space-size=2048).",
  ],
  run_time: [
    "Every service stops by itself when its run_duration ends, counted from each start. New services get 6h; existing ones keep theirs.",
    "A trial owner can choose 2h, 6h or 12h; other owners also 24h, 3d or unlimited. Results list what the owner may choose.",
    "Pass run_duration when the user said how long the app should stay up; otherwise use the default and tell the user when the app stops and which longer run times they may choose.",
    "update_app with application_id and run_duration changes only the run time: no rebuild, no restart. start_app starts a stopped service again.",
  ],
  running_limit: [
    "The project owner may run only a few services at a time across all their projects (3 on trial, 10 otherwise by default; Constructor support can raise it).",
    "A deployment over the limit waits as running_limit before building, with the running services and the options to offer.",
    "Stop nothing the user did not choose, even services that look idle: they may belong to the user or to other agents.",
    "With a user: tell them what is running and offer the options. Without one (a background thread or a job): report it to whoever started you and wait.",
    "To wait for a free place, call get_deployment with the deployment_id and wait_seconds=45 (it re-checks while it waits), or run the wait command (exit 5: still waiting for a place). The deployment continues where it stopped.",
    "stop_app with deployment_id cancels a deployment that is still waiting or building (nothing resumes it later) and stops the services it started. A paused deployment continues only when someone checks it by its ID.",
  ],
  waiting: [
    "Every deploy, update, build, start and stop runs in the background in the MCP.",
    "Wait command (from next_action): run it in the foreground and do not pipe it; it returns within 9 minutes and prints the result. Exit codes: 0 finished, 2 failed or needs the user, 3 still running (run it again), 5 waiting for a free place under the running limit. --json prints JSON; progress goes to stderr.",
    "Without a shell: get_deployment with deployment_id and wait_seconds=45, again until it is finished.",
    "resume=false only observes a deployment that another process runs; wait_seconds still waits, and the call returns when its status changes.",
  ],
  logs: [
    "Failed results already list the errors found in the whole kept log; get_logs shows more (image_id, service_id or deployment_id; up to 500 lines).",
    "Constructor serves logs only live. The MCP follows the builds and services it starts and keeps their last 2000 lines on this machine for 14 days.",
    "Lines of an earlier container stay above a '--- new container' marker; restarts_seen counts them. An empty log of a running service usually means a crash loop.",
  ],
  failures: [
    "Tell the user the failed stage and service and the errors the result lists, with how much of the log was captured.",
    "A build that failed for a likely transient reason, or with no log, is rebuilt once automatically. A compile error, out-of-memory or bad image name is not: fix it and repeat the call with deployment_id and the service.",
    "To retry after a fix, call deploy_app or update_app with deployment_id and the changed services; builds that succeeded are kept.",
    "Do not investigate with browser or debugging tools.",
  ],
  test_jobs: [
    "run_job runs tests or another one-off task as an image build: its RUN steps do the work and the build log is the result. It takes no running-service place, and its image is deleted afterwards (keep_image=true keeps it).",
    'A failing RUN step ends the build; the result is its exit code and errors. To report results even when tests fail, end the step with echo "JOB-EXIT: $?": the build stays green and that code is the result.',
    "Mark result lines with JOB-RESULT: <text>, or print them between JOB-RESULT-BEGIN and JOB-RESULT-END lines. Only the last 2000 log lines are kept, so print the summary last (pytest -q --tb=short).",
    "Exit code 0 with no test output and no result lines means the tests did not run: say so, never report it as a pass.",
    "A job runs on the image builder: hardware does not apply, ephemeral_build_disk_size_gb sizes its disk. If it runs out of memory, lower the parallelism (pytest -n 2, cargo -j 2).",
    "A test database or other helper runs inside the same RUN step (it may use localhost there). A job that must serve on a port is a deploy_app service instead: read the result, then stop_app with the deployment_id at once.",
  ],
  where_to_act: [
    "Use the project or desk the user named, now or earlier in the conversation. A desk link (browser address with /projects/<project>/desks/<desk>) goes in desk_url.",
    "deploy_app with project_name creates a new project with deployment on.",
    "Given only project_id, the MCP uses the project's only desk (or creates one for a deploy). With several desks it returns desk_choice_required with their links: ask the user which one.",
    "get_deployment with no arguments lists every application with its project_id, application_id and service IDs.",
    "Inside a Constructor desk (VS Code in Constructor Research), its disk is the local project folder: edit files there and do not use sync_files, list_files, create_folder, move_path or delete_path for it. Builds name the Dockerfile by its path inside that folder; nothing is uploaded.",
  ],
} as const;

export type Topic = keyof typeof TOPICS;
export const TOPIC_NAMES = Object.keys(TOPICS) as Topic[];

export const guideInput = z.strictObject({
  topic: z.enum(TOPIC_NAMES as [Topic, ...Topic[]]),
});

/** The text of one topic, as the guide tool returns it. */
export function guide(topic: Topic, desk?: LocalDesk) {
  const lines: string[] = [...TOPICS[topic]];
  if (topic === "where_to_act" && desk)
    lines.unshift(
      `This MCP runs inside desk ${desk.deskId} of project ${desk.projectId}; its disk is ${desk.root}. Pass desk_url only when the user names another desk.`,
    );
  return `${topic}:\n${lines.map((l) => `- ${l}`).join("\n")}`;
}

/** Points the agent at the topic that explains a result. */
export const see = (topic: Topic) => `See guide ${topic}.`;

/** What to do next with an unfinished or failed deployment. One home for every next_action. */
export function nextAction(
  status: string,
  { wait, final, job }: { wait?: string; final?: boolean; job?: boolean } = {},
): string | undefined {
  switch (status) {
    case "failed":
      if (job)
        return `Tell the user the exit code and the result lines or errors listed: a failing test is a result, not a fault of the MCP. get_logs with this deployment_id shows more. ${see("test_jobs")}`;
      return `Tell the user the failed stage/service and the errors listed; get_logs shows more. ${see("failures")}`;
    case "needs_key":
      return "Pass the key instructions above on to the user; after they saved the key, call get_deployment with this deployment_id.";
    case "needs_upload":
      return "Upload the files with sync_files, then call get_deployment with this deployment_id and files_uploaded=true.";
    case "running_limit":
      return `Stop nothing yourself. Tell the user what is running and offer the options above; with no user, report to whoever started you. Then get_deployment with this deployment_id and wait_seconds=45 continues it once a place is free. ${see("running_limit")}`;
    case "confirm_required":
      return "Ask the user once whether the listed volumes may lose their data; if yes, repeat the same call with confirm_volume_wipe=true.";
    case "needs_reconciliation":
      return "A change may or may not have reached Constructor. Check the application with get_deployment before submitting a new deployment.";
  }
  if (final) return undefined;
  return wait
    ? `NOT FINISHED: do not answer the user yet. Run in the foreground, unpiped: \`${wait}\` (returns within 9 min; exit 3: run it again). No shell: get_deployment with this deployment_id and wait_seconds=45.`
    : "NOT FINISHED: do not answer the user yet. Call get_deployment with this deployment_id and wait_seconds=45 until it is finished.";
}
