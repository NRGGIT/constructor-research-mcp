// build.archive: a build folder with many files goes up as one tar file. The disk gets
// context.tar and a rewritten Dockerfile whose first stage unpacks the tar (ADD of a local tar
// extracts it) and whose COPY/ADD read from that stage. Same files, one upload.
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolError } from "./api.js";
import { MAX_FILE, matcher, dockerignore } from "./files.js";

/** The stage that holds the build folder; COPY and ADD read from it. */
export const CONTEXT_STAGE = "mcp-context";
export const ARCHIVE_NAME = "context.tar";

const BLOCK = 512;

function bad(message: string): never {
  throw new ToolError("invalid_input", message);
}

interface Item {
  rel: string;
  abs: string;
  dir: boolean;
  mode: number;
  size: number;
}

/** Octal field of a tar header, NUL-terminated. */
function octal(value: number, width: number) {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

/** A PAX record: "<length> <key>=<value>\n", where length counts the whole record. */
function paxRecord(key: string, value: string) {
  const body = ` ${key}=${value}\n`;
  let n = Buffer.byteLength(body) + 1;
  while (String(n).length + Buffer.byteLength(body) !== n)
    n = String(n).length + Buffer.byteLength(body);
  return `${n}${body}`;
}

/** One 512-byte ustar header. Every value that could vary between machines is fixed. */
function header(
  name: string,
  { size, mode, type }: { size: number; mode: number; type: string },
  prefix = "",
) {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode & 0o7777, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii"); // uid
  h.write(octal(0, 8), 116, 8, "ascii"); // gid
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(0, 12), 136, 12, "ascii"); // mtime: 0, so the same files give the same tar
  h.fill(" ", 148, 156); // checksum counts as spaces
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, 8, "ascii");
  return h;
}

/** ustar name and prefix for a path, or undefined when it needs a PAX path record. */
function split(path: string): [string, string] | undefined {
  if (!/^[\x20-\x7e]*$/.test(path)) return undefined;
  if (path.length <= 100) return [path, ""];
  for (let i = path.length - 1; i > 0; i--)
    if (path[i] === "/" && path.length - i - 1 <= 100 && i <= 155)
      return [path.slice(i + 1), path.slice(0, i)];
  return undefined;
}

/** Header blocks of one entry: a PAX header first when the path does not fit ustar. */
function entryHeaders(item: Item) {
  const path = item.dir ? `${item.rel}/` : item.rel;
  const type = item.dir ? "5" : "0";
  const size = item.dir ? 0 : item.size;
  const fits = split(path);
  if (fits) return [header(fits[0], { size, mode: item.mode, type }, fits[1])];
  const pax = Buffer.from(paxRecord("path", path), "utf8");
  const short = `PaxHeaders/${createHash("sha256").update(path).digest("hex").slice(0, 32)}`;
  return [
    header(short, { size: pax.length, mode: 0o644, type: "x" }),
    pad(pax),
    header(short, { size, mode: item.mode, type }),
  ];
}

function pad(data: Buffer) {
  const rest = data.length % BLOCK;
  return rest ? Buffer.concat([data, Buffer.alloc(BLOCK - rest)]) : data;
}

/** Files and folders of the build folder, minus the always-skipped names and the excludes. */
async function collect(root: string, exclude: string[]) {
  const skip = matcher(exclude);
  const items: Item[] = [];
  const skipped: string[] = [];
  const walk = async (rel: string) => {
    for (const d of await readdir(join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (skip(r)) continue;
      const abs = join(root, r);
      if (d.isDirectory()) {
        items.push({
          rel: r,
          abs,
          dir: true,
          mode: (await lstat(abs)).mode,
          size: 0,
        });
        await walk(r);
      } else if (d.isFile()) {
        const st = await lstat(abs);
        items.push({ rel: r, abs, dir: false, mode: st.mode, size: st.size });
      } else skipped.push(`${r} (not a regular file)`);
    }
  };
  await walk("");
  // Byte order, never the file system's: the same folder gives the same tar anywhere.
  items.sort((a, b) =>
    Buffer.compare(Buffer.from(a.rel, "utf8"), Buffer.from(b.rel, "utf8")),
  );
  return { items, skipped };
}

/**
 * Writes the folder as a tar to `target`. Deterministic: sorted entries, mtime 0, owner 0,
 * modes kept (unlike single uploads, which lose the executable bit).
 */
export async function writeTar(
  root: string,
  exclude: string[],
  target: string,
) {
  const { items, skipped } = await collect(root, exclude);
  const total = items.reduce(
    (n, x) => n + BLOCK + (x.dir ? 0 : Math.ceil(x.size / BLOCK) * BLOCK),
    2 * BLOCK,
  );
  if (total > MAX_FILE)
    bad(
      `The archive of ${root} would be ${Math.ceil(total / 1048576)} MB, over the ${MAX_FILE / 1048576} MB upload limit. Exclude build output and data in .dockerignore, or upload without archive.`,
    );
  const partial = `${target}.partial`;
  const fh = await open(partial, "w");
  try {
    for (const item of items) {
      for (const h of entryHeaders(item)) await fh.write(h);
      if (item.dir) continue;
      const data = await readFile(item.abs);
      if (data.length !== item.size)
        bad(`${item.rel} changed while it was packed; call again.`);
      await fh.write(pad(data));
    }
    await fh.write(Buffer.alloc(2 * BLOCK));
  } finally {
    await fh.close();
  }
  await rename(partial, target);
  return {
    files: items.filter((x) => !x.dir).length,
    bytes: total,
    skipped,
  };
}

/** Physical lines grouped into instructions: continuation lines and heredoc bodies stay with theirs. */
function instructions(text: string, escape: string) {
  const lines = text.split(/\r?\n/);
  const out: { lines: string[]; comment: boolean }[] = [];
  let i = 0;
  while (i < lines.length) {
    const first = lines[i];
    const t = first.trim();
    if (!t || t.startsWith("#")) {
      out.push({ lines: [first], comment: true });
      i++;
      continue;
    }
    const group = [first];
    while (
      group[group.length - 1].trimEnd().endsWith(escape) &&
      i + 1 < lines.length
    )
      group.push(lines[++i]);
    // Heredocs (RUN <<EOF … EOF): their bodies belong to the instruction.
    const words = [
      ...group.join("\n").matchAll(/<<(-?)["']?([A-Za-z_][\w]*)["']?/g),
    ];
    for (const [, dash, word] of words) {
      while (i + 1 < lines.length) {
        const l = lines[++i];
        group.push(l);
        if ((dash ? l.replace(/^\t+/, "") : l) === word) break;
      }
    }
    out.push({ lines: group, comment: false });
    i++;
  }
  return out;
}

/** Splits leading --flags from the rest of an instruction's arguments. */
function flags(args: string) {
  const found: string[] = [];
  let rest = args.trimStart();
  for (;;) {
    const m = /^(--[\w-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?)\s*/.exec(rest);
    if (!m) break;
    found.push(m[1]);
    rest = rest.slice(m[0].length);
  }
  return { found, rest };
}

/** A build-context path as a path in the context stage: ".", "./" and "./x" become "/" and "/x". */
function rooted(src: string) {
  const parts = src.split("/").filter((p) => p && p !== ".");
  return "/" + parts.join("/");
}

const URL_SOURCE = /^(https?:\/\/|git@|git:\/\/)/i;

/**
 * The Dockerfile for an archive upload. Before the first FROM (after parser directives and
 * global ARGs), a stage unpacks the archive; COPY and ADD without --from read from it, and
 * numbered --from=N references move up by one. ADD of a URL is left alone.
 */
export function rewriteDockerfile(text: string) {
  // Parser directives (# escape=`) come first, before any other line.
  let escape = "\\";
  for (const line of text.split(/\r?\n/)) {
    const d = /^#\s*([a-z]+)\s*=\s*(\S+)\s*$/i.exec(line);
    if (!d) break;
    if (d[1].toLowerCase() === "escape") escape = d[2];
  }
  const groups = instructions(text, escape);
  const notes: string[] = [];
  let inserted = false;
  const out: string[] = [];
  for (const g of groups) {
    if (g.comment) {
      out.push(...g.lines);
      continue;
    }
    const joined = g.lines
      .map((l, n) =>
        n < g.lines.length - 1 && l.trimEnd().endsWith(escape)
          ? l.trimEnd().slice(0, -1)
          : l,
      )
      .join(" ");
    const m = /^\s*(\w+)\s*(.*)$/s.exec(joined);
    const cmd = m?.[1].toUpperCase() ?? "";
    const args = m?.[2] ?? "";
    if (cmd === "FROM") {
      if (new RegExp(`\\bAS\\s+${CONTEXT_STAGE}\\b`, "i").test(args))
        bad(
          `The Dockerfile already has a stage named ${CONTEXT_STAGE}; rename it to use archive.`,
        );
      if (!inserted) {
        out.push(`FROM scratch AS ${CONTEXT_STAGE}`, `ADD ${ARCHIVE_NAME} /`);
        inserted = true;
      }
      out.push(...g.lines);
      continue;
    }
    if ((cmd === "COPY" || cmd === "ADD") && !/^\s*\S*<</.test(args)) {
      const { found, rest } = flags(args);
      const from = found.find((f) => /^--from=/i.test(f));
      if (from) {
        const n = /^--from=(\d+)$/i.exec(from);
        if (!n) {
          out.push(...g.lines);
          continue;
        }
        // Stage numbers count our stage too now.
        const shifted = found.map((f) =>
          f === from ? `--from=${Number(n[1]) + 1}` : f,
        );
        out.push(`${cmd} ${[...shifted, rest].join(" ")}`);
        continue;
      }
      let sources: string[];
      let dest: string;
      let json = false;
      if (rest.trimStart().startsWith("[")) {
        let list: unknown;
        try {
          list = JSON.parse(rest);
        } catch {
          list = undefined;
        }
        if (
          !Array.isArray(list) ||
          list.length < 2 ||
          !list.every((x) => typeof x === "string")
        ) {
          out.push(...g.lines);
          continue;
        }
        json = true;
        sources = list.slice(0, -1) as string[];
        dest = list[list.length - 1] as string;
      } else {
        const words = rest.trim().split(/\s+/);
        if (words.length < 2) {
          out.push(...g.lines);
          continue;
        }
        sources = words.slice(0, -1);
        dest = words[words.length - 1];
      }
      if (sources.some((s) => URL_SOURCE.test(s))) {
        out.push(...g.lines);
        continue;
      }
      if (
        cmd === "ADD" &&
        sources.some((s) => /\.(tar(\.\w+)?|tgz|tbz2?|txz|zip)$/i.test(s))
      )
        notes.push(
          `ADD ${sources.join(" ")} now copies the archive without unpacking it.`,
        );
      // ADD-only flags have no meaning for a copy from a stage.
      const kept = found.filter(
        (f) => !/^--(checksum|keep-git-dir)\b/i.test(f),
      );
      const moved = sources.map(rooted);
      out.push(
        [
          "COPY",
          `--from=${CONTEXT_STAGE}`,
          ...kept,
          json ? JSON.stringify([...moved, dest]) : [...moved, dest].join(" "),
        ].join(" "),
      );
      continue;
    }
    if (cmd === "RUN" && /--mount=/i.test(args)) {
      // A bind mount without from= reads the build context: now our stage.
      const { found, rest } = flags(args);
      const mounts = found.map((f) => {
        const mm = /^--mount=(.*)$/i.exec(f);
        if (!mm) return f;
        const opts = mm[1].split(",");
        const type =
          opts
            .find((o) => /^type=/i.test(o))
            ?.slice(5)
            .toLowerCase() ?? "bind";
        const from = opts.findIndex((o) => /^from=/i.test(o));
        if (from >= 0) {
          const n = /^from=(\d+)$/i.exec(opts[from]);
          if (n) opts[from] = `from=${Number(n[1]) + 1}`;
        } else if (type === "bind") opts.push(`from=${CONTEXT_STAGE}`);
        return `--mount=${opts.join(",")}`;
      });
      out.push(`RUN ${[...mounts, rest].join(" ")}`);
      continue;
    }
    out.push(...g.lines);
  }
  if (!inserted) bad("No FROM instruction in the Dockerfile.");
  return { text: out.join("\n"), notes };
}

/**
 * Packs a build folder for archive upload into a folder of its own under the system temp
 * folder: context.tar and the rewritten Dockerfile. The same local folder always uses the
 * same temp folder, so an unchanged folder uploads nothing the next time.
 */
export async function packBuild(local: string, dockerfile = "Dockerfile") {
  const inside = dockerfile.split("/").filter(Boolean);
  // The build context is the folder that holds the Dockerfile.
  const context = join(local, ...inside.slice(0, -1));
  const name = inside[inside.length - 1] ?? "Dockerfile";
  let text: string;
  try {
    text = await readFile(join(context, name), "utf8");
  } catch {
    bad(`${dockerfile} not found in ${local}.`);
  }
  const dir = join(
    tmpdir(),
    "constructor-research-archives",
    createHash("sha256")
      .update(`${local}\0${dockerfile}`)
      .digest("hex")
      .slice(0, 24),
  );
  await mkdir(dir, { recursive: true });
  const rewritten = rewriteDockerfile(text);
  const tar = await writeTar(
    context,
    await dockerignore(context),
    join(dir, ARCHIVE_NAME),
  );
  const fh = await open(join(dir, `${name}.partial`), "w");
  try {
    await fh.write(
      rewritten.text.endsWith("\n") ? rewritten.text : `${rewritten.text}\n`,
    );
  } finally {
    await fh.close();
  }
  await rename(join(dir, `${name}.partial`), join(dir, name));
  return {
    dir,
    dockerfile: name,
    files: tar.files,
    bytes: tar.bytes,
    skipped: tar.skipped,
    notes: rewritten.notes,
  };
}
