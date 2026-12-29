/** An in-memory GitHub that keeps real blob, tree, commit and branch state. */
const crypto = require('node:crypto');
const sha = value => crypto.createHash('sha1').update(value).digest('hex');

function createGitHub({ login = 'sam' } = {}) {
  const repos = new Map();
  const calls = [];
  const hooks = {}; // beforeMove: runs once, just before a branch moves.
  const add = (name, { files, isPrivate = false, owner = login, push = true } = {}) => {
    const repo = { name, owner, private: isPrivate, description: '', default_branch: 'main', archived: false, push, refs: {}, commits: {}, trees: {}, blobs: {}, issues: [], pulls: [], reviews: [], comments: [], releases: [], runs: [], pages: null };
    repos.set(`${owner}/${name}`.toLowerCase(), repo);
    if (files) commit(repo, 'main', Object.fromEntries(Object.entries(files).map(([path, text]) => [path, { sha: blob(repo, Buffer.from(text)), mode: '100644' }])), 'Initial commit');
    return repo;
  };
  const blob = (repo, bytes) => { const id = sha(bytes); repo.blobs[id] = bytes; return id; };
  const tree = (repo, entries) => { const id = sha(JSON.stringify(Object.entries(entries).sort())); repo.trees[id] = entries; return id; };
  const commit = (repo, branch, entries, message) => {
    const id = sha(message + JSON.stringify(entries) + (repo.refs[branch] ?? ''));
    repo.commits[id] = { sha: id, message, tree: { sha: tree(repo, entries) }, parents: repo.refs[branch] ? [repo.refs[branch]] : [] };
    repo.refs[branch] = id;
    return id;
  };
  const view = repo => ({ full_name: `${repo.owner}/${repo.name}`, description: repo.description, private: repo.private, default_branch: repo.default_branch, archived: repo.archived, html_url: `https://github.com/${repo.owner}/${repo.name}`, permissions: { push: repo.push } });
  const files = (name, branch = 'main') => {
    const repo = repos.get(name.toLowerCase());
    return Object.fromEntries(Object.entries(repo.trees[repo.commits[repo.refs[branch]].tree.sha]).map(([path, entry]) => [path, repo.blobs[entry.sha]]));
  };

  async function handle(input, init = {}) {
    const url = new URL(String(input)), method = init.method ?? 'GET', path = decodeURIComponent(url.pathname);
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ method, path, body });
    const reply = (status, data) => new Response(status === 204 ? null : JSON.stringify(data), { status });
    const missing = () => reply(404, { message: 'Not Found' });
    if (path === '/user') return reply(200, { login });
    if (path === '/user/repos' && method === 'POST') {
      if (repos.has(`${login}/${body.name}`.toLowerCase())) return reply(422, { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] });
      const repo = add(body.name, { isPrivate: body.private, files: body.auto_init ? { 'README.md': `# ${body.name}` } : undefined });
      repo.description = body.description;
      return reply(201, view(repo));
    }
    if (path === '/user/repos') return reply(200, [...repos.values()].map(view));
    if (path.startsWith('/search/')) {
      const query = url.searchParams.get('q'), repo = repos.get(/repo:(\S+)/.exec(query)?.[1]?.toLowerCase());
      const items = query.includes('is:pr') ? repo.pulls : repo.issues;
      return reply(200, { items: items.filter(item => item.state === 'open') });
    }
    const [, owner, name, rest = ''] = /^\/repos\/([^/]+)\/([^/]+)\/?(.*)$/.exec(path) ?? [];
    const repo = repos.get(`${owner}/${name}`.toLowerCase());
    if (!repo) return missing();
    if (!rest) {
      if (method === 'DELETE') { repos.delete(`${owner}/${name}`.toLowerCase()); return reply(204); }
      if (method === 'PATCH') { Object.assign(repo, body); if (body.name) { repos.delete(`${owner}/${name}`.toLowerCase()); repos.set(`${owner}/${body.name}`.toLowerCase(), repo); } }
      return reply(200, view(repo));
    }
    const empty = !Object.keys(repo.refs).length;
    let match;
    if ((match = /^git\/refs?\/heads\/(.+)$/.exec(rest))) {
      const branch = match[1];
      if (empty) return reply(409, { message: 'Git Repository is empty.' });
      if (method === 'GET') return repo.refs[branch] ? reply(200, { object: { sha: repo.refs[branch] } }) : missing();
      if (method === 'DELETE') { delete repo.refs[branch]; return reply(204); }
      const hook = hooks.beforeMove; delete hooks.beforeMove; hook?.(repo);
      if (repo.protected === branch) return reply(422, { message: 'Protected branch rules not satisfied' });
      assert(body.force === false, 'a branch must never be force-pushed');
      if (repo.commits[body.sha].parents[0] !== repo.refs[branch]) return reply(422, { message: 'Update is not a fast forward' });
      repo.refs[branch] = body.sha;
      return reply(200, {});
    }
    if (rest === 'git/refs') { repo.refs[body.ref.replace('refs/heads/', '')] = body.sha; return reply(201, {}); }
    if (rest === 'git/blobs') { if (empty) return reply(409, { message: 'Git Repository is empty.' }); return reply(201, { sha: blob(repo, Buffer.from(body.content, 'base64')) }); }
    if ((match = /^git\/blobs\/(.+)$/.exec(rest))) return reply(200, { content: repo.blobs[match[1]].toString('base64') });
    if ((match = /^git\/commits\/(.+)$/.exec(rest))) return reply(200, repo.commits[match[1]]);
    if (rest === 'git/commits') { const id = sha(JSON.stringify(body)); repo.commits[id] = { sha: id, message: body.message, tree: { sha: body.tree }, parents: body.parents }; return reply(201, { sha: id }); }
    if (rest === 'git/trees') {
      const entries = { ...repo.trees[body.base_tree] };
      for (const entry of body.tree) {
        if (entry.sha === null) { assert(entry.path in entries, 'only existing files can be deleted'); delete entries[entry.path]; }
        else entries[entry.path] = { mode: entry.mode, sha: entry.sha ?? blob(repo, Buffer.from(entry.content, 'utf8')) };
      }
      return reply(201, { sha: tree(repo, entries) });
    }
    if ((match = /^git\/trees\/(.+)$/.exec(rest))) {
      if (empty) return reply(409, { message: 'Git Repository is empty.' });
      const entries = repo.trees[match[1]] ?? repo.trees[repo.commits[repo.refs[match[1]]]?.tree.sha];
      return entries ? reply(200, { truncated: false, tree: Object.entries(entries).map(([p, e]) => ({ path: p, type: 'blob', mode: e.mode, sha: e.sha, size: repo.blobs[e.sha].length })) }) : missing();
    }
    if ((match = /^contents\/(.+)$/.exec(rest))) {
      if (method === 'PUT') {
        const id = commit(repo, body.branch, { [match[1]]: { sha: blob(repo, Buffer.from(body.content, 'base64')), mode: '100644' } }, body.message);
        return reply(201, { commit: { sha: id, html_url: `https://github.com/${owner}/${name}/commit/${id}` } });
      }
      const entry = repo.trees[repo.commits[repo.refs[url.searchParams.get('ref')]]?.tree.sha]?.[match[1]];
      return entry ? reply(200, { sha: entry.sha, content: repo.blobs[entry.sha].toString('base64') }) : missing();
    }
    if (rest === 'pulls') { const pull = { number: repo.pulls.length + 1, ...body, state: 'open', html_url: `https://github.com/${owner}/${name}/pull/${repo.pulls.length + 1}`, head: { ref: body.head, sha: repo.refs[body.head] }, base: { ref: body.base } }; repo.pulls.push(pull); return reply(201, pull); }
    if ((match = /^pulls\/(\d+)(?:\/(\w+))?$/.exec(rest))) {
      const pull = repo.pulls[match[1] - 1];
      if (!pull) return missing();
      if (match[2] === 'files') return reply(200, [{ filename: 'index.html', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' }]);
      if (match[2] === 'reviews') { repo.reviews.push(body); return reply(200, { html_url: `${pull.html_url}#review` }); }
      if (match[2] === 'merge') { if (body.sha !== pull.head.sha) return reply(409, { message: 'Head branch was modified' }); pull.merged = true; pull.state = 'closed'; return reply(200, { merged: true }); }
      return reply(200, pull);
    }
    if (rest === 'issues') { const issue = { number: repo.issues.length + 1, state: 'open', ...body, html_url: `https://github.com/${owner}/${name}/issues/${repo.issues.length + 1}` }; repo.issues.push(issue); return reply(201, issue); }
    if ((match = /^issues\/(\d+)(\/comments)?$/.exec(rest))) {
      if (match[2]) { repo.comments.push(body.body); return reply(201, { html_url: 'https://github.com/comment' }); }
      Object.assign(repo.issues[match[1] - 1], body); return reply(200, {});
    }
    if (rest === 'forks') return reply(202, view(add(name, { files: { 'README.md': 'fork' }, owner: login })));
    if (rest === 'releases') { repo.releases.push(body); return reply(201, { html_url: `https://github.com/${owner}/${name}/releases/tag/${body.tag_name}` }); }
    if (rest === 'actions/workflows') return reply(200, { workflows: [{ id: 5, name: 'Build', path: '.github/workflows/build.yml', html_url: 'https://github.com/workflow' }] });
    if (rest === 'actions/workflows/5/dispatches') { repo.runs.push(body); return reply(204); }
    if (rest === 'pages') {
      if (method === 'POST') { if (repo.private) return reply(422, { message: 'Your current plan does not support GitHub Pages for this repository.' }); repo.pages = body.source; return reply(201, {}); }
      return repo.pages ? reply(200, { status: 'built', html_url: `https://${owner}.github.io/${name}/` }) : missing();
    }
    return missing();
  }
  return { add, handle, files, repos, calls, hooks, get: name => repos.get(name.toLowerCase()), writes: () => calls.filter(call => call.method !== 'GET') };
}
function assert(value, message) { if (!value) throw new Error(message); }
module.exports = { createGitHub };
