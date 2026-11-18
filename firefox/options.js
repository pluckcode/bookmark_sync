const FIELDS = { token: '', owner: '', repo: '', branch: 'main', dir: '', delayMinutes: 1, enabled: true };
const $ = (id) => document.getElementById(id);
let busy = false;
let page = 1;

function showStatus(st) {
  const el = $('status');
  if (!st) return;
  el.className = st.ok ? 'ok' : 'err';
  el.textContent = `${st.message}${st.time ? `\n${new Date(st.time).toLocaleString()}` : ''}`;
  if (st.url) {
    const a = document.createElement('a');
    a.href = st.url; a.target = '_blank'; a.textContent = ' View commit';
    el.append(a);
  }
}

// Sends a message to the background worker; throws on {ok:false}.
async function call(type, extra = {}) {
  const res = await browser.runtime.sendMessage({ type, ...extra });
  if (!res?.ok) throw new Error(res?.message || 'No response from the extension.');
  return res.data;
}

async function load() {
  const s = { ...FIELDS, ...(await browser.storage.local.get([...Object.keys(FIELDS), 'status'])) };
  for (const k of Object.keys(FIELDS)) {
    if (k === 'enabled') $(k).checked = s[k];
    else $(k).value = s[k];
  }
  showStatus(s.status);
  if (s.token && s.owner && s.repo) loadHistory(true);
  else $('history').innerHTML = '<li class="empty">Fill in the settings above to see your history.</li>';
}

async function save() {
  const data = {};
  for (const k of Object.keys(FIELDS)) {
    if (k === 'enabled') data[k] = $(k).checked;
    else if (k === 'delayMinutes') data[k] = Math.max(0.5, parseFloat($(k).value) || 1);
    else data[k] = $(k).value.trim();
  }
  if (!data.branch) data.branch = 'main';
  await browser.storage.local.set(data);
}

// ---------- history ----------

function describeStats(st) {
  const parts = [];
  if (st.add) parts.push(`add ${st.add}`);
  if (st.remove) parts.push(`remove ${st.remove}`);
  if (st.move) parts.push(`move ${st.move}`);
  if (st.rename) parts.push(`rename ${st.rename}`);
  return parts.length ? parts.join(', ') + ' item(s)' : 'only reorder items (no additions or removals)';
}

function row(c, isLatest) {
  const li = document.createElement('li');
  const info = document.createElement('div');
  info.className = 'info';
  const subj = document.createElement('div');
  subj.className = 'subject';
  subj.textContent = c.subject;
  subj.title = c.subject;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${new Date(c.date).toLocaleString()} · `;
  const link = document.createElement('a');
  link.href = c.url; link.target = '_blank'; link.textContent = c.sha.slice(0, 7);
  meta.append(link);
  info.append(subj, meta);
  li.append(info);

  if (isLatest) {
    meta.append(' · current');
    if (c.parent) {
      const undo = document.createElement('button');
      undo.textContent = 'Undo this change';
      undo.title = 'Restore the bookmarks as they were just before this change';
      undo.onclick = () => rollback(c.parent, `undo "${c.subject}"`, 'the version just before this change');
      li.append(undo);
    }
  } else {
    const btn = document.createElement('button');
    btn.textContent = 'Restore this version';
    btn.onclick = () => rollback(c.sha, new Date(c.date).toLocaleString(), `the version from ${new Date(c.date).toLocaleString()}`);
    li.append(btn);
  }
  return li;
}

async function loadHistory(reset) {
  const list = $('history');
  if (reset) { page = 1; list.innerHTML = '<li class="empty">Loading…</li>'; }
  try {
    const commits = await call('history', { page });
    if (reset) list.innerHTML = '';
    if (reset && commits.length === 0) list.innerHTML = '<li class="empty">No versions committed yet.</li>';
    commits.forEach((c, i) => list.append(row(c, reset && i === 0)));
    $('more').hidden = commits.length < 20;
  } catch (e) {
    list.innerHTML = '';
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = `Couldn't load history: ${e.message}`;
    list.append(li);
  }
}

async function rollback(sha, versionLabel, description) {
  if (busy) return;
  busy = true;
  document.querySelectorAll('#history button').forEach((b) => (b.disabled = true));
  try {
    showStatus({ ok: true, message: 'Checking what would change…' });
    const stats = await call('preview', { sha });
    const ok = confirm(
      `Restore your bookmarks to ${description}?\n\n` +
      `This will ${describeStats(stats)}.\n\n` +
      'Your current bookmarks are committed first, so you can undo this rollback afterwards.'
    );
    if (!ok) { showStatus({ ok: true, message: 'Rollback cancelled.' }); return; }
    showStatus({ ok: true, message: 'Rolling back…' });
    await call('restore', { sha, label: versionLabel });
    // The background worker sets the final status (with a link to the commit).
  } catch (e) {
    showStatus({ ok: false, message: `Rollback failed: ${e.message}` });
  } finally {
    busy = false;
    loadHistory(true);
  }
}

// ---------- buttons ----------

// Firefox may not grant host permissions at install time. permissions.request()
// must run directly inside the click handler, before any await.
const GITHUB = { origins: ['https://api.github.com/*'] };
function requestGitHubAccess() {
  return browser.permissions.request(GITHUB).catch(() => false);
}

$('save').addEventListener('click', async () => {
  const granted = requestGitHubAccess();
  await save();
  if (!(await granted)) { showStatus({ ok: false, message: 'Permission to access api.github.com was denied.' }); return; }
  showStatus({ ok: true, message: 'Settings saved.' });
  loadHistory(true);
});
$('test').addEventListener('click', async () => {
  const granted = requestGitHubAccess();
  await save();
  if (!(await granted)) { showStatus({ ok: false, message: 'Permission to access api.github.com was denied.' }); return; }
  showStatus({ ok: true, message: 'Testing…' });
  try { showStatus({ ok: true, message: await call('test') }); }
  catch (e) { showStatus({ ok: false, message: e.message }); }
});
$('commit').addEventListener('click', async () => {
  const granted = requestGitHubAccess();
  await save();
  if (!(await granted)) { showStatus({ ok: false, message: 'Permission to access api.github.com was denied.' }); return; }
  showStatus({ ok: true, message: 'Committing…' });
  try { await call('commitNow'); } catch (e) { showStatus({ ok: false, message: e.message }); }
  loadHistory(true);
});
$('refresh').addEventListener('click', () => loadHistory(true));
$('more').addEventListener('click', () => { page++; loadHistory(false); });

browser.storage.onChanged.addListener((changes) => {
  if (changes.status) showStatus(changes.status.newValue);
});

load();
