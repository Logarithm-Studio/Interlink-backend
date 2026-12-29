/** Turns an attached file or zip into files that are safe to commit. Nothing is executed. */

import { unzipSync } from "fflate";
import { AppError } from "../../utils/errors";

export interface ProjectFile {
  path: string;
  content: Buffer;
}

export interface ProjectFiles {
  files: ProjectFile[];
  /** Files left out on purpose, with the reason. */
  skipped: { path: string; reason: "secret" | "generated" }[];
}

export const MAX_PROJECT_FILES = 500;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;

const GENERATED = /(^|\/)(node_modules|\.git|__MACOSX|__pycache__|\.venv|venv|\.gradle|\.next|\.expo)(\/|$)|(^|\/)(\.DS_Store|Thumbs\.db)$/;
const SECRET = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|p12|pfx|jks|keystore)|\.npmrc|\.netrc|service-account[^/]*\.json)$/i;

export function isZip(name: string, content: Buffer): boolean {
  return /\.zip$/i.test(name) && content.length > 3 && content[0] === 0x50 && content[1] === 0x4b;
}

/** A repository path, or an error. Refuses anything that could leave the repository. */
export function safeRepositoryPath(value: string): string {
  const path = value.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").trim();
  const parts = path.split("/");
  if (!path || path.length > 400 || /[\0-\x1f]/.test(path) || parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new AppError(`"${value.slice(0, 120)}" is not a valid file path for a repository.`, 400);
  }
  return path;
}

/** GitHub downloads and most zip tools wrap everything in one folder. */
function withoutCommonFolder(files: ProjectFile[]): ProjectFile[] {
  const top = files[0]?.path.split("/")[0];
  if (!top || !files.every((file) => file.path.startsWith(`${top}/`))) return files;
  return files.map((file) => ({ ...file, path: file.path.slice(top.length + 1) }));
}

export function projectFilesFrom(name: string, content: Buffer, folder = ""): ProjectFiles {
  const prefix = folder.trim() ? `${safeRepositoryPath(folder.replace(/\/+$/, ""))}/` : "";
  if (!isZip(name, content)) {
    const path = safeRepositoryPath(name.split(/[\\/]/).pop() ?? name);
    if (SECRET.test(path)) throw new AppError(`"${path}" usually holds passwords or keys, so it was not committed. Remove the secrets or rename it first.`, 400);
    return { files: [{ path: prefix + path, content }], skipped: [] };
  }

  const skipped: ProjectFiles["skipped"] = [];
  let total = 0;
  let count = 0;
  let extracted: Record<string, Uint8Array>;
  try {
    extracted = unzipSync(new Uint8Array(content), {
      filter: (entry) => {
        if (entry.name.endsWith("/") || GENERATED.test(entry.name.replace(/\\/g, "/"))) return false;
        if (SECRET.test(entry.name.replace(/\\/g, "/"))) {
          skipped.push({ path: entry.name, reason: "secret" });
          return false;
        }
        count += 1;
        total += entry.originalSize;
        if (count > MAX_PROJECT_FILES) throw new AppError(`This zip has more than ${MAX_PROJECT_FILES} files. Remove what is not needed, or push it with Git.`, 400);
        if (entry.originalSize > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) throw new AppError("This zip is too large once unpacked. The limit is 10 MB per file and 24 MB in total.", 400);
        return true;
      },
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(`"${name}" could not be opened. It may be damaged or password protected.`, 400);
  }
  const files = withoutCommonFolder(Object.entries(extracted).map(([path, bytes]) => ({ path: safeRepositoryPath(path), content: Buffer.from(bytes) })));
  if (!files.length) throw new AppError(`"${name}" has no files to commit.`, 400);
  return { files: files.map((file) => ({ ...file, path: prefix + file.path })), skipped };
}

/** The text of a file, or null when it is binary. */
export function textOf(content: Buffer): string | null {
  if (content.includes(0)) return null;
  const text = content.toString("utf8");
  return Buffer.from(text, "utf8").equals(content) ? text : null;
}
