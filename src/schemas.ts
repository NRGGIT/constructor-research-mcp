import { z } from "zod";
export const id = z.string().regex(/^[a-zA-Z0-9_-]{4,128}$/);
/** A deployment ID (a UUID); a short pattern keeps the tool schemas small. */
const deploymentId = z
  .string()
  .regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
const name = z.string().min(1).max(128);
const serviceName = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    "Use a lowercase DNS label (letters, numbers, hyphens; max 63 characters).",
  );
/** How long a service runs after each start before Constructor stops it. */
export const RUN_DURATIONS = [
  "2h",
  "6h",
  "12h",
  "24h",
  "3d",
  "unlimited",
] as const;
/** What a trial owner may choose; others may choose any of RUN_DURATIONS. */
export const TRIAL_DURATIONS: readonly string[] = ["2h", "6h", "12h"];
/** Constructor's run time for a new service that names none. */
export const DEFAULT_DURATION = "6h";
export const runDuration = z
  .enum(RUN_DURATIONS)
  .describe(
    "How long the service runs after each start before it stops (default 6h for new services). Trial owners: 2h, 6h or 12h. See guide run_time.",
  );
const storage = z
  .number()
  .int()
  .min(1)
  .max(1000)
  .optional()
  .describe("Build disk in GB, 1–1000; omit for the default (50).");
const dockerfile = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (s) => !s.split("/").includes("..") && !/[\x00-\x1f]/.test(s),
    "Use a disk-relative Dockerfile path without parent traversal.",
  );
const remotePath = z
  .string()
  .max(4096)
  .refine(
    (s) =>
      !s.split("/").some((x) => x === ".." || x === ".") &&
      !/[\x00-\x1f\\]/.test(s),
    "Use a disk-relative path without '.', '..' or control characters.",
  );
const localPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => s.startsWith("/"), "Use an absolute local path.");
const build = z
  .strictObject({
    desk_id: id.optional(),
    dockerfile: dockerfile
      .optional()
      .describe(
        "Disk path of the Dockerfile. With local_path: path inside that folder (default Dockerfile).",
      ),
    local_path: localPath
      .optional()
      .describe(
        "Local folder with the source and Dockerfile; uploaded to the disk first, then built. See guide files.",
      ),
    remote_path: remotePath
      .optional()
      .describe(
        "Disk folder for local_path; defaults to the local folder's name.",
      ),
    name: name.optional(),
    ephemeral_build_disk_size_gb: storage,
    archive: z
      .boolean()
      .optional()
      .describe(
        "Upload local_path as one tar file, for thousands of files. See guide files.",
      ),
  })
  .refine(
    (b) => !!b.dockerfile || !!b.local_path,
    "build needs dockerfile, or local_path with the Dockerfile inside it.",
  )
  .refine(
    (b) => !b.remote_path || !!b.local_path,
    "remote_path is only used with local_path.",
  )
  .refine(
    (b) => !b.archive || !!b.local_path,
    "archive is only used with local_path.",
  );
const wait = z
  .number()
  .min(0)
  .max(20)
  .default(20)
  .describe(
    "Seconds to wait before returning; the work continues in the background.",
  );
/** get_deployment only: longer, so fewer calls; stays under the 60 s tool timeout of Codex. */
const longWait = z
  .number()
  .min(0)
  .max(50)
  .default(45)
  .describe("Seconds to wait for the deployment to finish or change status.");
const requestId = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe("Optional retry key; omit it.");
export const buildInput = z.strictObject({
  project_id: id,
  desk_id: id,
  dockerfile,
  name,
  ephemeral_build_disk_size_gb: storage,
  request_id: requestId,
  wait_seconds: wait,
});
/** run_job as the engine takes it: a Dockerfile on a disk. */
export const jobInput = buildInput.extend({
  keep_image: z
    .boolean()
    .default(false)
    .describe("Keep the image after the job."),
});
export const listInput = z.strictObject({
  project_id: id,
  desk_id: id.optional(),
  detailed: z.boolean().default(false),
});
const port = z.strictObject({
  id: id.optional(),
  number: z.number().int().min(1).max(65535),
  expose_to_internet: z.boolean(),
});
const ports = z
  .array(port)
  .refine(
    (p) => p.filter((x) => x.expose_to_internet).length <= 1,
    "Only one public port per service.",
  )
  .refine(
    (p) => new Set(p.map((x) => x.number)).size === p.length,
    "Port numbers must be unique.",
  );
const volume = z
  .strictObject({
    id: id.optional(),
    name,
    mount_point: z.string().startsWith("/"),
    size_gb: z.number().int().min(1).max(2000),
  })
  .describe(
    "Persistent disk of this service, 1–2000 GB. Changing it wipes its data. See guide volumes.",
  );
const reference = z
  .strictObject({
    service: serviceName,
    exposure: z.enum(["internal", "public"]).default("internal"),
    port: z.number().int().min(1).max(65535).optional(),
    scheme: z
      .enum(["http", "https"])
      .optional()
      .describe("Internal only: http adds http:// to host:port."),
  })
  .describe(
    "Address of another service of this app, filled in by the MCP. internal: host:port (port required). public: its https URL.",
  )
  .refine(
    (r) => r.exposure === "public" || r.port !== undefined,
    "Internal references require a port.",
  )
  .refine(
    (r) =>
      r.exposure !== "public" || r.scheme === undefined || r.scheme === "https",
    "Public references use HTTPS.",
  );
export const serviceInput = z
  .strictObject({
    name: serviceName,
    service_id: id.optional(),
    image_id: id.optional(),
    image: z
      .string()
      .min(1)
      .max(256)
      .regex(
        /^[a-z0-9][a-z0-9._\/:@-]*$/i,
        "image is a registry reference such as jgraph/drawio:latest or ghcr.io/org/app:1.2.",
      )
      .optional()
      .describe(
        "Registry image (repo:tag) or the name of an image in the project; runs unchanged, no build. See guide images.",
      ),
    build: build.optional(),
    hardware: z
      .strictObject({
        cpu: z.number().positive().max(256).optional(),
        ram_gb: z.number().positive().max(4096).optional(),
        gpu: z.boolean().optional(),
      })
      .optional()
      .describe(
        "Minimums; leave out for the default. Set for tests, compilers, a database in the same container, models in memory or a GPU. See guide hardware.",
      ),
    ports: ports.optional(),
    volumes: z.array(volume).max(3).optional(),
    environment_variables: z
      .record(z.string().min(1), z.union([z.string(), reference]))
      .optional()
      .describe(
        "Strings, or a reference to another service of this app; never localhost.",
      ),
    depends_on: z.array(serviceName).optional(),
    run_duration: runDuration.optional(),
  })
  .refine(
    (s) => [s.image_id, s.image, s.build].filter(Boolean).length <= 1,
    "Choose one of image_id, image or build.",
  );
export const deskUrl = z
  .string()
  .max(2048)
  .describe(
    "Desk link the user copied from the browser (…/projects/<project>/desks/<desk>); sets project_id and desk_id.",
  );
const deploymentShape = {
  project_id: id.optional(),
  desk_url: deskUrl.optional(),
  project_name: name
    .optional()
    .describe(
      "Only when the user named no project or desk: one to three words from the app. The MCP creates a new project; tell the user.",
    ),
  application_name: name.optional(),
  services: z.array(serviceInput).min(1).optional(),
  files_uploaded: z.boolean().default(false),
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Set after the user approved the files listed by confirm_required.",
    ),
  confirm_volume_wipe: z
    .boolean()
    .default(false)
    .describe(
      "Set only after the user approved losing the volume data listed by confirm_required.",
    ),
  run_duration: runDuration
    .optional()
    .describe(
      "Run time for every service without its own. In update_app without services: changes only the run time of the whole application.",
    ),
  request_id: requestId,
  wait_seconds: wait,
  deployment_id: deploymentId.optional(),
};
export const deployInput = z
  .strictObject(deploymentShape)
  .refine(
    (x) => !!x.deployment_id || (!!x.application_name && !!x.services),
    "New deployments require application_name and services. To resume, provide deployment_id and optional service overrides.",
  );
export const updateInput = z
  .strictObject({ ...deploymentShape, application_id: id.optional() })
  .refine(
    (x) =>
      !!x.deployment_id ||
      (!!x.application_id && (!!x.services || !!x.run_duration)),
    "update_app needs application_id and services, or application_id and run_duration to change only the run time (or deployment_id to resume). Get the IDs with get_deployment: with no arguments it lists every application with its project_id, application_id and service IDs. Pass project_id or desk_url too; without them the MCP looks the project up from application_id.",
  );
export const lifecycleInput = z.strictObject({
  project_id: id.optional(),
  application_id: id.optional(),
  deployment_id: deploymentId
    .optional()
    .describe(
      "Instead of application_id: the services this deployment started.",
    ),
  service_names: z.array(serviceName).min(1).optional(),
  run_duration: runDuration
    .optional()
    .describe("start_app only: set this run time, then start."),
  wait_seconds: wait,
});
/** start_app and stop_app as agents call them: a desk link may name the project. */
export const lifecycleTool = lifecycleInput.extend({
  desk_url: deskUrl.optional(),
});
export const getInput = z
  .strictObject({
    deployment_id: deploymentId.optional(),
    project_id: id.optional(),
    desk_url: deskUrl.optional(),
    application_id: id.optional(),
    files_uploaded: z
      .boolean()
      .optional()
      .describe("true after uploading what needs_upload asked for."),
    resume: z
      .boolean()
      .default(true)
      .describe(
        "false: only observe a deployment another process runs. See guide waiting.",
      ),
    wait_seconds: longWait,
  })
  .refine(
    (x) => !x.application_id || !!x.project_id || !!x.desk_url,
    "application_id requires desk_url or project_id.",
  )
  .refine(
    (x) => x.resume || x.files_uploaded === undefined,
    "files_uploaded cannot be set in observation mode.",
  );
export const logsInput = z
  .strictObject({
    image_id: id
      .optional()
      .describe("Image (build) ID, e.g. failure.image_id."),
    service_id: id.optional().describe("Service ID (services[].id)."),
    deployment_id: deploymentId
      .optional()
      .describe("All builds and services this deployment started."),
    lines: z
      .number()
      .int()
      .min(10)
      .max(500)
      .default(20)
      .describe("How many of the last lines to return."),
  })
  .refine(
    (x) =>
      [x.image_id, x.service_id, x.deployment_id].filter(Boolean).length === 1,
    "Pass one of image_id, service_id or deployment_id.",
  );
export type ServiceInput = z.infer<typeof serviceInput>;
export type DeploymentInput =
  z.infer<typeof deployInput> | z.infer<typeof updateInput>;
export const listFilesInput = z.strictObject({
  project_id: id,
  desk_id: id,
  path: remotePath.default("").describe("Folder on the disk; '' is the root."),
  recursive: z.boolean().default(false),
  max_entries: z.number().int().min(1).max(5000).default(500),
});
const requiredPath = remotePath.refine(
  (s) => s.replace(/\//g, "") !== "",
  "A path below the disk root is required.",
);
export const createFolderInput = z.strictObject({
  project_id: id,
  desk_id: id,
  path: requiredPath.describe(
    "Folder to create; missing parent folders are created too.",
  ),
});
const confirm = z
  .boolean()
  .default(false)
  .describe(
    "false (default) returns the full list for the user to approve once; true performs it.",
  );
export const deleteInput = z.strictObject({
  project_id: id,
  application_ids: z
    .array(id)
    .max(20)
    .optional()
    .describe("Applications to delete, each with all its services."),
  service_ids: z
    .array(id)
    .max(50)
    .optional()
    .describe(
      "Services to delete; the rest of their application stays (services[].id in get_deployment).",
    ),
  image_ids: z
    .array(id)
    .max(50)
    .optional()
    .describe(
      "Images to delete (list_images). An image a remaining service uses is kept.",
    ),
  confirm,
});

export const movePathInput = z.strictObject({
  project_id: id,
  desk_id: id,
  moves: z
    .array(
      z.strictObject({
        from: requiredPath.describe("Existing file or folder."),
        to: requiredPath.describe(
          "New path. Its parent folder must exist; an existing target is never overwritten.",
        ),
      }),
    )
    .min(1)
    .max(100)
    .describe("All renames/moves for this request, approved together."),
  confirm,
});
export const deletePathInput = z.strictObject({
  project_id: id,
  desk_id: id,
  paths: z
    .array(requiredPath)
    .min(1)
    .max(100)
    .describe(
      "All files/folders to delete for this request, approved together. Folders are deleted with all contents.",
    ),
  confirm,
});
export const syncFilesInput = z.strictObject({
  project_id: id,
  desk_id: id,
  local_path: localPath.describe(
    "Absolute local file or folder. A folder's contents go into remote_path.",
  ),
  remote_path: remotePath
    .default("")
    .describe("Destination folder on the disk; '' is the root."),
  exclude: z
    .array(z.string().min(1).max(256))
    .max(100)
    .default([])
    .describe(
      "Extra names or '*' patterns to skip, matched against file names and relative paths.",
    ),
  dry_run: z
    .boolean()
    .default(false)
    .describe("true only reports the plan, without uploading."),
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Needed only when existing files would be replaced: the first call returns the list for the user to approve once; repeat with confirm=true.",
    ),
});
/** run_job as agents call it. */
export const jobTool = z.strictObject({
  project_id: id.optional(),
  desk_url: deskUrl.optional(),
  name: serviceName
    .max(24)
    .default("tests")
    .describe("Short job name; its image is job-<name>."),
  build,
  keep_image: jobInput.shape.keep_image,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Set after the user approved the files listed by confirm_required.",
    ),
  request_id: requestId,
  wait_seconds: wait,
});
