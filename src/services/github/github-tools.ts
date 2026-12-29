/** The GitHub actions both assistants can use: declarations, review checks, summaries and execution. */

import type { GeminiToolFunction } from "../ai/geminiClient";
import { AppError } from "../../utils/errors";
import { githubFor, type GitHub } from "./github-client";
import * as github from "./github-workspace.service";
import { projectFilesFrom, safeRepositoryPath, type ProjectFile, type ProjectFiles } from "./project-files";

type Args = Record<string, unknown>;

export interface AttachedFile {
  base64: string;
  name: string;
}

export interface GitHubToolResult {
  ok: boolean;
  message: string;
  data?: { links?: { label: string; url: string }[] } & Record<string, unknown>;
}

const MAX_READ_CHARS = 22_000;
const MAX_LISTED_FILES = 300;

// ─── Declarations ─────────────────────────────────────────────────────────────

const text = (description: string) => ({ type: "string", description });
const flag = (description: string) => ({ type: "boolean", description });
const choice = (values: string[], description: string) => ({ type: "string", enum: values, description });
const list = (items: Record<string, unknown>, description: string) => ({ type: "array", items, description });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });

const REPO = text("Repository as owner/name, or just the name of one of the user's own repositories.");
const ATTACHMENT = text("Exact name of the file the user attached, to commit it. A zip is unpacked and all its files are committed. Omit when nothing is attached.");
const FILES = list(object({ path: text("Path in the repository, such as src/index.js."), content: text("Complete text of the file.") }, ["path"]), "New files, or files to replace completely.");
const NUMBER = { type: "integer", description: "Issue or pull request number." };

const READS: GeminiToolFunction[] = [
  { name: "list_github_repos", description: "List the GitHub repositories this user can work in.", parameters: object({}) },
  { name: "list_github_issues", description: "List open GitHub issues for a repository.", parameters: object({ repo: REPO }, ["repo"]) },
  { name: "list_github_pull_requests", description: "List open GitHub pull requests for a repository.", parameters: object({ repo: REPO }, ["repo"]) },
  {
    name: "browse_github_repo",
    description: "List the files of a GitHub repository, or read one file when path names a file. Use it to review code and before editing.",
    parameters: object({ repo: REPO, path: text("A file to read, or a folder to list. Omit for the whole repository."), branch: text("Branch. Omit for the main branch."), startLine: { type: "integer", description: "Continue reading a long file from this line." } }, ["repo"]),
  },
  {
    name: "read_github_discussion",
    description: "Read one GitHub pull request with its code changes, or one issue with its comments. Use it for code review.",
    parameters: object({ repo: REPO, type: choice(["pull_request", "issue"], "What the number refers to."), number: NUMBER }, ["repo", "type", "number"]),
  },
  {
    name: "list_github_activity",
    description: "List a repository's commits, branches, releases, GitHub Actions workflows or their latest runs.",
    parameters: object({ repo: REPO, kind: choice(["commits", "branches", "releases", "workflows", "workflow_runs"], "What to list.") }, ["repo", "kind"]),
  },
  {
    name: "search_github",
    description: "Search GitHub for repositories, code, or issues and pull requests.",
    parameters: object({ kind: choice(["repositories", "code", "issues"], "What to search."), query: text("GitHub search text. Qualifiers such as repo:owner/name or user:name are allowed.") }, ["kind", "query"]),
  },
];

const WRITES: GeminiToolFunction[] = [
  {
    name: "create_github_repo",
    description: "Create a GitHub repository, optionally with its first files or the attached file or zip.",
    parameters: object({ name: text("Repository name."), description: text("Short description."), private: flag("True for private, false for public. Private unless the user asks for public."), organization: text("Organization login. Omit for the user's own account."), files: FILES, attachmentName: ATTACHMENT }, ["name"]),
  },
  {
    name: "commit_github_files",
    description: "Commit and push to a GitHub repository in one step: add, change or delete files, or upload the attached file or zip.",
    parameters: object({
      repo: REPO,
      message: text("Commit message."),
      branch: text("Branch to commit to. Omit for the main branch."),
      createBranch: flag("True to create that branch first when it does not exist."),
      files: FILES,
      edits: list(object({ path: text("Existing file to change."), find: text("Exact current text, long enough to appear only once."), replace: text("Text to put in its place.") }, ["path", "find"]), "Changes to existing files. Prefer this to files for existing files. Read the file first."),
      deletePaths: list({ type: "string" }, "Files or folders to delete."),
      attachmentName: ATTACHMENT,
      attachmentFolder: text("Folder in the repository for the attached files. Omit for the top level."),
    }, ["repo", "message"]),
  },
  {
    name: "update_github_repo",
    description: "Rename a GitHub repository or change its description, visibility, website, main branch or archived state.",
    parameters: object({ repo: REPO, newName: text("New name."), description: text("New description."), private: flag("True for private, false for public."), archived: flag("True to archive, false to unarchive."), defaultBranch: text("New main branch."), homepage: text("Website address.") }, ["repo"]),
  },
  { name: "delete_github_repo", description: "Permanently delete a whole GitHub repository. Only when the user clearly asks to delete the repository itself.", parameters: object({ repo: REPO }, ["repo"]) },
  { name: "fork_github_repo", description: "Fork a GitHub repository into the user's account.", parameters: object({ repo: REPO }, ["repo"]) },
  {
    name: "manage_github_branch",
    description: "Create or delete a branch in a GitHub repository.",
    parameters: object({ repo: REPO, action: choice(["create", "delete"], "What to do."), branch: text("Branch name."), from: text("Branch to start from. Omit for the main branch.") }, ["repo", "action", "branch"]),
  },
  {
    name: "create_github_pull_request",
    description: "Open a pull request on GitHub.",
    parameters: object({ repo: REPO, title: text("Title."), head: text("Branch with the changes."), base: text("Branch to merge into. Omit for the main branch."), body: text("Description."), draft: flag("True for a draft.") }, ["repo", "title", "head"]),
  },
  {
    name: "review_github_pull_request",
    description: "Post a code review on a GitHub pull request. Read it with read_github_discussion first.",
    parameters: object({
      repo: REPO, number: NUMBER, verdict: choice(["comment", "approve", "request_changes"], "Use comment unless the user asks to approve or to request changes."), body: text("The review."),
      comments: list(object({ path: text("Changed file."), line: { type: "integer", description: "Line number in the new version of the file. It must be part of the changes." }, body: text("Comment.") }, ["path", "line", "body"]), "Comments on single lines."),
    }, ["repo", "number", "verdict", "body"]),
  },
  {
    name: "merge_github_pull_request",
    description: "Merge a GitHub pull request.",
    parameters: object({ repo: REPO, number: NUMBER, method: choice(["merge", "squash", "rebase"], "How to merge. Default merge.") }, ["repo", "number"]),
  },
  {
    name: "create_github_issue",
    description: "Create a GitHub issue in a repository.",
    parameters: object({ repo: REPO, title: text("Title."), body: text("Description."), labels: list({ type: "string" }, "Labels.") }, ["repo", "title"]),
  },
  {
    name: "update_github_issue",
    description: "Comment on, edit, label, close or reopen a GitHub issue or pull request.",
    parameters: object({ repo: REPO, number: NUMBER, comment: text("Comment to add."), title: text("New title."), body: text("New description."), state: choice(["open", "closed"], "Set to closed or open."), labels: list({ type: "string" }, "All labels it should have.") }, ["repo", "number"]),
  },
  {
    name: "create_github_release",
    description: "Publish a GitHub release with a new version tag.",
    parameters: object({ repo: REPO, tag: text("Version tag, such as v1.2.0."), title: text("Title."), notes: text("Release notes. Omit to let GitHub write them."), branch: text("Branch to release. Omit for the main branch."), prerelease: flag("True for a pre-release.") }, ["repo", "tag"]),
  },
  {
    name: "run_github_workflow",
    description: "Start a GitHub Actions workflow that allows manual runs.",
    parameters: object({ repo: REPO, workflow: text("Workflow name or file name."), branch: text("Branch. Omit for the main branch.") }, ["repo", "workflow"]),
  },
  {
    name: "launch_github_project",
    description: "Run a project from a GitHub repository and get a link to try it: static websites are published with GitHub Pages, other projects open in an online workspace.",
    parameters: object({ repo: REPO, branch: text("Branch. Omit for the main branch.") }, ["repo"]),
  },
];

export const GITHUB_TOOLS: GeminiToolFunction[] = [...READS, ...WRITES];
export const GITHUB_READ_TOOLS = READS.map((tool) => tool.name);
const TOOL_NAMES = new Set(GITHUB_TOOLS.map((tool) => tool.name));
const WRITE_NAMES = new Set(WRITES.map((tool) => tool.name));

export const isGitHubTool = (name: string): boolean => TOOL_NAMES.has(name);

export const GITHUB_PROMPT = [
  "- GitHub: do the work directly instead of explaining Git commands. commit_github_files commits and pushes in one step. Change existing files with edits after reading them with browse_github_repo; use files only for new files or complete rewrites.",
  "- GitHub attachments: when the user attached a file or zip and wants it in a repository, pass its exact name as attachmentName. The server unpacks it, so never copy its content into files. For a new repository, use create_github_repo with attachmentName.",
  "- GitHub code review: read the pull request or files first, then report real problems with file and line. Post it with review_github_pull_request only when the user wants it on GitHub.",
  "- To run, launch, preview or simulate a project from GitHub, use launch_github_project.",
].join("\n");

// ─── Arguments ────────────────────────────────────────────────────────────────

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const optional = (value: unknown): string | undefined => str(value) || undefined;
const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(str).filter(Boolean) : []);
const objects = (value: unknown): Args[] => (Array.isArray(value) ? value.filter((item): item is Args => Boolean(item) && typeof item === "object") : []);
const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
const some = (items: string[], max = 4): string => items.slice(0, max).join(", ") + (items.length > max ? ` and ${items.length - max} more` : "");

function attachedFiles(args: Args, attachment?: AttachedFile | string): ProjectFiles {
  if (!str(args.attachmentName)) return { files: [], skipped: [] };
  if (typeof attachment === "string") {
    // The app holds this file. Its content is checked when the confirmed action sends it.
    return { files: [{ path: "attached-file", content: Buffer.alloc(0) }], skipped: [] };
  }
  if (!attachment) throw new AppError(`"${str(args.attachmentName)}" is not available. Attach the file again and repeat the request.`, 400);
  return projectFilesFrom(attachment.name, Buffer.from(attachment.base64, "base64"), str(args.attachmentFolder));
}

function writtenFiles(args: Args): ProjectFile[] {
  return objects(args.files).map((file) => ({ path: safeRepositoryPath(str(file.path)), content: Buffer.from(typeof file.content === "string" ? file.content : "", "utf8") }));
}

async function editedFiles(gh: GitHub, repo: string, branch: string, args: Args, written: ProjectFile[]): Promise<ProjectFile[]> {
  const contents = new Map<string, string>();
  for (const edit of objects(args.edits)) {
    const path = safeRepositoryPath(str(edit.path));
    if (written.some((file) => file.path === path)) throw new AppError(`"${path}" is both replaced and edited. Use one of them.`, 400);
    let current = contents.get(path);
    if (current === undefined) {
      const file = await github.readFile(gh, repo, path, branch, Number.POSITIVE_INFINITY);
      if (file.text === null) throw new AppError(`"${path}" is not a text file, so it cannot be edited.`, 400);
      current = file.text;
    }
    const find = String(edit.find ?? "");
    const at = current.indexOf(find);
    if (!find || at < 0) throw new AppError(`The text to change was not found in "${path}". Read the file again and copy the text exactly.`, 400);
    if (current.indexOf(find, at + 1) >= 0) throw new AppError(`The text to change appears more than once in "${path}". Include more of the surrounding text.`, 400);
    contents.set(path, current.slice(0, at) + String(edit.replace ?? "") + current.slice(at + find.length));
  }
  return [...contents].map(([path, value]) => ({ path, content: Buffer.from(value, "utf8") }));
}

async function branchExists(gh: GitHub, repo: github.Repository, branch: string): Promise<boolean> {
  return (await gh.request("GET", `/repos/${repo.fullName}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, undefined, [404, 409])).status === 200;
}

/** Everything a commit will contain, checked before the user is asked to confirm it. */
async function commitContents(gh: GitHub, repo: github.Repository, args: Args, attachment?: AttachedFile | string) {
  const attached = attachedFiles(args, attachment);
  const written = writtenFiles(args);
  const target = github.branchName(str(args.branch) || repo.defaultBranch);
  const source = args.createBranch === true && !(await branchExists(gh, repo, target)) ? repo.defaultBranch : target;
  const edited = await editedFiles(gh, repo.fullName, source, args, written);
  const files = [...attached.files, ...written, ...edited];
  const deletePaths = strings(args.deletePaths);
  if (!files.length && !deletePaths.length) throw new AppError("There is nothing to commit. Give the files, edits or deletePaths, or ask the user to attach the file.", 400);
  return { files, deletePaths, skipped: attached.skipped, branch: target, newBranch: source !== target };
}

/**
 * Checks a GitHub write before it is shown for confirmation, and puts the full repository name in
 * the arguments so the user confirms the real target. Returns a correction for the model, or null.
 */
export async function githubActionHint(userId: string, name: string, args: Args, attachment?: AttachedFile | string): Promise<string | null> {
  if (!WRITE_NAMES.has(name)) return null;
  try {
    const gh = await githubFor(userId);
    if (name === "create_github_repo") {
      attachedFiles(args, attachment);
      writtenFiles(args);
      return null;
    }
    const repo = await github.findRepository(gh, str(args.repo));
    args.repo = repo.fullName;
    if (name === "commit_github_files") await commitContents(gh, repo, args, attachment);
    if (name === "delete_github_repo" && !gh.hasScope("delete_repo")) return `${github.DELETE_ACCESS_MISSING} Tell the user this. Nothing was deleted.`;
    return null;
  } catch (error) {
    if (error instanceof AppError && error.statusCode < 500) return `${error.message} Correct it if you can; otherwise tell the user.`;
    throw error;
  }
}

/** True when running this action needs the bytes of the attached file. */
export function needsAttachedFile(name: string, args: Args): boolean {
  return name === "upload_to_drive" || ((WRITE_NAMES.has(name) || name === "send_gmail") && Boolean(str(args.attachmentName)));
}

// ─── Confirmation text ────────────────────────────────────────────────────────

export function summarizeGitHubAction(name: string, args: Args): string {
  const repo = str(args.repo) || "the repository";
  const paths = objects(args.files).map((file) => str(file.path));
  const edits = [...new Set(objects(args.edits).map((edit) => str(edit.path)))];
  const attached = str(args.attachmentName);
  const added = [attached && `everything in ${attached}`.replace(/^everything in (?!.*\.zip$)/i, ""), paths.length && some(paths)].filter(Boolean).join(" and ");
  const number = `#${args.number}`;
  switch (name) {
    case "list_github_repos": return "List GitHub repositories";
    case "list_github_issues": return `List GitHub issues in ${repo}`;
    case "list_github_pull_requests": return `List GitHub pull requests in ${repo}`;
    case "browse_github_repo": return `Read ${str(args.path) || "files"} in ${repo}`;
    case "read_github_discussion": return `Read ${number} in ${repo}`;
    case "list_github_activity": return `List ${str(args.kind).replace("_", " ")} in ${repo}`;
    case "search_github": return `Search GitHub for "${str(args.query)}"`;
    case "create_github_repo": {
      const owner = str(args.organization) ? ` in ${str(args.organization)}` : "";
      return `Create the ${args.private === false ? "public" : "private"} GitHub repository "${str(args.name)}"${owner}${added ? ` with ${added}` : ""}.`;
    }
    case "commit_github_files": {
      const parts = [added && `add ${added}`, edits.length && `change ${some(edits)}`, strings(args.deletePaths).length && `delete ${some(strings(args.deletePaths))}`].filter(Boolean);
      const branch = str(args.branch) ? ` on ${args.createBranch === true ? "the new branch " : ""}${str(args.branch)}` : "";
      return `Commit and push to ${repo}${branch}: ${parts.join("; ")}.`;
    }
    case "update_github_repo": {
      const changes = [
        str(args.newName) && `rename it to ${str(args.newName)}`,
        typeof args.private === "boolean" && (args.private ? "make it private" : "make it public, so anyone can see its code"),
        typeof args.archived === "boolean" && (args.archived ? "archive it" : "unarchive it"),
        str(args.defaultBranch) && `make ${str(args.defaultBranch)} the main branch`,
        typeof args.description === "string" && `set the description to "${args.description}"`,
        typeof args.homepage === "string" && `set the website to ${args.homepage}`,
      ].filter(Boolean);
      return `Update ${repo}: ${changes.join("; ")}.`;
    }
    case "delete_github_repo": return `Permanently delete the GitHub repository ${repo}, with all its code, issues, pull requests and releases. This cannot be undone.`;
    case "fork_github_repo": return `Fork ${repo} to your GitHub account.`;
    case "manage_github_branch": return args.action === "delete" ? `Delete the branch ${str(args.branch)} from ${repo}.` : `Create the branch ${str(args.branch)} in ${repo}${str(args.from) ? ` from ${str(args.from)}` : ""}.`;
    case "create_github_pull_request": return `Open a pull request in ${repo} from ${str(args.head)}${str(args.base) ? ` into ${str(args.base)}` : ""}: "${str(args.title)}"`;
    case "review_github_pull_request": {
      const verdict = args.verdict === "approve" ? "Approve" : args.verdict === "request_changes" ? "Request changes on" : "Post a review on";
      const lines = objects(args.comments).length;
      return `${verdict} pull request ${number} in ${repo}${lines ? ` with ${plural(lines, "line comment")}` : ""}.`;
    }
    case "merge_github_pull_request": return `Merge pull request ${number} in ${repo}${str(args.method) && args.method !== "merge" ? ` (${str(args.method)})` : ""}.`;
    case "create_github_issue": return `Create GitHub issue "${str(args.title)}" in ${repo}`;
    case "update_github_issue": {
      const changes = [args.state === "closed" && "close it", args.state === "open" && "reopen it", str(args.title) && `rename it to "${str(args.title)}"`, str(args.body) && "replace its description", Array.isArray(args.labels) && `set labels to ${strings(args.labels).join(", ") || "none"}`, str(args.comment) && `comment "${str(args.comment)}"`].filter(Boolean);
      return `Update ${number} in ${repo}: ${changes.join("; ")}.`;
    }
    case "create_github_release": return `Publish release ${str(args.tag)} of ${repo}.`;
    case "run_github_workflow": return `Run the workflow "${str(args.workflow)}" in ${repo}.`;
    case "launch_github_project": return `Run ${repo}. A static website is published for anyone to see with GitHub Pages. Other projects open in an online workspace.`;
    default: return `Run ${name}`;
  }
}

// ─── Execution ────────────────────────────────────────────────────────────────

const link = (label: string, url: string) => ({ links: [{ label, url }] });
const done = (message: string, data?: GitHubToolResult["data"]): GitHubToolResult => ({ ok: true, message, data });
const lines = (items: { title: string }[], empty: string): string => items.map((item) => `- ${item.title}`).join("\n") || empty;

function leftOut(skipped: ProjectFiles["skipped"]): string {
  return skipped.length ? ` Left out because they may hold passwords or keys: ${some(skipped.map((file) => file.path))}.` : "";
}

export async function runGitHubTool(userId: string, name: string, args: Args, attachment?: AttachedFile): Promise<GitHubToolResult> {
  const gh = await githubFor(userId);
  if (name === "list_github_repos") {
    const repos = await github.listRepositories(gh);
    return done(repos.map((repo) => `- ${repo.fullName} (${repo.private ? "private" : "public"})${repo.description ? `: ${repo.description.slice(0, 100)}` : ""}`).join("\n") || "No GitHub repositories found.");
  }
  if (name === "search_github") {
    const results = await github.searchGitHub(gh, args.kind as "repositories" | "code" | "issues", str(args.query));
    return done(lines(results, "Nothing found on GitHub."), { results });
  }
  if (name === "create_github_repo") {
    const attached = attachedFiles(args, attachment);
    const { repo, commit, filesError } = await github.createRepository(gh, {
      name: str(args.name), description: optional(args.description), private: bool(args.private), organization: optional(args.organization), files: [...attached.files, ...writtenFiles(args)],
    });
    const kind = repo.private ? "private" : "public";
    if (filesError) return { ok: false, message: `Created the ${kind} repository ${repo.fullName}, but its files were not added: ${filesError}`, data: link("Open repository", repo.url) };
    return done(`Created the ${kind} repository ${repo.fullName}${commit ? ` with ${plural(commit.changed.length, "file")}` : ""}.${leftOut(attached.skipped)}`, link("Open repository", repo.url));
  }

  const repo = await github.findRepository(gh, str(args.repo));
  const number = Number(args.number);
  switch (name) {
    case "list_github_issues":
    case "list_github_pull_requests": {
      const kind = name === "list_github_issues" ? "issue" : "pr";
      const items = await github.searchGitHub(gh, "issues", `repo:${repo.fullName} is:${kind} is:open`);
      return done(lines(items, kind === "issue" ? "No open GitHub issues found." : "No open GitHub pull requests found."), { items });
    }
    case "browse_github_repo": {
      const branch = github.branchName(str(args.branch) || repo.defaultBranch);
      const files = await github.listFiles(gh, repo.fullName, branch);
      const path = str(args.path).replace(/^[./]+|\/+$/g, "");
      if (path && files.some((file) => file.path === path)) {
        const { text: content } = await github.readFile(gh, repo.fullName, path, branch, Number.POSITIVE_INFINITY);
        if (content === null) return done(`"${path}" is not a text file.`);
        const from = Math.max(1, Math.floor(Number(args.startLine) || 1));
        const rest = content.split("\n").slice(from - 1).join("\n");
        const shown = rest.slice(0, MAX_READ_CHARS);
        const next = from + shown.split("\n").length - 1;
        return done(`${repo.fullName}/${path} on ${branch}, from line ${from}:\n${shown}${shown.length < rest.length ? `\n(The file continues. Read on with startLine ${next}.)` : ""}`);
      }
      const inside = path ? files.filter((file) => file.path.startsWith(`${path}/`)) : files;
      if (!inside.length) return done(path ? `"${path}" does not exist on ${branch} in ${repo.fullName}.` : `${repo.fullName} has no files on ${branch}.`);
      return done(`${plural(inside.length, "file")} in ${repo.fullName}${path ? `/${path}` : ""} on ${branch}:\n${inside.slice(0, MAX_LISTED_FILES).map((file) => file.path).join("\n")}${inside.length > MAX_LISTED_FILES ? "\n(More files exist. List a folder to see them.)" : ""}`);
    }
    case "read_github_discussion": {
      const item = args.type === "issue" ? await github.readIssue(gh, repo.fullName, number) : await github.readPullRequest(gh, repo.fullName, number);
      return done(`${args.type === "issue" ? "Issue" : "Pull request"} #${number} in ${repo.fullName}: ${String(item.title)}`, { item, ...link(`Open #${number}`, String(item.url)) });
    }
    case "list_github_activity": {
      const items = await github.listActivity(gh, repo.fullName, args.kind as github.ActivityKind);
      return done(lines(items, `No ${str(args.kind).replace("_", " ")} in ${repo.fullName}.`), { items });
    }
    case "commit_github_files": {
      const contents = await commitContents(gh, repo, args, attachment);
      if (contents.newBranch) await github.createBranch(gh, repo, contents.branch);
      const result = await github.commitFiles(gh, { repo, message: str(args.message), branch: contents.branch, files: contents.files, deletePaths: contents.deletePaths });
      const changes = [result.changed.length && `${plural(result.changed.length, "file")} added or changed`, result.deleted.length && `${plural(result.deleted.length, "file")} deleted`].filter(Boolean).join(", ");
      return done(`Pushed to ${repo.fullName} on ${result.branch}: ${changes}.${leftOut(contents.skipped)}`, link("Open commit", result.url));
    }
    case "update_github_repo": {
      const updated = await github.updateRepository(gh, repo, {
        name: optional(args.newName), description: typeof args.description === "string" ? args.description : undefined, private: bool(args.private),
        archived: bool(args.archived), defaultBranch: optional(args.defaultBranch), homepage: typeof args.homepage === "string" ? args.homepage : undefined,
      });
      return done(`Updated ${updated.fullName}.`, link("Open repository", updated.url));
    }
    case "delete_github_repo":
      await github.deleteRepository(gh, repo);
      return done(`Deleted the GitHub repository ${repo.fullName}.`);
    case "fork_github_repo": {
      const fork = await github.forkRepository(gh, repo);
      return done(`Forked ${repo.fullName} to ${fork.fullName}.`, link("Open fork", fork.url));
    }
    case "manage_github_branch":
      if (args.action === "delete") {
        await github.deleteBranch(gh, repo, str(args.branch));
        return done(`Deleted the branch ${str(args.branch)} from ${repo.fullName}.`);
      }
      return done(`Created the branch ${await github.createBranch(gh, repo, str(args.branch), optional(args.from))} in ${repo.fullName}.`);
    case "create_github_pull_request": {
      const pull = await github.createPullRequest(gh, repo, { title: str(args.title), head: str(args.head), base: optional(args.base), body: optional(args.body), draft: bool(args.draft) });
      return done(`Opened pull request #${pull.number} in ${repo.fullName}.`, link("Open pull request", pull.url));
    }
    case "review_github_pull_request": {
      const comments = objects(args.comments).map((comment) => ({ path: str(comment.path), line: Number(comment.line), body: str(comment.body) }));
      const url = await github.reviewPullRequest(gh, repo, number, { verdict: args.verdict as github.ReviewVerdict, body: str(args.body), comments });
      return done(`Posted the review on pull request #${number} in ${repo.fullName}.`, link("Open review", url));
    }
    case "merge_github_pull_request":
      await github.mergePullRequest(gh, repo, number, (optional(args.method) ?? "merge") as "merge" | "squash" | "rebase");
      return done(`Merged pull request #${number} in ${repo.fullName}.`, link("Open pull request", `${repo.url}/pull/${number}`));
    case "create_github_issue": {
      const issue = await github.createIssue(gh, repo, { title: str(args.title), body: optional(args.body), labels: strings(args.labels) });
      return done(`Created GitHub issue #${issue.number} in ${repo.fullName}.`, link("Open issue", issue.url));
    }
    case "update_github_issue": {
      const url = await github.updateIssue(gh, repo, number, {
        title: optional(args.title), body: optional(args.body), comment: optional(args.comment),
        state: args.state === "open" || args.state === "closed" ? args.state : undefined, labels: Array.isArray(args.labels) ? strings(args.labels) : undefined,
      });
      return done(`Updated #${number} in ${repo.fullName}.`, link(`Open #${number}`, url));
    }
    case "create_github_release": {
      const url = await github.createRelease(gh, repo, { tag: str(args.tag), title: optional(args.title), notes: optional(args.notes), branch: optional(args.branch), prerelease: bool(args.prerelease) });
      return done(`Published release ${str(args.tag)} of ${repo.fullName}.`, link("Open release", url));
    }
    case "run_github_workflow": {
      const url = await github.runWorkflow(gh, repo, { workflow: str(args.workflow), branch: optional(args.branch) });
      return done(`Started "${str(args.workflow)}" in ${repo.fullName}. Results appear on GitHub in a moment.`, link("Open workflow", url));
    }
    case "launch_github_project": return launch(gh, repo, optional(args.branch));
    default: throw new AppError(`Unknown GitHub action: ${name}`, 400);
  }
}

async function launch(gh: GitHub, repo: github.Repository, branch?: string): Promise<GitHubToolResult> {
  const result = await github.launchProject(gh, repo, branch);
  const live = result.liveUrl ? [{ label: "Open live site", url: result.liveUrl }] : [];
  const browser = result.browserUrl ? [{ label: "Run in browser", url: result.browserUrl }] : [];
  const codespace = [{ label: "Open in Codespaces", url: result.codespaceUrl }];
  // The app opens the first link, so a site that is still being published comes later.
  const links = result.ready ? [...live, ...browser, ...codespace] : [...browser, ...live, ...codespace];
  if (result.liveUrl) return done(result.ready ? `${repo.fullName} is live at ${result.liveUrl}` : `GitHub is publishing ${repo.fullName} at ${result.liveUrl}. It is usually ready in a minute or two.`, { links });
  const how = result.browserUrl
    ? "Run it in your browser with StackBlitz, or in a GitHub Codespace."
    : `Open it in a GitHub Codespace, a cloud computer that uses your GitHub allowance, and start it there.${result.kind === "node" ? " Running it straight in the browser needs a public repository." : ""}`;
  return done(`${result.note ? `${result.note} ` : ""}${repo.fullName} is ready to run. ${how}`, { links });
}

export function githubLinks(data: unknown): { label: string; url: string }[] {
  const links = (data as { links?: unknown } | undefined)?.links;
  return objects(links).map((item) => ({ label: str(item.label), url: str(item.url) })).filter((item) => item.label && item.url.startsWith("https://"));
}
