const test = require('node:test'), assert = require('node:assert/strict');
const { startSandbox } = require('./runtime.cjs');
const { createGitHub } = require('./github-fake.cjs');
const { zipSync, strToU8 } = require('../node_modules/fflate');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1kAAAAASUVORK5CYII=', 'base64');
const project = Buffer.from(zipSync({
  'site/index.html': strToU8('<h1>Hello</h1>'), 'site/src/app.js': strToU8('console.log("hi")\n'), 'site/logo.png': new Uint8Array(PNG),
  'site/.env': strToU8('API_KEY=secret'), 'site/node_modules/x/index.js': strToU8('x'), 'site/.git/config': strToU8('x'),
}));
const zip = { base64: project.toString('base64'), mimeType: 'application/zip', name: 'site.zip' };

test('GitHub work runs through the real assistants', async t => {
  const s = await startSandbox({ port: 4351 }), uid = s.config.userId;
  const originalFetch = global.fetch, hub = createGitHub();
  global.fetch = (input, init) => new URL(String(input)).hostname === 'api.github.com' ? hub.handle(input, init) : originalFetch(input, init);
  const connect = scopes => s.load('services/integrations/tokenStore.js').upsertIntegration(uid, 'github', { accessToken: 'fixture', scopes }, { sandbox: true });
  await connect(['repo', 'read:user', 'workflow']);
  const agent = s.load('services/personal-assistant/personal-assistant.service.js');
  const run = async (name, args, attachment) => agent.executeAction(uid, name, args, { attachment });
  const model = s.load('services/ai/geminiClient.js');
  // The next model replies, in order. Every request it receives is kept.
  let replies = [], requests = [];
  model.isGeminiLive = () => true;
  model.geminiGenerateContent = async options => { requests.push(options); const next = replies.shift(); return typeof next === 'string' ? { raw: next } : { raw: '', functionCall: next }; };
  const plan = (message, calls, options = {}) => { replies = [...calls]; requests = []; return agent.command(uid, message, options); };

  try {
    await t.test('a new repository receives every project file from the zip and no secrets', async () => {
      const result = await run('create_github_repo', { name: 'my site', attachmentName: 'site.zip' }, zip);
      assert.equal(result.ok, true, result.message);
      assert.match(result.message, /private repository sam\/my-site with 3 files/);
      assert.match(result.message, /\.env/);
      const files = hub.files('sam/my-site');
      assert.deepEqual(Object.keys(files).sort(), ['README.md', 'index.html', 'logo.png', 'src/app.js']);
      assert.deepEqual(files['logo.png'], PNG);
      assert.equal(hub.get('sam/my-site').private, true);
    });

    await t.test('one commit adds, edits and deletes files and keeps everything else', async () => {
      hub.add('app', { files: { 'a.txt': 'one two three', 'keep.txt': 'keep', 'old/x.txt': 'x', 'old/y.txt': 'y', 'older.txt': 'z' } });
      const before = hub.get('sam/app').refs.main;
      const result = await run('commit_github_files', { repo: 'app', message: 'Tidy', files: [{ path: 'new/b.txt', content: 'B' }, { path: 'empty.txt' }], edits: [{ path: 'a.txt', find: 'two', replace: '2' }], deletePaths: ['old'] });
      assert.equal(result.ok, true, result.message);
      const files = Object.fromEntries(Object.entries(hub.files('sam/app')).map(([path, bytes]) => [path, String(bytes)]));
      assert.deepEqual(files, { 'a.txt': 'one 2 three', 'keep.txt': 'keep', 'older.txt': 'z', 'new/b.txt': 'B', 'empty.txt': '' });
      const repo = hub.get('sam/app');
      assert.deepEqual(repo.commits[repo.refs.main].parents, [before]);
      assert.match(agent.deriveOpenLinks('commit_github_files', {}, result.data)[0].url, /^https:\/\/github\.com\/sam\/app\/commit\//);
    });

    await t.test('an empty repository accepts its first commit', async () => {
      hub.add('empty');
      const result = await run('commit_github_files', { repo: 'empty', message: 'First', attachmentName: 'site.zip', attachmentFolder: 'web' }, zip);
      assert.equal(result.ok, true, result.message);
      assert.deepEqual(Object.keys(hub.files('sam/empty')).sort(), ['web/index.html', 'web/logo.png', 'web/src/app.js']);
    });

    await t.test('work pushed by someone else at the same moment is kept', async () => {
      hub.hooks.beforeMove = repo => { const id = 'c'.repeat(40), head = repo.refs.main; repo.trees.other = { ...repo.trees[repo.commits[head].tree.sha], 'theirs.txt': { sha: 'theirs', mode: '100644' } }; repo.blobs.theirs = Buffer.from('theirs'); repo.commits[id] = { sha: id, tree: { sha: 'other' }, parents: [head] }; repo.refs.main = id; };
      const result = await run('commit_github_files', { repo: 'sam/app', message: 'Mine', files: [{ path: 'mine.txt', content: 'mine' }] });
      assert.equal(result.ok, true, result.message);
      assert('theirs.txt' in hub.files('sam/app') && 'mine.txt' in hub.files('sam/app'));
    });

    await t.test('refused commits explain why and change nothing', async () => {
      const repo = hub.get('sam/app'), head = repo.refs.main;
      repo.protected = 'main';
      assert.match((await run('commit_github_files', { repo: 'app', message: 'x', files: [{ path: 'q', content: 'q' }] })).message, /Protected branch.*pull request/);
      delete repo.protected;
      for (const [args, reason] of [
        [{ deletePaths: ['missing.txt'] }, /does not exist/], [{ files: [{ path: '../up', content: '' }] }, /not a valid file path/], [{ files: [{ path: '.git/config', content: '' }] }, /not a valid file path/],
        [{ edits: [{ path: 'a.txt', find: 'nope', replace: '' }] }, /was not found/], [{ edits: [{ path: 'a.txt', find: 'e', replace: '' }] }, /more than once/],
        [{ files: [{ path: 'a.txt', content: 'one 2 three' }] }, /already has exactly/], [{ branch: 'nope', files: [{ path: 'q', content: 'q' }] }, /does not exist/], [{}, /nothing to commit/], [{ attachmentName: 'site.zip' }, /Attach the file again/],
      ]) {
        const result = await run('commit_github_files', { repo: 'app', message: 'x', ...args });
        assert.equal(result.ok, false);
        assert.match(result.message, reason);
      }
      hub.add('theirs', { owner: 'pat', files: { a: 'a' }, push: false });
      assert.match((await run('commit_github_files', { repo: 'pat/theirs', message: 'x', files: [{ path: 'q', content: 'q' }] })).message, /cannot write/);
      assert.equal(repo.refs.main, head);
    });

    await t.test('branch, pull request, review and merge', async () => {
      assert.equal((await run('commit_github_files', { repo: 'app', message: 'Feature', branch: 'feature/one', createBranch: true, files: [{ path: 'f.txt', content: 'f' }] })).ok, true);
      assert.equal('f.txt' in hub.files('sam/app'), false);
      assert.match((await run('create_github_pull_request', { repo: 'app', title: 'One', head: 'feature/one' })).message, /#1/);
      const read = await run('read_github_discussion', { repo: 'app', type: 'pull_request', number: 1 });
      assert.match(JSON.stringify(read.data), /\+new/);
      assert.equal((await run('review_github_pull_request', { repo: 'app', number: 1, verdict: 'request_changes', body: 'Fix it', comments: [{ path: 'index.html', line: 1, body: 'Here' }] })).ok, true);
      assert.deepEqual(hub.get('sam/app').reviews[0], { event: 'REQUEST_CHANGES', body: 'Fix it', comments: [{ path: 'index.html', line: 1, side: 'RIGHT', body: 'Here' }] });
      assert.match((await run('list_github_pull_requests', { repo: 'app' })).message, /#1 One/);
      assert.equal((await run('merge_github_pull_request', { repo: 'app', number: 1 })).ok, true);
      assert.match((await run('merge_github_pull_request', { repo: 'app', number: 1 })).message, /already merged/);
      assert.match((await run('manage_github_branch', { repo: 'app', action: 'delete', branch: 'main' })).message, /not deleted/);
      assert.equal((await run('manage_github_branch', { repo: 'app', action: 'delete', branch: 'feature/one' })).ok, true);
    });

    await t.test('issues, settings, fork, release and workflow', async () => {
      assert.match((await run('create_github_issue', { repo: 'app', title: 'Bug', labels: ['bug'] })).message, /#1/);
      assert.equal((await run('update_github_issue', { repo: 'app', number: 1, comment: 'Done', state: 'closed' })).ok, true);
      assert.deepEqual([hub.get('sam/app').issues[0].state, hub.get('sam/app').comments], ['closed', ['Done']]);
      assert.equal((await run('create_github_release', { repo: 'app', tag: 'v1.0.0' })).ok, true);
      assert.equal((await run('run_github_workflow', { repo: 'app', workflow: 'build' })).ok, true);
      assert.match((await run('run_github_workflow', { repo: 'app', workflow: 'deploy' })).message, /Available: Build/);
      assert.equal((await run('fork_github_repo', { repo: 'pat/theirs' })).ok, true);
      const renamed = await run('update_github_repo', { repo: 'app', newName: 'app-two', private: true, description: '' });
      assert.match(renamed.message, /sam\/app-two/);
      assert.equal(hub.get('sam/app-two').private, true);
    });

    await t.test('a static site goes live, and other projects open in a workspace', async () => {
      hub.add('web', { files: { 'index.html': 'hi' } });
      const live = await run('launch_github_project', { repo: 'web' });
      assert.match(live.message, /live at https:\/\/sam\.github\.io\/web\//);
      assert.equal(agent.deriveOpenLinks('launch_github_project', {}, live.data)[0].url, 'https://sam.github.io/web/');
      hub.add('node', { files: { 'package.json': '{}', 'index.html': '' } });
      assert.equal((await run('launch_github_project', { repo: 'node' })).data.links[0].url, 'https://stackblitz.com/github/sam/node/tree/main');
      assert.equal(hub.get('sam/node').pages, null);
      const hidden = await run('launch_github_project', { repo: 'my-site' });
      assert.match(hidden.message, /private repositories only on paid plans/);
      assert.deepEqual(hidden.data.links.map(link => link.label), ['Open in Codespaces']);
    });

    await t.test('deleting a repository needs the new permission and names the exact repository', async () => {
      const missing = await plan('Delete my web repository', [{ name: 'delete_github_repo', args: { repo: 'web' } }, 'Reconnect GitHub first.']);
      assert.equal(missing.action, null);
      assert.match(JSON.stringify(requests[1].contents), /disconnect GitHub, then connect it again/);
      await connect(['repo', 'read:user', 'workflow', 'delete_repo']);
      const ready = await plan('Delete my web repository', [{ name: 'delete_github_repo', args: { repo: 'web' } }]);
      assert.equal(ready.action.args.repo, 'sam/web');
      assert.match(ready.action.summary, /Permanently delete the GitHub repository sam\/web.*cannot be undone/);
      assert(hub.get('sam/web'), 'nothing is deleted before confirmation');
      assert.equal((await run(ready.action.name, ready.action.args)).ok, true);
      assert.equal(hub.get('sam/web'), undefined);
    });

    await t.test('personal mode reads an attached zip and keeps it for a follow-up', async () => {
      const writes = hub.writes().length;
      const first = await plan('Push this file to GitHub', ['Which repository?'], { attachment: zip });
      const shown = JSON.stringify(requests[0].contents);
      assert(shown.includes('src/app.js') && shown.includes('console.log') && !shown.includes('API_KEY'));
      const next = await plan('app-two', [{ name: 'commit_github_files', args: { repo: 'app-two', message: 'Add site', attachmentName: 'site.zip' } }], { conversationId: first.conversationId, heldFileName: 'site.zip' });
      assert.match(next.action.summary, /Commit and push to sam\/app-two: add everything in site\.zip/);
      assert.equal(hub.writes().length, writes);
      assert.equal((await run(next.action.name, next.action.args, zip)).ok, true);
      assert('src/app.js' in hub.files('sam/app-two'));
    });

    await t.test('any file type can be committed, but its content is never guessed', async () => {
      const binary = { base64: Buffer.from([0, 1, 2, 255, 0]).toString('base64'), mimeType: 'application/octet-stream', name: 'tool.bin' };
      const refused = await plan('What is in this?', [], { attachment: binary });
      assert.match(refused.answer, /can't safely read/);
      const ready = await plan('Commit this file to app-two', [{ name: 'commit_github_files', args: { repo: 'app-two', message: 'Add tool', attachmentName: 'tool.bin' } }], { attachment: binary });
      assert.match(JSON.stringify(requests[0].contents), /content cannot be read here/);
      assert.equal((await run(ready.action.name, ready.action.args, binary)).ok, true);
      assert.deepEqual(hub.files('sam/app-two')['tool.bin'], Buffer.from([0, 1, 2, 255, 0]));
    });

    await t.test('work mode commits only the reviewed file', async () => {
      const api = async (path, body, expected = 200) => {
        const response = await originalFetch(s.config.base + '/api/v1/accountant/assistant' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + s.config.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const data = await response.json();
        assert.equal(response.status, expected, JSON.stringify(data));
        return data;
      };
      replies = [{ name: 'commit_github_files', args: { repo: 'node', message: 'Add site', attachmentName: 'site.zip' } }];
      const planned = await api('/command', { message: 'Commit this zip to my node repository', attachmentBase64: zip.base64, attachmentMimeType: zip.mimeType, attachmentName: zip.name });
      assert.equal(planned.action.args.repo, 'sam/node');
      const execute = `/tasks/${planned.task.id}/actions/${planned.action.id}/execute`;
      await api(execute, { attachmentBase64: Buffer.from('other').toString('base64'), attachmentName: 'site.zip' }, 409);
      assert.equal('src/app.js' in hub.files('sam/node'), false);
      const result = await api(execute, { attachmentBase64: zip.base64, attachmentMimeType: zip.mimeType, attachmentName: zip.name });
      assert.equal(result.ok, true, result.message);
      assert('src/app.js' in hub.files('sam/node'));
    });

    await t.test('a disconnected or expired account says what to do', async () => {
      const other = s.config.otherUserId;
      assert.match((await agent.executeAction(other, 'list_github_repos', {})).message, /not connected/);
      const handle = hub.handle; hub.handle = async () => new Response('{"message":"Bad credentials"}', { status: 401 });
      assert.match((await run('list_github_repos', {})).message, /connect it again/);
      hub.handle = handle;
    });
  } finally { global.fetch = originalFetch; await s.close(); }
});
