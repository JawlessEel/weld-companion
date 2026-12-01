// Repo store: three-way merge rules and sha-checked writes against a fake GitHub Contents API.
const assert = require('node:assert/strict');
const R = require('../src/repo-store.js');

// ---- merge: deletions and edits from both computers survive
{
  const m = (b, a, t) => R.merge('k', b, a, t);
  const base = [{ id: 1, t: 1 }, { id: 2, t: 2 }, { id: 3, t: 3 }];
  // this computer deleted 2; the other added 4: 2 stays gone, 4 arrives
  assert.deepEqual(m(base, [base[0], base[2]], base.concat([{ id: 4, t: 4 }])).value.map(x => x.id).sort(), [1, 3, 4]);
  // the other computer deleted 3; this one added 5: 3 stays gone
  assert.deepEqual(m(base, base.concat([{ id: 5, t: 5 }]), [base[0], base[1]]).value.map(x => x.id).sort(), [1, 2, 5]);
  // this computer deleted 2 but the other edited it: the edit wins over the delete
  assert.ok(m(base, [base[0], base[2]], [base[0], { id: 2, t: 2, text: 'edited' }, base[2]]).value.some(x => x.id === 2 && x.text === 'edited'));
  // same entry edited on both: the newer stamp wins and the loser is reported
  const both = m(base, [{ id: 1, t: 10, text: 'mine' }, base[1], base[2]], [{ id: 1, t: 20, text: 'theirs' }, base[1], base[2]]);
  assert.equal(both.value.find(x => x.id === 1).text, 'theirs'); assert.equal(both.losers.length, 1);
  // an old local copy with no base never deletes anything of the repo's
  assert.deepEqual(m(undefined, [{ id: 9, t: 9 }], base).value.map(x => x.id).sort(), [1, 2, 3, 9]);
}
{
  // objects: per-field three-way; a key removed here stays removed
  const out = R.merge('k', { a: 1, b: 2, c: 3 }, { a: 1, b: 20 }, { a: 10, b: 2, c: 3, d: 4 }).value;
  assert.deepEqual(out, { a: 10, b: 20, d: 4 });
  // projects with a revision: the higher one wins whole and the other is kept as a conflict
  const p = R.merge('studio:project:v1:p', { revision: 1 }, { revision: 2, name: 'mine' }, { revision: 3, name: 'theirs' });
  assert.equal(p.value.name, 'theirs'); assert.deepEqual(p.losers.map(x => x.name), ['mine']);
}

// ---- store against a fake API
function fakeGitHub() {
  const files = new Map(); let n = 0, puts = 0;
  const api = async (method, path, body) => {
    const mt = path.match(/\/contents\/([^?]+)/); if (!mt) return { status: 200, json: { private: path.indexOf('/pub') < 0 } };
    const p = decodeURIComponent(mt[1]);
    if (method === 'GET') {
      if (files.has(p)) return { status: 200, json: { sha: files.get(p).sha, content: Buffer.from(files.get(p).text).toString('base64') } };
      const list = [...files].filter(([f]) => f.startsWith(p + '/') && !f.slice(p.length + 1).includes('/')).map(([f, v]) => ({ type: 'file', name: f.slice(p.length + 1), sha: v.sha }));
      return list.length ? { status: 200, json: list } : { status: 404, json: null };
    }
    const cur = files.get(p);
    if (method === 'PUT') {
      puts++;
      if (cur && !body.sha) return { status: 422, json: { message: 'sha' } };
      if (cur && body.sha !== cur.sha) return { status: 409, json: { message: 'conflict' } };
      files.set(p, { text: Buffer.from(body.content, 'base64').toString('utf8'), sha: 's' + (++n) });
      return { status: cur ? 200 : 201, json: { content: { sha: files.get(p).sha } } };
    }
    if (!cur) return { status: 404, json: null };
    if (body.sha !== cur.sha) return { status: 409, json: {} };
    files.delete(p); return { status: 200, json: {} };
  };
  return { files, api, puts: () => puts };
}
const mk = (gh, name) => R.create({ api: gh.api, config: () => ({ owner: 'o', repo: 'r', branch: 'main', token: 't' }), toast: m => { mk.toasts.push(name + ': ' + m); }, delay: 0 });
mk.toasts = [];

(async () => {
  const gh = fakeGitHub();
  const A = mk(gh, 'A'), B = mk(gh, 'B');
  await A.load(); await B.load();
  assert.equal(A.set('scrapbook', [{ id: 'a', t: 1 }, { id: 'b', t: 2 }]), true); await A.flush();
  await B.load(); assert.deepEqual(B.get('scrapbook', []).map(x => x.id), ['a', 'b']);
  // B deletes 'a' and saves; A (stale) adds 'c' and saves: the delete survives, c arrives, nothing is lost
  B.set('scrapbook', [{ id: 'b', t: 2 }]); await B.flush();
  A.set('scrapbook', [{ id: 'a', t: 1 }, { id: 'b', t: 2 }, { id: 'c', t: 3 }]); await A.flush();
  const stored = JSON.parse(gh.files.get('_weld-data/' + R.fileName('scrapbook')).text).value;
  assert.deepEqual(stored.map(x => x.id), ['c', 'b'], 'the deleted entry did not come back');
  assert.deepEqual(A.get('scrapbook', []).map(x => x.id), ['c', 'b']);
  assert.ok(mk.toasts.some(t => /^A: .*changed on another computer/.test(t)));
  // a write with the wrong sha never overwrites: the data of the other computer is in the merge, not replaced
  // nothing is written before the first load, or without a token
  const C0 = R.create({ api: gh.api, config: () => ({ owner: 'o', repo: 'r', branch: 'main', token: '' }) });
  assert.equal(C0.set('x', 1), false); assert.equal(C0.ready(), false);
  const C1 = mk(gh, 'C'); assert.equal(C1.set('x', 1), false, 'not loaded yet');
  // large/odd keys map to safe names
  assert.match(R.fileName('studio:project:v1:p1'), /^studio-project-v1-p1-[0-9a-f]{8}\.json$/);
  // delete removes the file; the other computer sees it go
  await B.load(); B.set('scrapbook', null); await B.flush();
  assert.equal(gh.files.has('_weld-data/' + R.fileName('scrapbook')), false);
  await A.load(); assert.equal(A.get('scrapbook', 'gone'), 'gone');
  // legacy import: a key the repo lacks is imported; one it has is filed, never merged
  assert.equal(await A.importLegacy('notes', [{ id: 1 }], 'browser'), 'moved');
  assert.equal(await A.importLegacy('notes', [{ id: 1 }, { id: 'resurrected' }], 'browser'), 'filed');
  assert.deepEqual(A.get('notes', []), [{ id: 1 }]);
  assert.ok([...gh.files.keys()].some(f => /_weld-data\/legacy\/notes-.*-browser-/.test(f)));
  // a failing write keeps the edit pending and reports it
  const bad = R.create({ api: async (m, p, b) => (m === 'PUT' ? { status: 500, json: { message: 'boom' } } : gh.api(m, p, b)), config: () => ({ owner: 'o', repo: 'r', branch: 'main', token: 't' }), toast: () => { }, delay: 0 });
  await bad.load(); bad.set('z', 1); await bad.flush();
  assert.equal(bad.pending(), 1); assert.match(bad.status(), /boom/);
  // a public repo is refused outright
  const pub = R.create({ api: gh.api, config: () => ({ owner: 'o', repo: 'pub', branch: 'main', token: 't' }), toast: () => { }, delay: 0 });
  await pub.load(); assert.equal(pub.ready(), false); assert.match(pub.status(), /public repo/); assert.equal(pub.set('x', 1), false);
  // switching repo drops everything read from the old one, including queued edits
  let cur = { owner: 'o', repo: 'r', branch: 'main', token: 't' };
  const sw = R.create({ api: gh.api, config: () => cur, toast: () => { }, delay: 100000 });
  await sw.load(); sw.set('pending-key', 1); assert.equal(sw.pending(), 1);
  cur = { owner: 'o', repo: 'other', branch: 'main', token: 't' };
  assert.equal(sw.set('x', 1), false, 'not loaded for the new repo'); assert.equal(sw.pending(), 0); assert.equal(sw.get('pending-key', 'none'), 'none');
  {
    let repo = 'first', release, started;
    const reading = new Promise(r => { started = r; });
    const A = R.create({ config: () => ({ owner: 'o', repo, token: 'fixture' }), api: async (method, path) => {
      if (/\/first$/.test(path)) { started(); await new Promise(r => { release = r; }); }
      return path.includes('/contents/') ? { status: 404 } : { status: 200, json: { private: true } };
    } });
    const first = A.load(); await reading;
    repo = 'second'; const second = A.load(); release();
    assert.equal(await first, false); assert.equal(await second, true);
    assert.match(A.status(), /o\/second/);
  }
  {
    const saved = fakeGitHub(); let credential = 'previous', expired = false, release, started;
    const writing = new Promise(r => { started = r; });
    const A = R.create({ config: () => ({ owner: 'o', repo: 'r', token: credential }), delay: 0, api: async (method, path, body) => {
      if (expired && method === 'PUT') { started(); await new Promise(r => { release = r; }); return { status: 401 }; }
      return saved.api(method, path, body);
    } });
    await A.load(); expired = true; A.set('unsaved', { local: true }); const flushing = A.flush(); await writing;
    credential = ''; assert.equal(A.ready(), false, 'clearing credentials pauses saves');
    credential = 'replacement'; expired = false;
    assert.equal(A.ready(), false, 'new credentials must recheck repository visibility');
    const reloaded = A.load(); release(); await flushing; assert.equal(await reloaded, true);
    assert.deepEqual(A.get('unsaved'), { local: true }, 'credential replacement preserves the interrupted save');
    await A.flush();
    assert.equal(JSON.parse(saved.files.get('_weld-data/' + R.fileName('unsaved')).text).value.local, true);
  }
  for (const [otherEdit, malformedReply] of [[null, false], [{ remote: true }, false], [{ local: true }, false], [null, true]]) {
    const saved = fakeGitHub(); let credential = 'previous', release, started;
    const writing = new Promise(r => { started = r; });
    const key = 'created-then-deleted', file = '_weld-data/' + R.fileName(key);
    const A = R.create({ config: () => ({ owner: 'o', repo: 'r', token: credential }), delay: 0, api: async (method, path, body) => {
      const response = await saved.api(method, path, body);
      if (method === 'PUT' && path.endsWith(R.fileName(key))) {
        started(); await new Promise(r => { release = r; });
        if (malformedReply) return { status: 201, json: null };
      }
      return response;
    } });
    await A.load(); A.set(key, { local: true }); const flushing = A.flush(); await writing;
    A.set(key, null);
    if (!malformedReply) credential = 'replacement';
    const reloaded = A.load();
    if (otherEdit) {
      const remote = saved.files.get(file);
      const doc = JSON.parse(remote.text);
      remote.text = JSON.stringify({ ...doc, savedAt: doc.savedAt + 1, value: otherEdit }); remote.sha += '-remote';
    }
    release(); await flushing; await reloaded; await A.flush();
    assert.equal(saved.files.has(file), !!otherEdit, 'a queued delete removes the exact unconfirmed create but preserves an independent remote write');
  }
  {
    const saved = fakeGitHub(), A = mk(saved, 'queued'), B = mk(saved, 'remote');
    await A.load(); A.set('note', { original: true }); await A.flush(); await B.load();
    B.set('note', { original: true, remote: true }); await B.flush();
    A.set('note', { original: true, local: true }); await A.load(); await A.flush();
    assert.deepEqual(A.get('note'), { original: true, remote: true, local: true }, 'REST refresh retains the queued edit’s merge base');
  }
  {
    const saved = fakeGitHub(); let failArchive = true;
    const A = mk({ api: (method, path, body) => method === 'PUT' && path.includes('/conflicts/') && failArchive ? { status: 503 } : saved.api(method, path, body) }, 'local');
    const B = mk(saved, 'remote'), path = '_weld-data/' + R.fileName('draft');
    await A.load(); A.set('draft', { revision: 1 }); await A.flush(); await B.load();
    B.set('draft', { revision: 2 }); await B.flush();
    A.set('draft', { revision: 3 }); await A.load(); await A.flush();
    assert.equal(JSON.parse(saved.files.get(path).text).value.revision, 2, 'a failed conflict archive leaves the remote copy intact');
    assert.equal(A.pending(), 1);
    failArchive = false; await A.flush();
    assert.equal(JSON.parse(saved.files.get(path).text).value.revision, 3);
    assert.ok([...saved.files].some(([name, record]) => name.includes('/conflicts/') && JSON.parse(record.text).value.revision === 2));
  }
  {
    const saved = fakeGitHub(); let fail = false, release, started;
    const writing = new Promise(r => { started = r; });
    const A = mk({ api: async (method, path, body) => {
      if (fail && method === 'PUT' && path.includes('/legacy/')) {
        await saved.api(method, path, body);
        return { status: 504 }; // the first archive lands but its response is lost
      }
      if (method === 'PUT' && path.includes(R.fileName('in-flight'))) { started(); await new Promise(r => { release = r; }); }
      return saved.api(method, path, body);
    } }, 'migration');
    await A.load(); A.set('one', 'new'); A.set('two', 'new'); await A.flush();
    fail = true;
    const results = await A.importLegacyMany([['one', 'old'], ['two', 'old']], 'browser');
    assert.deepEqual([...results.values()], [null, null], 'failed and unattempted archives both retain their originals');
    fail = false; await A.flush();
    assert.equal([...saved.files.keys()].filter(p => p.includes('/legacy/')).length, 2);
    A.set('in-flight', true); const flushing = A.flush(); await writing;
    assert.equal(A.pending(), 1, 'closing the tab while a write is in flight still warns');
    release(); await flushing; assert.equal(A.pending(), 0);
  }
  {
    const saved = fakeGitHub(); let pause = false, release, started;
    const writing = new Promise(r => { started = r; });
    const A = mk({ api: async (method, path, body) => {
      if (pause && method === 'PUT' && path.includes(R.fileName('note'))) {
        pause = false; started(); await new Promise(r => { release = r; });
      }
      return saved.api(method, path, body);
    } }, 'local');
    const B = mk(saved, 'remote');
    await A.load(); A.set('note', { base: true }); await A.flush(); await B.load();
    B.set('note', { base: true, remote: true }); await B.flush();
    pause = true; A.set('note', { base: true, local: true }); const flush = A.flush(); await writing;
    A.set('note', { base: true, local: true, later: true }); release(); await flush;
    assert.deepEqual(A.get('note'), { base: true, remote: true, local: true, later: true });
    await B.load(); assert.deepEqual(B.get('note'), A.get('note'), 'the second save retains the remote changes from the first merge');
  }
  // A generator Push holds writes (each would be a commit moving the branch under the push); release sends them.
  {
    const g2 = fakeGitHub(), H2 = mk(g2, 'H'); await H2.load();
    H2.hold(); assert.equal(H2.held(), true);
    assert.equal(H2.set('favorites', ['a']), true); await H2.flush(); await new Promise(r => setTimeout(r, 20));
    assert.equal(g2.puts(), 0, 'nothing is written while held'); assert.equal(H2.pending(), 1); assert.deepEqual(H2.get('favorites'), ['a'], 'reads see the edit');
    H2.release(); await new Promise(r => setTimeout(r, 30));
    assert.equal(g2.puts(), 1, 'released writes go out'); assert.equal(H2.pending(), 0); assert.equal(H2.held(), false);
    H2.release(); assert.equal(H2.held(), false, 'an extra release is harmless');
  }
  // 1.96.0: one commit per save cycle through GraphQL createCommitOnBranch, with the same merge rules.
  {
    const crypto = require('node:crypto');
    const gitSha = t => crypto.createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + Buffer.byteLength(t) + '\0'), Buffer.from(t)])).digest('hex');
    function fakeGql() {
      const files = new Map(); let head = 'h0', n = 0, moveOnce = false;
      const stats = { commits: [], fileGets: 0, refused: 0 };
      const put = (p, text) => files.set(p, { text, sha: gitSha(text) });
      const api = async (method, path, body) => {
        if (path === '/graphql') {
          if (/^query/.test(body.query)) {
            const v = body.variables, repo = { ref: { target: { oid: head } } };
            Object.keys(v).filter(k => /^e\d+$/.test(k)).forEach(k => { const f = files.get(v[k].slice(v[k].indexOf(':') + 1)); repo['f' + k.slice(1)] = f ? { oid: f.sha, text: f.text, isBinary: false } : null; });
            return { status: 200, json: { data: { repository: repo } } };
          }
          const input = body.variables.input;
          if (moveOnce) { moveOnce = false; head = 'h' + (++n); }   // someone else committed just before this one
          if (input.expectedHeadOid !== head) { stats.refused++; return { status: 200, json: { errors: [{ message: 'Expected branch to point to "' + input.expectedHeadOid + '" but it did not. Pull and try again!' }] } }; }
          (input.fileChanges.additions || []).forEach(a => put(a.path, Buffer.from(a.contents, 'base64').toString('utf8')));
          (input.fileChanges.deletions || []).forEach(d => files.delete(d.path));
          head = 'h' + (++n); stats.commits.push(input);
          return { status: 200, json: { data: { createCommitOnBranch: { commit: { oid: head } } } } };
        }
        const mt = path.match(/\/contents\/([^?]+)/); if (!mt) return { status: 200, json: { private: true } };
        const p = decodeURIComponent(mt[1]);
        if (method === 'GET') {
          if (files.has(p)) { stats.fileGets++; return { status: 200, json: { sha: files.get(p).sha, content: Buffer.from(files.get(p).text).toString('base64') } }; }
          const list = [...files].filter(([f]) => f.startsWith(p + '/') && !f.slice(p.length + 1).includes('/')).map(([f, v]) => ({ type: 'file', name: f.slice(p.length + 1), sha: v.sha }));
          return list.length ? { status: 200, json: list } : { status: 404, json: null };
        }
        throw new Error('REST write used: ' + method + ' ' + p);
      };
      return { files, api, stats, put, move: () => { moveOnce = true; } };
    }
    const toasts = [];
    const mkG = g => R.create({ api: g.api, config: () => ({ owner: 'o', repo: 'r', branch: 'main', token: 't' }), toast: m => toasts.push(m), delay: 100000 });
    const g = fakeGql(), A = mkG(g), B = mkG(g);
    await A.load(); await B.load();
    ['favorites', 'pins:x', 'scrapbook', 'genNotes', 'studio:index:v1'].forEach((k, i) => A.set(k, k === 'scrapbook' ? [{ id: 'a', t: 1 }] : [i]));
    await A.flush();
    assert.equal(g.stats.commits.length, 1, 'five saves, one commit');
    assert.match(g.stats.commits[0].message.headline, /^Weld: save 5 items \(favorites, pins:x, scrapbook, \.\.\.\)$/);
    assert.equal([...g.files.keys()].filter(f => f.startsWith('_weld-data/')).length, 5); assert.equal(A.pending(), 0);
    const before = g.stats.fileGets; await A.load();
    assert.equal(g.stats.fileGets, before, 'own writes are recognized by blob hash and not re-read');
    await B.load(); assert.deepEqual(B.get('favorites'), [0]);
    // Both computers edit the scrapbook: merged in one commit, no REST, both entries kept.
    B.set('scrapbook', [{ id: 'b', t: 2 }, { id: 'a', t: 1 }]); await B.flush();
    A.set('scrapbook', [{ id: 'a', t: 1 }, { id: 'c', t: 3 }]); A.set('favorites', [9]); await A.load(); await A.flush();
    assert.equal(g.stats.commits.length, 3);
    const sb = JSON.parse(g.files.get('_weld-data/' + R.fileName('scrapbook')).text).value.map(x => x.id).sort();
    assert.deepEqual(sb, ['a', 'b', 'c']); assert.ok(toasts.some(t => /merged/.test(t)));
    // The branch moves under the commit (another computer, or a generator push): re-read and commit on the new head.
    g.move(); A.set('genNotes', ['moved']); await A.flush();
    assert.equal(g.stats.refused, 1); assert.equal(g.stats.commits.length, 4); assert.equal(A.pending(), 0);
    // Deletion travels in the same kind of commit.
    A.set('pins:x', null); await A.flush();
    assert.ok(!g.files.has('_weld-data/' + R.fileName('pins:x'))); assert.deepEqual(g.stats.commits.at(-1).fileChanges.deletions, [{ path: '_weld-data/' + R.fileName('pins:x') }]);
    // One-time migration: new keys imported and a differing copy filed, all in one commit.
    const before2 = g.stats.commits.length;
    const res = await A.importLegacyMany([['capsules', [1]], ['sessions', [2]], ['ratings', { a: 1 }], ['favorites', ['older']]], 'browser');
    assert.deepEqual([...res.values()], ['moved', 'moved', 'moved', 'filed']);
    assert.equal(g.stats.commits.length, before2 + 1, 'migration is one commit');
    assert.ok([...g.files.keys()].some(f => /^_weld-data\/legacy\/favorites-.*-browser-/.test(f)));
    assert.deepEqual(A.get('favorites'), [9], 'the repo copy wins');
    // A file name owned by another key is never overwritten, and the other saves still go out.
    g.put('_weld-data/' + R.fileName('boundaries'), JSON.stringify({ format: 'weld-data', v: 1, key: 'not-boundaries', value: 1 }));
    A.set('boundaries', [1]); A.set('outRules', [2]); await A.flush();
    assert.equal(JSON.parse(g.files.get('_weld-data/' + R.fileName('boundaries')).text).key, 'not-boundaries');
    assert.deepEqual(JSON.parse(g.files.get('_weld-data/' + R.fileName('outRules')).text).value, [2]);
    assert.equal(A.pending(), 1); assert.match(A.status(), /boundaries.*taken by another key/);
    assert.ok(g.stats.commits.every(c => c.fileChanges.additions.every(a => a.path.startsWith('_weld-data/'))), 'only _weld-data is ever written');

    const shared = fakeGql(), writer = mkG(shared), C = mkG(shared), D = mkG(shared);
    const RealDate = Date;
    global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [1600000000000])); }
      static now() { return 1600000000000; }
    };
    try {
      await writer.load(); writer.set('draft', { revision: 1 }); await writer.flush(); await C.load(); await D.load();
      writer.set('draft', { revision: 5 }); await writer.flush();
      C.set('draft', { revision: 2 }); await C.flush(); D.set('draft', { revision: 3 }); await D.flush();
      const archived = [...shared.files].filter(([name]) => name.includes('/conflicts/')).map(([, file]) => JSON.parse(file.text).value.revision);
      assert.deepEqual(archived.sort(), [2, 3], 'different writers archiving the same key in the same second retain both copies');
    } finally { global.Date = RealDate; }
    const interrupted = fakeGql(); let release, started, delayMutation = true;
    const mutationStarted = new Promise(r => { started = r; });
    const interruptedStore = mkG({ api: async (method, path, body) => {
      const response = await interrupted.api(method, path, body);
      if (delayMutation && path === '/graphql' && /^mutation/.test(body.query)) {
        delayMutation = false; started(); await new Promise(r => { release = r; }); return { status: 504 };
      }
      return response;
    } });
    await interruptedStore.load(); interruptedStore.set('ephemeral', 'new'); const interruptedFlush = interruptedStore.flush();
    await mutationStarted; interruptedStore.set('ephemeral', null); release(); await interruptedFlush; await interruptedStore.flush();
    assert.ok(!interrupted.files.has('_weld-data/' + R.fileName('ephemeral')), 'GraphQL deletes an unconfirmed local create after a later deletion');

    const unseen = fakeGql(); let finishRead, startRead, failRead = true;
    const readStarted = new Promise(r => { startRead = r; });
    const unseenStore = mkG({ api: async (method, path, body) => {
      if (failRead && path === '/graphql' && /^query/.test(body.query)) {
        failRead = false; startRead(); await new Promise(r => { finishRead = r; }); throw new Error('read interrupted');
      }
      return unseen.api(method, path, body);
    } });
    await unseenStore.load(); unseenStore.set('same-value', true); const readFlush = unseenStore.flush();
    await readStarted; unseenStore.set('same-value', null); finishRead(); await readFlush;
    const sameValuePath = '_weld-data/' + R.fileName('same-value');
    unseen.put(sameValuePath, JSON.stringify({ format: 'weld-data', key: 'same-value', savedAt: 10, value: true }));
    await unseenStore.flush();
    assert.equal(unseen.stats.commits.length, 0, 'a failed read cannot be mistaken for a submitted mutation');
    assert.ok(unseen.files.has(sameValuePath));

    const rejected = fakeGql(); let token = 'previous', rejectMutation, startMutation;
    const rejectionStarted = new Promise(r => { startMutation = r; });
    const rejectedStore = R.create({ config: () => ({ owner: 'o', repo: 'r', token }), delay: 100000, api: async (method, path, body) => {
      if (path === '/graphql' && /^mutation/.test(body.query)) {
        startMutation(body.variables.input.fileChanges.additions[0]);
        await new Promise(r => { rejectMutation = r; });
        return { status: 200, json: { errors: [{ message: 'Expected branch to point to an older head' }] } };
      }
      return rejected.api(method, path, body);
    } });
    await rejectedStore.load(); rejectedStore.set('other-writer', true); const rejectedFlush = rejectedStore.flush();
    const independent = await rejectionStarted;
    rejected.put(independent.path, Buffer.from(independent.contents, 'base64').toString('utf8'));
    rejectedStore.set('other-writer', null); token = 'replacement'; const reloadRejected = rejectedStore.load();
    rejectMutation(); await rejectedFlush; await reloadRejected; await rejectedStore.flush();
    assert.ok(rejected.files.has(independent.path), 'a definitive GraphQL rejection must not mark the matching blob as Weld’s write');
  }
  console.log('repo store tests passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
