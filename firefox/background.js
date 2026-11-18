// Bookmark Git Sync — background script (Firefox).
// Watches bookmark events, debounces them, then commits a snapshot of the
// whole bookmark tree (bookmarks.json + bookmarks.md) to GitHub with a commit
// message describing exactly what changed. Can also roll the bookmarks back to
// any committed version.

const DEFAULTS = {
  token: '',
  owner: '',
  repo: '',
  branch: 'main',
  dir: '',            // optional sub-folder in the repo
  delayMinutes: 1,    // debounce window before committing
  enabled: true,
};
const ALARM = 'commit-bookmarks';
const RETRY_MINUTES = 5;
let importing = false;
let restoring = false;

// ---------- settings & status ----------

async function getSettings() {
  const stored = await browser.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...stored };
}

function isConfigured(s) {
  return !!(s.token && s.owner && s.repo);
}

function filePath(s, name) {
  const prefix = s.dir ? s.dir.replace(/^\/+|\/+$/g, '') + '/' : '';
  return prefix + name;
}

function targetKey(s) {
  return `${s.owner}/${s.repo}@${s.branch}:${s.dir}`;
}

async function setStatus(ok, message, url) {
  await browser.storage.local.set({ status: { ok, message, url: url || null, time: Date.now() } });
  await browser.action.setBadgeText({ text: ok ? '' : '!' });
  if (!ok) await browser.action.setBadgeBackgroundColor({ color: '#d93025' });
}

// ---------- scheduling ----------

async function schedule() {
  if (importing || restoring) return;
  const s = await getSettings();
  if (!s.enabled) return;
  const delay = Math.max(0.5, Number(s.delayMinutes) || 1);
  // Re-creating an alarm with the same name replaces it → natural debounce.
  await browser.alarms.create(ALARM, { delayInMinutes: delay });
}

// Firefox has no onChildrenReordered or import events; reorders arrive as onMoved.
for (const ev of ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered']) {
  browser.bookmarks[ev]?.addListener(() => { schedule(); });
}
browser.bookmarks.onImportBegan?.addListener(() => { importing = true; });
browser.bookmarks.onImportEnded?.addListener(() => { importing = false; schedule(); });

browser.runtime.onInstalled.addListener(() => schedule());
browser.runtime.onStartup.addListener(() => schedule());
browser.action.onClicked.addListener(() => browser.runtime.openOptionsPage());

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) enqueue(() => doCommit(false));
});

// Messages from the options page. Every reply is {ok, data} or {ok:false, message}.
const HANDLERS = {
  commitNow: () => enqueue(() => doCommit(true)),
  test: () => testConnection(),
  history: (msg) => history(msg.page || 1),
  preview: (msg) => previewRestore(msg.sha),
  restore: (msg) => enqueue(() => restore(msg.sha, msg.label)),
};
browser.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = HANDLERS[msg?.type];
  if (!handler) return;
  Promise.resolve()
    .then(() => handler(msg))
    .then((data) => sendResponse({ ok: true, data }), (e) => sendResponse({ ok: false, message: e.message }));
  return true;
});

// Serialize commits and restores so they never interleave.
let running = Promise.resolve();
function enqueue(fn) {
  const p = running.then(fn);
  running = p.catch(() => {});
  return p;
}

// ---------- snapshot helpers ----------

// Firefox's built-in folders have fixed ids. Map them to Chrome's folderType
// names so snapshots line up between the two versions of the extension.
const ROOT_TYPES = {
  'toolbar_____': 'bookmarks-bar',
  'unfiled_____': 'other',
  'mobile______': 'mobile',
  'menu________': 'menu',
};
function rootType(node) {
  return node.folderType || ROOT_TYPES[node.id];
}

function isSeparator(node) {
  return node.type === 'separator';
}

function normalize(node, depth = 0) {
  // Drop volatile fields (dateGroupModified, ids) so the snapshot only
  // changes when the bookmarks themselves change.
  const o = { title: node.title };
  if (isSeparator(node)) o.type = 'separator';
  if (node.url) o.url = node.url;
  if (node.dateAdded) o.dateAdded = new Date(node.dateAdded).toISOString();
  if (depth === 1) {
    // Top-level folders: remember which built-in folder this is, for restores.
    const type = rootType(node);
    if (type) o.folderType = type;
  }
  if (node.children) o.children = node.children.map((c) => normalize(c, depth + 1));
  return o;
}

function flatten(root) {
  const out = {};
  (function walk(n, path) {
    const isRoot = !n.parentId;
    if (!isRoot) {
      out[n.id] = { t: n.title, u: n.url || null, s: isSeparator(n), p: n.parentId, i: n.index, path: path.join(' / ') };
    }
    const childPath = isRoot ? [] : [...path, n.title];
    for (const c of n.children || []) walk(c, childPath);
  })(root, []);
  return out;
}

function label(item) {
  if (item.s) return 'separator';
  return item.u ? `"${item.t}" <${item.u}>` : `folder "${item.t}"`;
}
function where(item) {
  return item.path || '(root)';
}

function describe(prev, cur) {
  const curItems = Object.values(cur);
  if (!prev) {
    const bm = curItems.filter((x) => x.u).length;
    return { subject: `Initial bookmark snapshot (${bm} bookmarks, ${curItems.length - bm} folders)`, lines: [] };
  }
  const added = [], removed = [], changed = [];
  for (const [id, c] of Object.entries(cur)) {
    const p = prev[id];
    if (!p) {
      if (!(cur[c.p] && !prev[c.p])) added.push(`Added ${label(c)} in ${where(c)}`); // skip children of new folders
      continue;
    }
    if (p.t !== c.t && !c.s) changed.push(`Renamed ${p.u ? '' : 'folder '}"${p.t}" → "${c.t}" in ${where(c)}`);
    if (p.u !== c.u && c.u) changed.push(`Changed URL of "${c.t}": ${p.u} → ${c.u}`);
    if (p.p !== c.p) changed.push(`Moved ${label(c)} from ${where(p)} to ${where(c)}`);
  }
  for (const [id, p] of Object.entries(prev)) {
    if (!cur[id] && !(prev[p.p] && !cur[p.p])) removed.push(`Removed ${label(p)} from ${where(p)}`);
  }
  const lines = [...added, ...removed, ...changed];
  let subject;
  if (lines.length === 0) subject = 'Reorder bookmarks';
  else if (lines.length === 1) subject = lines[0];
  else {
    const parts = [];
    if (added.length) parts.push(`${added.length} added`);
    if (removed.length) parts.push(`${removed.length} removed`);
    if (changed.length) parts.push(`${changed.length} changed`);
    subject = `Update bookmarks: ${parts.join(', ')}`;
  }
  return { subject, lines };
}

function buildMessage(subject, lines, alwaysBody = false) {
  if (subject.length > 120) subject = subject.slice(0, 117) + '...';
  if (lines.length < 2 && !alwaysBody) return `${subject}\n`;
  const MAX = 200;
  const body = lines.slice(0, MAX).map((l) => `- ${l}`);
  if (lines.length > MAX) body.push(`- ...and ${lines.length - MAX} more`);
  return body.length ? `${subject}\n\n${body.join('\n')}\n` : `${subject}\n`;
}

function toMarkdown(root) {
  const esc = (s) => (s || '(untitled)').replace(/([\[\]])/g, '\\$1');
  const out = ['# Bookmarks', ''];
  function list(nodes, depth) {
    for (const n of nodes) {
      const pad = '  '.repeat(depth);
      if (isSeparator(n)) out.push(`${pad}- ———`);
      else if (n.url) out.push(`${pad}- [${esc(n.title)}](${n.url.replace(/\)/g, '%29').replace(/ /g, '%20')})`);
      else {
        out.push(`${pad}- **${esc(n.title)}**`);
        list(n.children || [], depth + 1);
      }
    }
  }
  for (const top of root.children || []) {
    out.push(`## ${top.title}`, '');
    list(top.children || [], 0);
    out.push('');
  }
  return out.join('\n');
}

// ---------- GitHub API ----------

async function gh(s, path, opts = {}) {
  const { headers, ...rest } = opts;
  const res = await fetch(`https://api.github.com/repos/${s.owner}/${s.repo}${path}`, {
    ...rest,
    headers: {
      Authorization: `Bearer ${s.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
      ...(headers || {}),
    },
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* ignore */ }
    const err = new Error(`GitHub ${res.status}${detail ? ': ' + detail : ''}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Commit all files in a single commit using the Git Data API.
async function commitFiles(s, files, message) {
  let headSha = null;
  try {
    headSha = (await gh(s, `/git/ref/heads/${s.branch}`)).object.sha;
  } catch (e) {
    if (e.status === 409) {
      // Empty repository: the Git Data API won't work until a first commit exists.
      await gh(s, '/contents/README.md', {
        method: 'PUT',
        body: JSON.stringify({
          message: 'Initialize bookmark repository',
          content: b64('# Bookmarks\n\nBookmark history recorded by Bookmark Git Sync.\n'),
          branch: s.branch,
        }),
      });
      return commitFiles(s, files, message);
    }
    if (e.status !== 404) throw e;
    // 404 → branch doesn't exist yet; we'll create it as a new root commit.
  }

  const entries = Object.entries(files).map(([path, content]) => ({ path, mode: '100644', type: 'blob', content }));
  let baseTree;
  if (headSha) baseTree = (await gh(s, `/git/commits/${headSha}`)).tree.sha;

  const tree = await gh(s, '/git/trees', {
    method: 'POST',
    body: JSON.stringify(baseTree ? { base_tree: baseTree, tree: entries } : { tree: entries }),
  });
  if (tree.sha === baseTree) return { sha: headSha, unchanged: true }; // repo already matches

  const commit = await gh(s, '/git/commits', {
    method: 'POST',
    body: JSON.stringify({ message, tree: tree.sha, parents: headSha ? [headSha] : [] }),
  });

  if (headSha) {
    await gh(s, `/git/refs/heads/${s.branch}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) });
  } else {
    await gh(s, '/git/refs', { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${s.branch}`, sha: commit.sha }) });
  }
  return { sha: commit.sha, url: commit.html_url };
}

async function testConnection() {
  const s = await getSettings();
  if (!isConfigured(s)) throw new Error('Fill in token, owner and repository first.');
  const repo = await gh(s, '');
  if (repo.permissions && !repo.permissions.push) {
    throw new Error(`Connected to ${repo.full_name}, but the token has no write access.`);
  }
  return `Connected to ${repo.full_name} (${repo.private ? 'private' : 'public'}). Write access OK.`;
}

// ---------- committing ----------

// Returns true if the repository now holds the current bookmarks.
async function doCommit(manual, subjectOverride) {
  const s = await getSettings();
  if (!s.enabled && !manual) return false;
  if (!isConfigured(s)) {
    await setStatus(false, 'Not configured — open the extension options.');
    return false;
  }
  try {
    const [root] = await browser.bookmarks.getTree();
    const json = JSON.stringify(normalize(root), null, 2) + '\n';
    const key = targetKey(s);
    const state = await browser.storage.local.get(['lastJson', 'lastFlat', 'lastTarget']);
    const sameTarget = state.lastTarget === key;

    if (sameTarget && json === state.lastJson) {
      await setStatus(true, 'No changes since last commit.');
      return true;
    }

    const flat = flatten(root);
    const d = describe(sameTarget ? state.lastFlat : null, flat);
    const message = subjectOverride
      ? buildMessage(subjectOverride, d.lines, true)
      : buildMessage(d.subject, d.lines);
    const files = {
      [filePath(s, 'bookmarks.json')]: json,
      [filePath(s, 'bookmarks.md')]: toMarkdown(root),
    };

    let result;
    try {
      result = await commitFiles(s, files, message);
    } catch (e) {
      if (e.status === 422) result = await commitFiles(s, files, message); // branch moved underneath us; retry once
      else throw e;
    }

    await browser.storage.local.set({ lastJson: json, lastFlat: flat, lastTarget: key });
    const subject = message.split('\n')[0];
    await setStatus(true, result.unchanged ? 'Repository already up to date.' : `Committed: ${subject}`, result.url);
    return true;
  } catch (e) {
    await setStatus(false, `Commit failed: ${e.message}. Retrying in ${RETRY_MINUTES} min.`);
    await browser.alarms.create(ALARM, { delayInMinutes: RETRY_MINUTES });
    return false;
  }
}

// ---------- history & rollback ----------

async function history(page) {
  const s = await getSettings();
  if (!isConfigured(s)) throw new Error('Not configured — fill in the settings above first.');
  const path = filePath(s, 'bookmarks.json');
  let list;
  try {
    list = await gh(s, `/commits?sha=${encodeURIComponent(s.branch)}&path=${encodeURIComponent(path)}&per_page=20&page=${page}`);
  } catch (e) {
    if (e.status === 409 || e.status === 404) return []; // empty repo or missing branch
    throw e;
  }
  return list.map((c) => ({
    sha: c.sha,
    subject: c.commit.message.split('\n')[0],
    date: c.commit.committer?.date || c.commit.author?.date,
    url: c.html_url,
    parent: c.parents[0]?.sha || null,
  }));
}

async function fetchSnapshot(s, sha) {
  const path = filePath(s, 'bookmarks.json');
  let snap;
  try {
    snap = await gh(s, `/contents/${encodeURI(path)}?ref=${sha}`, {
      headers: { Accept: 'application/vnd.github.raw+json' },
    });
  } catch (e) {
    if (e.status === 404) throw new Error('That version has no bookmarks file (it is from before the first snapshot).');
    throw e;
  }
  if (!snap || !Array.isArray(snap.children) || snap.children.length === 0) {
    throw new Error('That version contains no bookmarks, so it cannot be restored.');
  }
  return snap;
}

// Work out how to turn the current bookmarks into `snapshot` while keeping
// existing bookmarks wherever possible (matched by URL, folders by name), so
// only the real differences are touched.
async function planRestore(snapshot) {
  const [root] = await browser.bookmarks.getTree();
  const roots = root.children.filter((r) => !r.unmodifiable); // skip managed/policy folders

  // Pair each top-level folder in the snapshot with a current one.
  const usedRoots = new Set();
  const pairs = [];
  snapshot.children.forEach((t, i) => {
    const free = (r) => r && !usedRoots.has(r.id);
    const pick =
      roots.find((r) => free(r) && t.folderType && rootType(r) === t.folderType) ||
      roots.find((r) => free(r) && r.title === t.title) ||
      (free(roots[i]) ? roots[i] : null);
    if (pick) { usedRoots.add(pick.id); pairs.push([t, pick.id]); }
  });

  // Index every existing bookmark/folder under the paired top-level folders.
  const key = (n) => (isSeparator(n) ? 's:' : n.url ? 'u:' + n.url : 'f:' + n.title);
  const existing = [];
  const buckets = new Map();
  (function walk(nodes) {
    for (const n of nodes) {
      existing.push(n);
      const k = key(n);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(n);
      if (n.children) walk(n.children);
    }
  })(roots.filter((r) => usedRoots.has(r.id)).flatMap((r) => r.children || []));

  const used = new Set();
  const stats = { add: 0, remove: 0, move: 0, rename: 0 };
  function match(targets, parentId) {
    for (const t of targets) {
      const cands = (buckets.get(key(t)) || []).filter((n) => !used.has(n.id));
      const pick =
        cands.find((n) => n.parentId === parentId && n.title === t.title) ||
        cands.find((n) => n.parentId === parentId) ||
        cands.find((n) => n.title === t.title) ||
        cands[0];
      if (pick) {
        used.add(pick.id);
        t._id = pick.id;
        if (pick.parentId !== parentId) stats.move++;
        if (pick.title !== t.title) stats.rename++;
      } else {
        t._id = null;
        stats.add++;
      }
      if (t.children) match(t.children, t._id);
    }
  }
  for (const [t, rootId] of pairs) match(t.children || [], rootId);

  const toRemove = existing.filter((n) => !used.has(n.id));
  stats.remove = toRemove.length;
  return { pairs, toRemove, stats };
}

async function applyRestore(plan) {
  // Walk top-down, putting each item at its exact position. Parents are always
  // placed before their children, so a folder is never moved into itself.
  async function apply(targets, parentId) {
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      let id = t._id;
      if (id) {
        const [n] = await browser.bookmarks.get(id);
        if (n.parentId !== parentId || n.index !== i) await browser.bookmarks.move(id, { parentId, index: i });
        if (n.title !== t.title && !isSeparator(t)) await browser.bookmarks.update(id, { title: t.title });
      } else {
        const created = isSeparator(t)
          ? await browser.bookmarks.create({ parentId, index: i, type: 'separator' })
          : await browser.bookmarks.create({ parentId, index: i, title: t.title, ...(t.url ? { url: t.url } : {}) });
        id = created.id;
      }
      if (t.children) await apply(t.children, id);
    }
  }
  for (const [t, rootId] of plan.pairs) await apply(t.children || [], rootId);
  // Anything left over wasn't in the snapshot. Kept items were moved out first.
  for (const n of plan.toRemove) {
    try {
      if (n.url) await browser.bookmarks.remove(n.id);
      else await browser.bookmarks.removeTree(n.id);
    } catch { /* already removed along with its parent folder */ }
  }
}

async function previewRestore(sha) {
  const s = await getSettings();
  const plan = await planRestore(await fetchSnapshot(s, sha));
  return plan.stats;
}

async function restore(sha, versionLabel) {
  const s = await getSettings();
  if (!isConfigured(s)) throw new Error('Not configured.');

  // 1. Save the current state first, so the rollback itself can be undone.
  if (!(await doCommit(true))) {
    throw new Error('Could not commit your current bookmarks first, so the rollback was cancelled. Check the status above.');
  }

  // 2. Fetch the old version and apply it.
  const snapshot = await fetchSnapshot(s, sha);
  const plan = await planRestore(snapshot);
  restoring = true;
  try {
    await applyRestore(plan);
  } finally {
    restoring = false;
  }

  // 3. Record the rollback as its own commit.
  await browser.alarms.clear(ALARM);
  const subject = `Roll back bookmarks to ${sha.slice(0, 7)}${versionLabel ? ` (${versionLabel})` : ''}`;
  await doCommit(true, subject);
  return plan.stats;
}
