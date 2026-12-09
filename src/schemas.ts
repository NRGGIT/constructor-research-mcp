import { z } from "zod";
export const id = z.string().regex(/^[a-zA-Z0-9_-]{4,128}$/);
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
    "How long the service runs after each start; then Constructor stops it (start_app starts it again). New services get 6h when this is left out; existing services keep theirs. A trial owner can choose only 2h, 6h or 12h; other owners also 24h, 3d or unlimited. Set it when the user said how long the app should stay up; otherwise leave it out and tell the user when the app stops and which longer run times their plan allows.",
  );
const storage = z
  .number()
  .int()
  .min(10)
  .max(1000)
  .optional()
  .describe(
    "Omit to use the API default (50 GB). Overrides must be 10–1000 GB.",
  );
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
        "Local folder with the source and Dockerfile. The MCP uploads it to the disk first (new files without asking; replacing files needs confirm=true), then builds. Files matched by the folder's .dockerignore are not uploaded. A large folder may take several calls: on in_progress repeat the same deploy/update call.",
      ),
    remote_path: remotePath
      .optional()
      .describe(
        "Disk folder for local_path; defaults to the local folder's name.",
      ),
    name: name.optional(),
    ephemeral_build_disk_size_gb: storage,
  })
  .refine(
    (b) => !!b.dockerfile || !!b.local_path,
    "build needs dockerfile, or local_path with the Dockerfile inside it.",
  )
  .refine(
    (b) => !b.remote_path || !!b.local_path,
    "remote_path is only used with local_path.",
  );
const wait = z
  .number()
  .min(0)
  .max(20)
  .default(20)
  .describe(
    "Wait up to this many seconds for completion; execution continues in the MCP after the response.",
  );
/** get_deployment only: longer, so fewer calls; stays under the 60 s tool timeout of Codex. */
const longWait = z
  .number()
  .min(0)
  .max(50)
  .default(45)
  .describe(
    "Wait up to this many seconds (max 50) for the deployment to finish; it continues in the MCP after the response.",
  );
const requestId = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe(
    "Optional retry key. Omit it: the MCP generates deployment IDs automatically.",
  );
export const buildInput = z.strictObject({
  project_id: id,
  desk_id: id,
  dockerfile,
  name,
  ephemeral_build_disk_size_gb: storage,
  request_id: requestId,
  wait_seconds: wait,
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
    size_gb: z.number().int().min(10).max(2000),
  })
  .describe(
    "Persistent disk for this service only (see the volume rules). Changing name, mount_point or size_gb wipes it. On update, omit volumes to keep them; a supplied list replaces the current one.",
  );
const reference = z
  .strictObject({
    service: serviceName,
    exposure: z.enum(["internal", "public"]).default("internal"),
    port: z.number().int().min(1).max(65535).optional(),
    scheme: z
      .enum(["http", "https"])
      .optional()
      .describe(
        "Internal only: prefix added to the address. Omit it to get a bare host:port (for gRPC, databases, Temporal and similar); set http for an HTTP URL.",
      ),
  })
  .describe(
    "Resolved by the MCP into the other service's address. internal: <host>:<port> inside the app (port required), e.g. svc-api.app-1234abcd.svc.cluster.local:7233, or http://... when scheme is set. public: the service's https URL.",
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
        "A public registry image reference (jgraph/drawio:24.7.17, ghcr.io/org/app:1.2) or the name of an image already in the project; the alternative to build and image_id. If the project has it, it is used as is. Otherwise the MCP adds it to the project as an external image: no desk and no build, it runs unchanged. Constructor checks it at once (public, linux/amd64, tag exists) and a refusal comes back as image_refused with the reason; then tell the user. Prefer a fixed tag over latest. To add files or change it, use build with your own Dockerfile. The service's ports must match the port the image listens on.",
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
        "Omit this: the default hardware is used, and existing services keep theirs. Set it only when the app clearly cannot run on the default (needs a GPU, or loads large models/datasets into memory). Values are minimums; the smallest available option that meets them is chosen. get_deployment with desk_url lists hardware_options.",
      ),
    ports: ports.optional(),
    volumes: z.array(volume).max(3).optional(),
    environment_variables: z
      .record(z.string().min(1), z.union([z.string(), reference]))
      .optional()
      .describe(
        "Plain strings, or {service, port[, scheme]} to point at another service of the same app; never localhost.",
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
    "Link to the Constructor desk the user copied from the browser, e.g. https://constructor.app/research/projects/<project>/desks/<desk>/viewer/file. Supplies project_id and desk_id. With project_id alone the MCP uses the project's only desk; when the project has several, it asks for this link or desk_id.",
  );
const deploymentShape = {
  project_id: id.optional(),
  desk_url: deskUrl
    .optional()
    .describe(
      "Desk link from the user: sets project_id and the desk for builds without desk_id.",
    ),
  project_name: name
    .optional()
    .describe(
      "Only when the user named no project or desk: a short name (one to three words, from the app) for a NEW project. The MCP creates it, switches deployment on and deploys there; tell the user. Ignored when a project or desk is given.",
    ),
  application_name: name.optional(),
  services: z.array(serviceInput).min(1).optional(),
  files_uploaded: z.boolean().default(false),
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Set after the user approved replacing existing disk files listed by a previous confirm_required response.",
    ),
  confirm_volume_wipe: z
    .boolean()
    .default(false)
    .describe(
      "Set only after the user approved losing the data in the volumes listed by a previous confirm_required response.",
    ),
  run_duration: runDuration
    .optional()
    .describe(
      "Run time for every service of this request without its own run_duration (see services[].run_duration). In update_app without services: sets the run time of the whole application with no rebuild and no restart; running services keep running and their stop time is counted from their last start.",
    ),
  request_id: requestId,
  wait_seconds: wait,
  deployment_id: z.string().uuid().optional(),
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
  project_id: id,
  application_id: id,
  service_names: z.array(serviceName).min(1).optional(),
  run_duration: runDuration
    .optional()
    .describe(
      "start_app only: set this run time on the services, then start them. A service already running keeps running; its stop time is counted from its last start with the new run time. Trial owners: 2h, 6h or 12h.",
    ),
  wait_seconds: wait,
});
export const getInput = z
  .strictObject({
    deployment_id: z.string().uuid().optional(),
    project_id: id.optional(),
    desk_url: deskUrl
      .optional()
      .describe(
        "Desk link from the user; selects its project for the project view.",
      ),
    application_id: id.optional(),
    files_uploaded: z.boolean().optional(),
    resume: z.boolean().default(true),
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
      .describe(
        "Image (build) ID: failure.image_id, or an image from get_deployment/list_images.",
      ),
    service_id: id
      .optional()
      .describe("Service ID from get_deployment (services[].id)."),
    deployment_id: z
      .string()
      .uuid()
      .optional()
      .describe("All builds and services this deployment started."),
    lines: z
      .number()
      .int()
      .min(10)
      .max(500)
      .default(20)
      .describe(
        "How many of the last log lines to return (up to 500; the MCP keeps 2000 per log).",
      ),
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
