import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { prepareAssistantAttachment } from "../ai/attachment.service";
import { githubErrorMessage } from "./github-client";
import { GITHUB_TOOLS, needsAttachedFile, summarizeGitHubAction } from "./github-tools";
import { branchName, runLinks } from "./github-workspace.service";
import { MAX_PROJECT_FILES, projectFilesFrom, safeRepositoryPath, textOf } from "./project-files";

const zip = (files: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path, value]) => [path, strToU8(value)]))));

test("a zip becomes repository files without secrets, generated folders or unsafe paths", () => {
  const { files, skipped } = projectFilesFrom("app.zip", zip({
    "app/index.js": "1", "app/.env": "KEY=1", "app/.env.example": "KEY=", "app/config/server.pem": "x", "app/node_modules/a/i.js": "x", "app/.git/HEAD": "x", "__MACOSX/app/._index.js": "x",
  }), "web/");
  assert.deepEqual(files.map((file) => file.path).sort(), ["web/.env.example", "web/index.js"]);
  assert.deepEqual(skipped.map((file) => file.path).sort(), ["app/.env", "app/config/server.pem"]);
  assert.throws(() => projectFilesFrom("evil.zip", zip({ "../../etc/passwd": "x" })), /not a valid file path/);
  assert.throws(() => projectFilesFrom("many.zip", zip(Object.fromEntries(Array.from({ length: MAX_PROJECT_FILES + 1 }, (_, i) => [`f${i}`, ""])))), /more than 500 files/);
  assert.throws(() => projectFilesFrom("bad.zip", Buffer.from("PK\x03\x04broken")), /could not be opened/);
  assert.throws(() => projectFilesFrom(".env", Buffer.from("KEY=1")), /passwords or keys/);
  assert.deepEqual(projectFilesFrom("notes.txt", Buffer.from("hi"), "docs").files.map((file) => file.path), ["docs/notes.txt"]);
});

test("paths and branch names cannot leave the repository", () => {
  assert.equal(safeRepositoryPath("./src\\a.ts"), "src/a.ts");
  for (const path of ["", "..", "a/../b", "a//b", ".git/config", "a/.GIT/x", "a\nb"]) assert.throws(() => safeRepositoryPath(path), path);
  assert.equal(branchName("refs/heads/feature/x"), "feature/x");
  for (const name of ["", "a..b", "a b", "/a", "a/", "a.lock", "a~1", "a:b"]) assert.throws(() => branchName(name), name);
});

test("binary content is detected, so it is never rewritten as text", () => {
  assert.equal(textOf(Buffer.from("héllo")), "héllo");
  assert.equal(textOf(Buffer.from([0xff, 0xfe, 1])), null);
  assert.equal(textOf(Buffer.from([65, 0, 66])), null);
});

test("an attached zip shows its source, and a large one stays within the limit", () => {
  const read = (files: Record<string, string>, request = "Review this code") => {
    const prepared = prepareAssistantAttachment({ data: zip(files).toString("base64"), mimeType: "application/zip", name: "app.zip" }, request);
    assert.ok(prepared.ok);
    return { kind: prepared.value.kind, text: prepared.value.parts[0].text ?? "" };
  };
  const small = read({ "a/z.js": "const last = 1", "a/README.md": "Read me", "a/.env": "TOKEN=abc" });
  assert.equal(small.kind, "archive");
  assert.ok(small.text.indexOf("Read me") < small.text.indexOf("const last"));
  assert.ok(small.text.includes(".env") && !small.text.includes("TOKEN=abc"));
  assert.ok(read({ "big.txt": "a".repeat(200_000), "small.txt": "tiny" }).text.length < 125_000);
});

test("a file that cannot be read is accepted only when it is being stored", () => {
  const file = { data: Buffer.from("MZ\0binary").toString("base64"), mimeType: "application/octet-stream", name: "tool.exe" };
  assert.equal(prepareAssistantAttachment(file, "What does this do? Do not save it.").ok, false);
  const stored = prepareAssistantAttachment(file, "Upload this to my repository");
  assert.equal(stored.ok && stored.value.kind, "stored");
});

test("confirmations describe the real effect", () => {
  assert.match(summarizeGitHubAction("delete_github_repo", { repo: "sam/app" }), /^Permanently delete the GitHub repository sam\/app,.*cannot be undone\.$/);
  assert.equal(
    summarizeGitHubAction("commit_github_files", { repo: "sam/app", message: "Tidy", attachmentName: "logo.png", files: [{ path: "a" }], edits: [{ path: "b" }, { path: "b" }], deletePaths: ["c", "d"] }),
    'Commit and push to sam/app: add logo.png and a; change b; delete c, d.',
  );
  assert.match(summarizeGitHubAction("create_github_repo", { name: "x", attachmentName: "x.zip" }), /private GitHub repository "x" with everything in x\.zip/);
  assert.match(summarizeGitHubAction("update_github_repo", { repo: "sam/app", private: false }), /anyone can see/);
  for (const tool of GITHUB_TOOLS) assert.doesNotMatch(summarizeGitHubAction(tool.name, { repo: "a/b", number: 1 }), /undefined|^Run [a-z]+_/, tool.name);
  assert.equal(needsAttachedFile("commit_github_files", { attachmentName: "a.zip" }), true);
  assert.equal(needsAttachedFile("commit_github_files", {}), false);
  assert.equal(needsAttachedFile("upload_to_drive", {}), true);
});

test("GitHub errors tell the user what to do", () => {
  assert.match(githubErrorMessage(401, null), /connect it again/);
  assert.match(githubErrorMessage(422, { message: "Validation Failed", errors: [{ message: "name already exists" }] }), /name already exists/);
  assert.match(githubErrorMessage(403, { message: "x" }, true), /Wait a few minutes/);
});

test("run links are offered only where the project can run", () => {
  const repo = { fullName: "sam/app", description: "", private: false, defaultBranch: "main", url: "", canWrite: true };
  assert.equal(runLinks(repo, "main", "node").browserUrl, "https://stackblitz.com/github/sam/app/tree/main");
  assert.equal(runLinks({ ...repo, private: true }, "main", "node").browserUrl, undefined);
  assert.equal(runLinks(repo, "main", "other").browserUrl, undefined);
});
