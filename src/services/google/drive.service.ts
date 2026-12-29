/**
 * Google Drive service (Personal Mode). Reuses the shared Google OAuth token.
 * Requires the Drive scope (see GOOGLE_SCOPES in routes/auth.routes.ts). Users who
 * connected Google before the scope was added must reconnect to grant it.
 */

import { Readable } from "stream";
import { google } from "googleapis";
import { refreshGoogleTokenIfNeeded } from "../auth.service";
import { AppError } from "../../utils/errors";

async function getDriveClient(userId: string) {
  const accessToken = await refreshGoogleTokenIfNeeded(userId);
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: accessToken });
  return google.drive({ version: "v3", auth });
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  webViewLink: string;
  modifiedTime: string;
}

function mapFiles(
  files: { id?: string | null; name?: string | null; mimeType?: string | null; webViewLink?: string | null; modifiedTime?: string | null }[],
): DriveFile[] {
  return files
    .filter((f) => f.id)
    .map((f) => ({
      id: f.id!,
      name: f.name ?? "Untitled",
      mimeType: f.mimeType ?? "",
      webViewLink: f.webViewLink ?? "",
      modifiedTime: f.modifiedTime ?? "",
    }));
}

/** List recent files, or search by name when `query` is provided. */
export async function listDriveFiles(userId: string, query?: string): Promise<DriveFile[]> {
  const drive = await getDriveClient(userId);
  const q = query?.trim()
    ? `name contains '${query.trim().replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and trashed = false`
    : "trashed = false";
  const res = await drive.files.list({
    q,
    pageSize: 20,
    orderBy: "modifiedTime desc",
    fields: "files(id,name,mimeType,webViewLink,modifiedTime)",
  });
  return mapFiles(res.data.files ?? []);
}

/** The file with exactly this name, or else the newest one whose name contains it. */
export async function findDriveFile(userId: string, name: string): Promise<DriveFile | null> {
  const files = await listDriveFiles(userId, name);
  const wanted = name.trim().toLowerCase();
  return files.find((file) => file.name.toLowerCase() === wanted) ?? files[0] ?? null;
}

/** An id, or a name as `findDriveFile` understands it. */
export async function driveFileFor(userId: string, reference: string): Promise<DriveFile | null> {
  const wanted = reference.trim();
  if (!wanted) return null;
  // A name with spaces or a dot is never a Drive id, so it is not worth a failing request.
  if (/^[\w-]{20,}$/.test(wanted)) {
    const drive = await getDriveClient(userId);
    const found = await drive.files.get({ fileId: wanted, fields: "id,name,mimeType,webViewLink,modifiedTime" }).then((res) => res.data).catch(() => null);
    if (found) return mapFiles([found])[0] ?? null;
  }
  return findDriveFile(userId, wanted);
}

/** Upload raw file bytes (from a base64 payload) to the user's Drive. */
export async function uploadDriveFile(
  userId: string,
  file: { name: string; mimeType: string; base64: string },
): Promise<DriveFile> {
  const drive = await getDriveClient(userId);
  const buffer = Buffer.from(file.base64, "base64");
  const res = await drive.files.create({
    requestBody: { name: file.name || "Upload" },
    media: { mimeType: file.mimeType || "application/octet-stream", body: Readable.from(buffer) },
    fields: "id,name,mimeType,webViewLink,modifiedTime",
  });
  const f = res.data;
  return {
    id: f.id ?? "",
    name: f.name ?? file.name,
    mimeType: f.mimeType ?? file.mimeType,
    webViewLink: f.webViewLink ?? "",
    modifiedTime: f.modifiedTime ?? new Date().toISOString(),
  };
}

/** Move a file to trash. */
export async function deleteDriveFile(userId: string, fileId: string): Promise<void> {
  const drive = await getDriveClient(userId);
  await drive.files.update({ fileId, requestBody: { trashed: true } });
}

export type DriveRole = "viewer" | "commenter" | "editor";
const API_ROLE: Record<DriveRole, string> = { viewer: "reader", commenter: "commenter", editor: "writer" };

export interface DriveAccessChange {
  /** People to give access to. */
  people?: string[];
  role?: DriveRole;
  /** "anyone_with_link" opens the file to every holder of the link; "restricted" closes that again. */
  visibility?: "anyone_with_link" | "restricted";
  removePeople?: string[];
  /** Sends Google's sharing email to `people`. */
  notify?: boolean;
  message?: string;
}

export interface DriveAccess {
  link: string;
  anyoneWithLink: DriveRole | null;
  people: { email: string; role: string }[];
}

export async function getDriveAccess(userId: string, fileId: string): Promise<DriveAccess> {
  const drive = await getDriveClient(userId);
  const [file, list] = await Promise.all([
    drive.files.get({ fileId, fields: "webViewLink" }),
    drive.permissions.list({ fileId, fields: "permissions(id,type,role,emailAddress)", pageSize: 100 }),
  ]);
  const roleName = (role?: string | null) => (Object.keys(API_ROLE) as DriveRole[]).find((name) => API_ROLE[name] === role);
  const permissions = list.data.permissions ?? [];
  const open = permissions.find((permission) => permission.type === "anyone");
  return {
    link: file.data.webViewLink ?? "",
    anyoneWithLink: open ? roleName(open.role) ?? "viewer" : null,
    people: permissions.filter((permission) => permission.emailAddress).map((permission) => ({ email: permission.emailAddress!, role: roleName(permission.role) ?? permission.role ?? "" })),
  };
}

/** Applies exactly the requested access and returns what the file's access is afterwards. */
export async function changeDriveAccess(userId: string, fileId: string, change: DriveAccessChange): Promise<DriveAccess> {
  const drive = await getDriveClient(userId);
  const role = API_ROLE[change.role ?? "viewer"];
  if (change.visibility === "restricted" || change.removePeople?.length) {
    const gone = new Set((change.removePeople ?? []).map((email) => email.toLowerCase()));
    const current = await drive.permissions.list({ fileId, fields: "permissions(id,type,role,emailAddress)", pageSize: 100 });
    for (const permission of current.data.permissions ?? []) {
      const close = (change.visibility === "restricted" && permission.type === "anyone") || gone.has((permission.emailAddress ?? "").toLowerCase());
      if (close && permission.id && permission.role !== "owner") await drive.permissions.delete({ fileId, permissionId: permission.id });
    }
  }
  if (change.visibility === "anyone_with_link") await drive.permissions.create({ fileId, requestBody: { role, type: "anyone" } });
  for (const emailAddress of change.people ?? []) {
    await drive.permissions.create({
      fileId,
      sendNotificationEmail: change.notify !== false,
      ...(change.notify !== false && change.message ? { emailMessage: change.message } : {}),
      requestBody: { role, type: "user", emailAddress },
    });
  }
  return getDriveAccess(userId, fileId);
}

/** Files whose name or content matches. */
export async function searchDriveContent(userId: string, text: string): Promise<DriveFile[]> {
  const drive = await getDriveClient(userId);
  const value = text.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  // Drive rejects an explicit order together with a content search; it already sorts by relevance.
  const res = await drive.files.list({ q: `(fullText contains '${value}' or name contains '${value}') and trashed = false`, pageSize: 8, fields: "files(id,name,mimeType,webViewLink,modifiedTime)" });
  return mapFiles(res.data.files ?? []);
}

const MAX_DOWNLOAD_BYTES = 18 * 1024 * 1024;
const GOOGLE_EXPORTS: Record<string, Record<"file" | "text", [string, string]>> = {
  document: { file: ["application/pdf", ".pdf"], text: ["text/plain", ""] },
  spreadsheet: { file: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"], text: ["text/csv", ""] },
  presentation: { file: ["application/pdf", ".pdf"], text: ["text/plain", ""] },
};

/**
 * Downloads a file by id or name. Google Docs, Sheets and Slides have no bytes of their own, so
 * they are converted: to a normal file for sending, or to plain text for reading.
 */
export async function downloadDriveFile(userId: string, reference: string, purpose: "file" | "text"): Promise<DriveFile & { base64: string }> {
  const drive = await getDriveClient(userId);
  const file = await driveFileFor(userId, reference);
  if (!file) throw new AppError(`There is no file named "${reference.trim()}" in your Google Drive.`, 404);
  const native = file.mimeType.match(/^application\/vnd\.google-apps\.(\w+)$/)?.[1];
  const target = native ? GOOGLE_EXPORTS[native]?.[purpose] : undefined;
  if (native && !target) throw new AppError(`"${file.name}" is a Google ${native} and cannot be downloaded.`, 400);
  const size = native ? 0 : Number((await drive.files.get({ fileId: file.id, fields: "size" })).data.size ?? 0);
  if (size > MAX_DOWNLOAD_BYTES) throw new AppError(`"${file.name}" is larger than 18 MB. Share a link to it instead.`, 400);
  const res = target
    ? await drive.files.export({ fileId: file.id, mimeType: target[0] }, { responseType: "arraybuffer" })
    : await drive.files.get({ fileId: file.id, alt: "media" }, { responseType: "arraybuffer" });
  const bytes = Buffer.from(res.data as ArrayBuffer);
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new AppError(`"${file.name}" is larger than 18 MB. Share a link to it instead.`, 400);
  const name = target && target[1] && !file.name.toLowerCase().endsWith(target[1]) ? `${file.name}${target[1]}` : file.name;
  return { ...file, name, mimeType: target?.[0] ?? file.mimeType, base64: bytes.toString("base64") };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Minimal inline Markdown → HTML (bold, italic, code, links). */
function inlineMarkdown(s: string): string {
  return escapeHtml(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*(?!\s)([^*]+?)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+?)`/g, "<code>$1</code>")
    .replace(/\[(.+?)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2">$1</a>');
}

/**
 * Block-level Markdown → HTML. Drive converts uploaded HTML into a formatted Google Doc, so
 * this is what turns an agent-authored report (headings, bullet/numbered lists, paragraphs)
 * into a real document instead of a wall of text.
 */
function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inUl = false;
  let inOl = false;
  const closeLists = () => {
    if (inUl) { out.push("</ul>"); inUl = false; }
    if (inOl) { out.push("</ol>"); inOl = false; }
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) { closeLists(); continue; }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^(#{1,6})\s+(.+)$/))) {
      closeLists();
      const lvl = m[1].length;
      out.push(`<h${lvl}>${inlineMarkdown(m[2])}</h${lvl}>`);
    } else if (/^\s*[-*]\s+\[[ xX]\]\s+/.test(line)) {
      const text = line.replace(/^\s*[-*]\s+\[([ xX])\]\s+/, (_s, c) => (c.toLowerCase() === "x" ? "☑ " : "☐ "));
      if (inOl) { out.push("</ol>"); inOl = false; }
      if (!inUl) { out.push("<ul>"); inUl = true; }
      out.push(`<li>${inlineMarkdown(text)}</li>`);
    } else if ((m = line.match(/^\s*[-*]\s+(.+)$/))) {
      if (inOl) { out.push("</ol>"); inOl = false; }
      if (!inUl) { out.push("<ul>"); inUl = true; }
      out.push(`<li>${inlineMarkdown(m[1])}</li>`);
    } else if ((m = line.match(/^\s*\d+[.)]\s+(.+)$/))) {
      if (inUl) { out.push("</ul>"); inUl = false; }
      if (!inOl) { out.push("<ol>"); inOl = true; }
      out.push(`<li>${inlineMarkdown(m[1])}</li>`);
    } else {
      closeLists();
      out.push(`<p>${inlineMarkdown(line)}</p>`);
    }
  }
  closeLists();
  return `<!DOCTYPE html><html><body>${out.join("")}</body></html>`;
}

/**
 * Export a native Google Doc/Sheet/Slide to PDF and return the bytes as base64 — used to
 * attach a real, downloadable file to an email rather than only a Drive link.
 */
export async function exportDriveFileToPdf(userId: string, fileId: string): Promise<string> {
  const drive = await getDriveClient(userId);
  // A doc exported the instant it's created can 500/return empty while Drive finalizes the
  // conversion, so retry a couple of times with a short backoff.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1200));
    try {
      const res = await drive.files.export(
        { fileId, mimeType: "application/pdf" },
        { responseType: "arraybuffer" },
      );
      const b64 = Buffer.from(res.data as ArrayBuffer).toString("base64");
      if (b64) return b64;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("PDF export returned no data");
}

/**
 * Create a new Google Doc and return its link. When `content` is given (Markdown), it's
 * converted to HTML and uploaded so Drive produces a fully-formatted document — the vehicle
 * for agent-generated reports the user can then download (PDF/Word) or share.
 */
export async function createDriveDoc(userId: string, name: string, content?: string): Promise<DriveFile> {
  const drive = await getDriveClient(userId);
  const body = content?.trim();
  const res = await drive.files.create({
    requestBody: { name: name || "Untitled document", mimeType: "application/vnd.google-apps.document" },
    ...(body
      ? { media: { mimeType: "text/html", body: Readable.from(Buffer.from(markdownToHtml(body), "utf8")) } }
      : {}),
    fields: "id,name,mimeType,webViewLink,modifiedTime",
  });
  const f = res.data;
  return {
    id: f.id ?? "",
    name: f.name ?? name,
    mimeType: f.mimeType ?? "application/vnd.google-apps.document",
    webViewLink: f.webViewLink ?? "",
    modifiedTime: f.modifiedTime ?? new Date().toISOString(),
  };
}

/** Make a file link-shareable (anyone with the link can view) and return its link. */
export async function shareDriveFile(userId: string, fileId: string): Promise<string> {
  const drive = await getDriveClient(userId);
  await drive.permissions.create({ fileId, requestBody: { role: "reader", type: "anyone" } });
  const res = await drive.files.get({ fileId, fields: "webViewLink" });
  return res.data.webViewLink ?? "";
}

