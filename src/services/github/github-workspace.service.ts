/**
 * Repository work a user would otherwise do on github.com or with the GitHub CLI.
 *
 * Commits use the Git data API: one commit holds any number of added, changed and deleted files,
 * branches only ever move forward, and nothing is force-pushed.
 */

import { AppError } from "../../utils/errors";
import type { GitHub } from "./github-client";
import { safeRepositoryPath, textOf, type ProjectFile } from "./project-files";

/* eslint-disable @typescript-eslint/no-explicit-any */

const MAX_TEXT = 60_000;
const TREE_BYTES_PER_REQUEST = 4 * 1024 * 1024;
const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");
const bad = (message: string): AppError => new AppError(message, 400);

export interface Repository {
  fullName: string;
  description: string;
  private: boolean;
  defaultBranch: string;
  url: string;
  canWrite: boolean;
}

function toRepository(data: any): Repository {
  return {
    fullName: data.full_name,
    description: data.description ?? "",
    private: Boolean(data.private),
    defaultBranch: data.default_branch ?? "main",
    url: data.html_url,
    canWrite: Boolean(data.permissions?.push ?? true),
  };
}

// ─── Reading ──────────────────────────────────────────────────────────────────

/** Accepts "owner/name", a github.com link, or just the name of one of the user's repositories. */
export async function findRepository(gh: GitHub, reference: string): Promise<Repository> {
  const cleaned = reference.trim().replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  const [first, second] = cleaned.split("/");
  if (!first || !/^[\w.-]+$/.test(first) || (second && !/^[\w.-]+$/.test(second))) throw bad("Name the GitHub repository, for example owner/project.");
  const owner = second ? first : (await gh.request("GET", "/user")).data.login;
  return toRepository((await gh.request("GET", `/repos/${owner}/${second ?? first}`)).data);
}

export async function listRepositories(gh: GitHub): Promise<Repository[]> {
  const { data } = await gh.request("GET", "/user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member");
  return data.map(toRepository);
}

interface TreeEntry { path: string; mode: string; type: string; sha: string; size?: number }

async function readTree(gh: GitHub, repo: string, ref: string): Promise<TreeEntry[]> {
  const { data, status } = await gh.request("GET", `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, undefined, [404, 409]);
  if (status !== 200) return [];
  if (data.truncated) throw bad("This repository is too large to change from here. Use Git for it.");
  return data.tree;
}

export async function listFiles(gh: GitHub, repo: string, branch: string, folder = ""): Promise<{ path: string; size: number }[]> {
  const prefix = folder.trim() ? `${safeRepositoryPath(folder.replace(/\/+$/, ""))}/` : "";
  return (await readTree(gh, repo, branch))
    .filter((entry) => entry.type === "blob" && entry.path.startsWith(prefix))
    .map((entry) => ({ path: entry.path, size: entry.size ?? 0 }));
}

export async function readFile(gh: GitHub, repo: string, path: string, branch: string, maxChars = MAX_TEXT): Promise<{ path: string; text: string | null; truncated: boolean }> {
  const safe = safeRepositoryPath(path);
  const { data } = await gh.request("GET", `/repos/${repo}/contents/${encodePath(safe)}?ref=${encodeURIComponent(branch)}`);
  if (Array.isArray(data)) throw bad(`"${safe}" is a folder. List its files instead.`);
  const blob = data.content ? data : (await gh.request("GET", `/repos/${repo}/git/blobs/${data.sha}`)).data;
  const text = textOf(Buffer.from(String(blob.content ?? ""), "base64"));
  return { path: safe, text: text?.slice(0, maxChars) ?? null, truncated: (text?.length ?? 0) > maxChars };
}

export type ActivityKind = "commits" | "branches" | "releases" | "workflow_runs" | "workflows";

export async function listActivity(gh: GitHub, repo: string, kind: ActivityKind): Promise<{ title: string; url: string }[]> {
  if (kind === "commits") {
    const { data, status } = await gh.request("GET", `/repos/${repo}/commits?per_page=20`, undefined, [409]);
    return status === 409 ? [] : data.map((c: any) => ({ title: `${c.sha.slice(0, 7)} ${String(c.commit.message).split("\n")[0]} (${c.author?.login ?? c.commit.author?.name ?? "unknown"}, ${c.commit.author?.date?.slice(0, 10) ?? ""})`, url: c.html_url }));
  }
  if (kind === "branches") return (await gh.request("GET", `/repos/${repo}/branches?per_page=100`)).data.map((b: any) => ({ title: `${b.name}${b.protected ? " (protected)" : ""}`, url: `https://github.com/${repo}/tree/${encodePath(b.name)}` }));
  if (kind === "releases") return (await gh.request("GET", `/repos/${repo}/releases?per_page=20`)).data.map((r: any) => ({ title: `${r.tag_name} ${r.name ?? ""}`.trim(), url: r.html_url }));
  if (kind === "workflows") return (await gh.request("GET", `/repos/${repo}/actions/workflows?per_page=50`)).data.workflows.map((w: any) => ({ title: `${w.name} (${String(w.path).split("/").pop()})`, url: w.html_url }));
  return (await gh.request("GET", `/repos/${repo}/actions/runs?per_page=15`)).data.workflow_runs.map((r: any) => ({ title: `${r.name} on ${r.head_branch}: ${r.conclusion ?? r.status}`, url: r.html_url }));
}

export async function readPullRequest(gh: GitHub, repo: string, number: number): Promise<Record<string, unknown>> {
  const base = `/repos/${repo}/pulls/${issueNumber(number)}`;
  const [{ data: pr }, { data: files }] = await Promise.all([gh.request("GET", base), gh.request("GET", `${base}/files?per_page=100`)]);
  let budget = MAX_TEXT;
  return {
    number: pr.number, title: pr.title, body: pr.body ?? "", state: pr.merged ? "merged" : pr.state, draft: pr.draft, author: pr.user?.login,
    from: pr.head?.ref, into: pr.base?.ref, mergeable: pr.mergeable, url: pr.html_url,
    files: files.map((file: any) => {
      const patch = String(file.patch ?? "").slice(0, budget);
      budget -= patch.length;
      return { path: file.filename, status: file.status, additions: file.additions, deletions: file.deletions, patch: patch || "(not shown)" };
    }),
  };
}

export async function readIssue(gh: GitHub, repo: string, number: number): Promise<Record<string, unknown>> {
  const base = `/repos/${repo}/issues/${issueNumber(number)}`;
  const [{ data: issue }, { data: comments }] = await Promise.all([gh.request("GET", base), gh.request("GET", `${base}/comments?per_page=50`)]);
  return {
    number: issue.number, title: issue.title, body: issue.body ?? "", state: issue.state, author: issue.user?.login, url: issue.html_url,
    labels: (issue.labels ?? []).map((label: any) => label.name ?? label), assignees: (issue.assignees ?? []).map((user: any) => user.login),
    comments: comments.map((comment: any) => ({ author: comment.user?.login, body: String(comment.body ?? "").slice(0, 4000) })),
  };
}

export async function searchGitHub(gh: GitHub, kind: "repositories" | "code" | "issues", query: string): Promise<{ title: string; url: string }[]> {
  if (!query.trim()) throw bad("What should I search for on GitHub?");
  const { data } = await gh.request("GET", `/search/${kind}?per_page=15&q=${encodeURIComponent(query)}`);
  return data.items.map((item: any) => ({ title: kind === "repositories" ? item.full_name : kind === "code" ? `${item.repository.full_name}: ${item.path}` : `#${item.number} ${item.title}`, url: item.html_url }));
}

function issueNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw bad("A valid GitHub number is required.");
  return value;
}

// ─── Committing ───────────────────────────────────────────────────────────────

export interface CommitInput {
  repo: Repository;
  message: string;
  branch?: string;
  files?: ProjectFile[];
  deletePaths?: string[];
}

export interface CommitResult {
  sha: string;
  url: string;
  branch: string;
  changed: string[];
  deleted: string[];
}

export function branchName(value: string): string {
  const name = value.trim().replace(/^refs\/heads\//, "");
  if (!/^(?!\/|.*(?:\/\/|\.\.|@\{|\\|\.lock$|\/$|\.$))[^\s~^:?*[\x00-\x1f]{1,200}$/.test(name)) throw bad(`"${value.slice(0, 80)}" is not a valid branch name.`);
  return name;
}

async function headOf(gh: GitHub, repo: string, branch: string): Promise<string | null> {
  const { status, data } = await gh.request("GET", `/repos/${repo}/git/ref/heads/${encodePath(branch)}`, undefined, [404, 409]);
  return status === 200 ? data.object.sha : null;
}

async function inBatches<T, R>(items: T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) results.push(...(await Promise.all(items.slice(i, i + size).map(work))));
  return results;
}

/** Every file at or below the given paths. A path that matches nothing is an error, not a no-op. */
function expandDeletes(tree: TreeEntry[], paths: string[]): string[] {
  const files = tree.filter((entry) => entry.type === "blob").map((entry) => entry.path);
  return [...new Set(paths.flatMap((value) => {
    const path = safeRepositoryPath(value.replace(/\/+$/, ""));
    const matches = files.filter((file) => file === path || file.startsWith(`${path}/`));
    if (!matches.length) throw bad(`"${path}" does not exist in this branch. Nothing was changed.`);
    return matches;
  }))];
}

export async function commitFiles(gh: GitHub, input: CommitInput): Promise<CommitResult> {
  const repo = input.repo.fullName;
  const branch = branchName(input.branch || input.repo.defaultBranch);
  const message = input.message.trim();
  const files = [...new Map((input.files ?? []).map((file) => [safeRepositoryPath(file.path), file.content])).entries()];
  if (!message) throw bad("Write a commit message.");
  if (!files.length && !input.deletePaths?.length) throw bad("There are no files to commit.");
  if (!input.repo.canWrite) throw bad(`This GitHub account cannot write to ${repo}. Fork it first, or ask for access.`);
  if (!gh.hasScope("workflow") && files.some(([path]) => path.startsWith(".github/workflows/"))) {
    throw bad("This GitHub connection may not change GitHub Actions workflows yet. Open Settings, Connected accounts, disconnect GitHub, then connect it again and approve the new access.");
  }

  if (!(await headOf(gh, repo, branch))) {
    if (await headOf(gh, repo, input.repo.defaultBranch)) throw bad(`The branch "${branch}" does not exist in ${repo}. Create it first.`);
    return firstCommit(gh, input, branch, message, files);
  }

  // Binary files need their own upload; text travels inside the tree.
  const contents = await inBatches(files, 6, async ([path, content]) => {
    const text = textOf(content);
    if (text !== null) return { path, content: text, size: content.length };
    const { data } = await blobIn(gh, repo, content);
    return { path, sha: data.sha as string, size: 100 };
  });

  for (let attempt = 1; ; attempt++) {
    const head = await headOf(gh, repo, branch);
    if (!head) throw bad(`The branch "${branch}" was deleted while committing. Nothing was changed.`);
    const { data: parent } = await gh.request("GET", `/repos/${repo}/git/commits/${head}`);
    const existing = await readTree(gh, repo, parent.tree.sha);
    const modes = new Map(existing.map((entry) => [entry.path, entry.mode]));
    const written = new Set(files.map(([path]) => path));
    const deleted = expandDeletes(existing, input.deletePaths ?? []).filter((path) => !written.has(path));

    const entries: { size: number; entry: Record<string, unknown> }[] = [
      ...contents.map(({ size, path, ...value }) => ({ size, entry: { path, mode: modes.get(path) === "100755" ? "100755" : "100644", type: "blob", ...value } })),
      ...deleted.map((path) => ({ size: 100, entry: { path, mode: "100644", type: "blob", sha: null } })),
    ];
    let tree: string = parent.tree.sha;
    for (let i = 0; i < entries.length; ) {
      const batch: Record<string, unknown>[] = [];
      for (let bytes = 0; i < entries.length && (!batch.length || bytes + entries[i].size <= TREE_BYTES_PER_REQUEST); i++) {
        bytes += entries[i].size;
        batch.push(entries[i].entry);
      }
      tree = (await gh.request("POST", `/repos/${repo}/git/trees`, { base_tree: tree, tree: batch })).data.sha;
    }
    if (tree === parent.tree.sha) throw bad(`${repo} already has exactly these files. Nothing was committed.`);

    const { data: commit } = await gh.request("POST", `/repos/${repo}/git/commits`, { message, tree, parents: [head] });
    const moved = await gh.request("PATCH", `/repos/${repo}/git/refs/heads/${encodePath(branch)}`, { sha: commit.sha, force: false }, [409, 422]);
    if (moved.status === 200) return { sha: commit.sha, url: `https://github.com/${repo}/commit/${commit.sha}`, branch, changed: files.map(([path]) => path), deleted };
    // Someone else pushed in the meantime: build again on top of their work, once.
    if (attempt >= 2 || (await headOf(gh, repo, branch)) === head) {
      throw bad(`GitHub did not accept the commit on "${branch}": ${moved.data?.message ?? "the branch is protected"}. Commit to a new branch and open a pull request instead.`);
    }
  }
}

function blobIn(gh: GitHub, repo: string, content: Buffer) {
  return gh.request("POST", `/repos/${repo}/git/blobs`, { content: content.toString("base64"), encoding: "base64" });
}

/** The Git data API refuses an empty repository, so its first file goes through the contents API. */
async function firstCommit(gh: GitHub, input: CommitInput, branch: string, message: string, files: [string, Buffer][]): Promise<CommitResult> {
  if (!files.length) throw bad(`${input.repo.fullName} is empty, so there is nothing to delete.`);
  const [[path, content], ...rest] = files;
  const { data } = await gh.request("PUT", `/repos/${input.repo.fullName}/contents/${encodePath(path)}`, { message, branch, content: content.toString("base64") });
  const first = { sha: data.commit.sha, url: data.commit.html_url, branch, changed: [path], deleted: [] };
  if (!rest.length) return first;
  const next = await commitFiles(gh, { ...input, branch, files: rest.map(([p, c]) => ({ path: p, content: c })), deletePaths: [] });
  return { ...next, changed: [path, ...next.changed] };
}

// ─── Repositories ─────────────────────────────────────────────────────────────

export async function createRepository(
  gh: GitHub,
  input: { name: string; description?: string; private?: boolean; organization?: string; files?: ProjectFile[]; message?: string },
): Promise<{ repo: Repository; commit?: CommitResult; filesError?: string }> {
  const name = input.name.trim().replace(/\s+/g, "-");
  if (!/^[\w.-]{1,100}$/.test(name)) throw bad("Repository names can use letters, numbers, dots, dashes and underscores.");
  const target = input.organization ? `/orgs/${encodeURIComponent(input.organization)}/repos` : "/user/repos";
  const { data } = await gh.request("POST", target, { name, description: input.description ?? "", private: input.private ?? true, auto_init: true });
  const repo = toRepository(data);
  if (!input.files?.length) return { repo };
  try {
    // GitHub prepares the first commit in the background.
    for (let i = 0; i < 6 && !(await headOf(gh, repo.fullName, repo.defaultBranch)); i++) await new Promise((resolve) => setTimeout(resolve, 500));
    return { repo, commit: await commitFiles(gh, { repo, message: input.message || "Add project files", files: input.files }) };
  } catch (error) {
    return { repo, filesError: error instanceof Error ? error.message : "The files could not be added." };
  }
}

export async function updateRepository(
  gh: GitHub,
  repo: Repository,
  input: { name?: string; description?: string; private?: boolean; archived?: boolean; defaultBranch?: string; homepage?: string },
): Promise<Repository> {
  const changes = Object.fromEntries(Object.entries({
    name: input.name?.trim(), description: input.description, private: input.private, archived: input.archived, homepage: input.homepage,
    default_branch: input.defaultBranch ? branchName(input.defaultBranch) : undefined,
  }).filter(([, value]) => value !== undefined));
  if (!Object.keys(changes).length) throw bad("What should change in this repository?");
  return toRepository((await gh.request("PATCH", `/repos/${repo.fullName}`, changes)).data);
}

export const DELETE_ACCESS_MISSING =
  "This GitHub connection may not delete repositories yet. Open Settings, Connected accounts, disconnect GitHub, then connect it again and approve the new access.";

export async function deleteRepository(gh: GitHub, repo: Repository): Promise<void> {
  if (!gh.hasScope("delete_repo")) throw bad(DELETE_ACCESS_MISSING);
  await gh.request("DELETE", `/repos/${repo.fullName}`);
}

export async function forkRepository(gh: GitHub, repo: Repository): Promise<Repository> {
  return toRepository((await gh.request("POST", `/repos/${repo.fullName}/forks`, {})).data);
}

// ─── Branches, pull requests, issues, releases ───────────────────────────────

export async function createBranch(gh: GitHub, repo: Repository, name: string, from?: string): Promise<string> {
  const branch = branchName(name);
  const source = branchName(from || repo.defaultBranch);
  const sha = await headOf(gh, repo.fullName, source);
  if (!sha) throw bad(`The branch "${source}" does not exist or has no commits.`);
  await gh.request("POST", `/repos/${repo.fullName}/git/refs`, { ref: `refs/heads/${branch}`, sha });
  return branch;
}

export async function deleteBranch(gh: GitHub, repo: Repository, name: string): Promise<void> {
  const branch = branchName(name);
  if (branch === repo.defaultBranch) throw bad(`"${branch}" is the main branch of ${repo.fullName}, so it was not deleted.`);
  await gh.request("DELETE", `/repos/${repo.fullName}/git/refs/heads/${encodePath(branch)}`);
}

export async function createPullRequest(gh: GitHub, repo: Repository, input: { title: string; head: string; base?: string; body?: string; draft?: boolean }): Promise<{ number: number; url: string }> {
  if (!input.title.trim()) throw bad("Give the pull request a title.");
  const { data } = await gh.request("POST", `/repos/${repo.fullName}/pulls`, { title: input.title, head: branchName(input.head), base: branchName(input.base || repo.defaultBranch), body: input.body ?? "", draft: input.draft ?? false });
  return { number: data.number, url: data.html_url };
}

export async function mergePullRequest(gh: GitHub, repo: Repository, number: number, method: "merge" | "squash" | "rebase" = "merge"): Promise<void> {
  const base = `/repos/${repo.fullName}/pulls/${issueNumber(number)}`;
  const { data: pr } = await gh.request("GET", base);
  if (pr.merged) throw bad(`Pull request #${number} is already merged.`);
  // Tied to the version just read, so a later push is never merged unseen.
  const { data, status } = await gh.request("PUT", `${base}/merge`, { merge_method: method, sha: pr.head.sha }, [405, 409]);
  if (status !== 200 || !data.merged) throw bad(`Pull request #${number} could not be merged: ${data?.message ?? "it has conflicts or failing checks"}.`);
}

export type ReviewVerdict = "approve" | "request_changes" | "comment";

export async function reviewPullRequest(
  gh: GitHub,
  repo: Repository,
  number: number,
  input: { verdict: ReviewVerdict; body: string; comments?: { path: string; line: number; body: string }[] },
): Promise<string> {
  if (!input.body.trim() && input.verdict !== "approve") throw bad("Write the review first.");
  const { data } = await gh.request("POST", `/repos/${repo.fullName}/pulls/${issueNumber(number)}/reviews`, {
    event: { approve: "APPROVE", request_changes: "REQUEST_CHANGES", comment: "COMMENT" }[input.verdict],
    body: input.body,
    comments: (input.comments ?? []).map((comment) => ({ path: safeRepositoryPath(comment.path), line: issueNumber(comment.line), side: "RIGHT", body: comment.body })),
  });
  return data.html_url;
}

export async function createIssue(gh: GitHub, repo: Repository, input: { title: string; body?: string; labels?: string[] }): Promise<{ number: number; url: string }> {
  if (!input.title.trim()) throw bad("Give the issue a title.");
  const { data } = await gh.request("POST", `/repos/${repo.fullName}/issues`, { title: input.title, body: input.body ?? "", labels: input.labels ?? [] });
  return { number: data.number, url: data.html_url };
}

/** Works for issues and pull requests, which share numbers and comments on GitHub. */
export async function updateIssue(
  gh: GitHub,
  repo: Repository,
  number: number,
  input: { title?: string; body?: string; state?: "open" | "closed"; labels?: string[]; comment?: string },
): Promise<string> {
  const base = `/repos/${repo.fullName}/issues/${issueNumber(number)}`;
  const changes = Object.fromEntries(Object.entries({ title: input.title, body: input.body, state: input.state, labels: input.labels }).filter(([, value]) => value !== undefined));
  if (!Object.keys(changes).length && !input.comment?.trim()) throw bad("What should change on this issue?");
  let url = `https://github.com/${repo.fullName}/issues/${number}`;
  if (input.comment?.trim()) url = (await gh.request("POST", `${base}/comments`, { body: input.comment })).data.html_url;
  if (Object.keys(changes).length) await gh.request("PATCH", base, changes);
  return url;
}

export async function createRelease(gh: GitHub, repo: Repository, input: { tag: string; title?: string; notes?: string; branch?: string; prerelease?: boolean }): Promise<string> {
  const { data } = await gh.request("POST", `/repos/${repo.fullName}/releases`, {
    tag_name: branchName(input.tag), name: input.title || input.tag, body: input.notes ?? "",
    target_commitish: branchName(input.branch || repo.defaultBranch), prerelease: input.prerelease ?? false, generate_release_notes: !input.notes,
  });
  return data.html_url;
}

export async function runWorkflow(gh: GitHub, repo: Repository, input: { workflow: string; branch?: string; inputs?: Record<string, unknown> }): Promise<string> {
  const { data } = await gh.request("GET", `/repos/${repo.fullName}/actions/workflows?per_page=100`);
  const wanted = input.workflow.trim().toLowerCase();
  const match = data.workflows.find((w: any) => [w.name, w.path, String(w.path).split("/").pop()].some((value) => String(value).toLowerCase() === wanted));
  if (!match) throw bad(`No workflow named "${input.workflow}". Available: ${data.workflows.map((w: any) => w.name).join(", ") || "none"}.`);
  await gh.request("POST", `/repos/${repo.fullName}/actions/workflows/${match.id}/dispatches`, { ref: branchName(input.branch || repo.defaultBranch), inputs: input.inputs ?? {} });
  return match.html_url;
}

// ─── Running a project ────────────────────────────────────────────────────────

export interface LaunchResult {
  kind: "website" | "node" | "other";
  /** A public address served by GitHub Pages. */
  liveUrl?: string;
  /** False while GitHub is still publishing. */
  ready?: boolean;
  /** Opens and runs the project in a browser tab. Public repositories only. */
  browserUrl?: string;
  /** A cloud computer with the project, using the user's own GitHub allowance. */
  codespaceUrl: string;
  note?: string;
}

export function runLinks(repo: Repository, branch: string, kind: LaunchResult["kind"]): Pick<LaunchResult, "browserUrl" | "codespaceUrl"> {
  const at = `${repo.fullName}/tree/${encodePath(branch)}`;
  return {
    ...(kind !== "other" && !repo.private ? { browserUrl: `https://stackblitz.com/github/${at}` } : {}),
    codespaceUrl: `https://codespaces.new/${at}`,
  };
}

export async function projectKind(gh: GitHub, repo: Repository, branch: string): Promise<{ kind: LaunchResult["kind"]; sitePath?: "/" | "/docs" }> {
  const paths = new Set((await readTree(gh, repo.fullName, branch)).map((entry) => entry.path));
  if (paths.has("package.json")) return { kind: "node" };
  if (paths.has("index.html")) return { kind: "website", sitePath: "/" };
  if (paths.has("docs/index.html")) return { kind: "website", sitePath: "/docs" };
  return { kind: "other" };
}

/** Runs the project on GitHub's or StackBlitz's machines. Its code never runs on our server. */
export async function launchProject(gh: GitHub, repo: Repository, branchInput?: string, waitMs = 3000): Promise<LaunchResult> {
  const branch = branchName(branchInput || repo.defaultBranch);
  const { kind, sitePath } = await projectKind(gh, repo, branch);
  const links = runLinks(repo, branch, kind);
  if (kind !== "website") return { kind, ...links };

  const pages = `/repos/${repo.fullName}/pages`;
  const created = await gh.request("POST", pages, { source: { branch, path: sitePath } }, [403, 404, 409, 422]);
  if (![201, 409].includes(created.status)) {
    return { kind, ...links, note: repo.private ? "GitHub publishes private repositories only on paid plans. Make the repository public to get a live address." : `GitHub Pages could not be turned on: ${created.data?.message ?? "not allowed"}.` };
  }
  let site = (await gh.request("GET", pages, undefined, [404])).data;
  for (let i = 0; i < 5 && site?.status !== "built" && site?.status !== "errored"; i++) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    site = (await gh.request("GET", pages, undefined, [404])).data;
  }
  return { kind, ...links, liveUrl: site?.html_url, ready: site?.status === "built" };
}
