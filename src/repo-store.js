/* Repo store: Weld's work data (Studio projects, Scrapbook, notes, pins, favorites ...) lives as JSON files in the
   GitHub repo at <repo>/_weld-data/, not in browser storage. Every write carries the file's last-seen sha, so GitHub
   refuses it when another computer changed the file first; the write is then merged (three-way, so a deletion made
   here or there is kept) and retried. Nothing is ever resurrected from an old local copy: legacy copies are only
   imported for keys the repo does not have, and otherwise filed under _weld-data/legacy/. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeldRepoStore = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';
  const DIR = '_weld-data';
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  function hash8(t) { let h = 5381; t = String(t); for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return ('00000000' + h.toString(16)).slice(-8); }
  const fileName = key => String(key).replace(/[^a-zA-Z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) + '-' + hash8(key) + '.json';
  function canon(v) {
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    if (isObj(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
  }
  const same = (a, b) => canon(a) === canon(b);
  const stampOf = x => { if (!isObj(x)) return 0; for (const k of ['revision', 'updatedAt', 'savedAt', 'modified', 't']) if (typeof x[k] === 'number') return x[k]; return 0; };
  const idList = a => Array.isArray(a) && a.every(x => isObj(x) && x.id !== undefined && x.id !== null);

  // Three-way merge of one key. base = what this computer last synced, mine = its edit, theirs = what the repo holds now.
  // -> { value, losers: [values that were not kept] }
  function merge(key, base, mine, theirs) {
    const losers = [];
    function rec(b, m, t, top) {
      if (same(m, t)) return m;
      if (same(m, b)) return t;               // only the repo changed
      if (same(t, b)) return m;               // only this computer changed
      if (idList(m) && idList(t) && (b === undefined || b === null || idList(b))) {
        const bm = new Map((b || []).map(x => [x.id, x])), mm = new Map(m.map(x => [x.id, x])), tm = new Map(t.map(x => [x.id, x]));
        const out = [];
        t.forEach(tx => {
          const bx = bm.get(tx.id), mx = mm.get(tx.id);
          if (mx === undefined) { if (bx === undefined || !same(tx, bx)) out.push(tx); return; }   // gone here: drop only if the repo did not edit it
          const mineChanged = bx === undefined || !same(mx, bx), theirsChanged = bx === undefined || !same(tx, bx);
          if (!mineChanged) out.push(tx); else if (!theirsChanged) out.push(mx);
          else if (same(mx, tx)) out.push(tx);
          else if (stampOf(mx) > stampOf(tx)) { losers.push(tx); out.push(mx); } else { losers.push(mx); out.push(tx); }
        });
        m.forEach(mx => { if (!tm.has(mx.id)) { const bx = bm.get(mx.id); if (bx === undefined || !same(mx, bx)) out.push(mx); } });   // added here; or edited here but deleted in the repo
        if (out.every(x => typeof x.t === 'number')) out.sort((x, y) => y.t - x.t);
        return out;
      }
      if (isObj(m) && isObj(t) && !(typeof m.revision === 'number' && typeof t.revision === 'number')) {
        const bb = isObj(b) ? b : {}, out = {};
        new Set(Object.keys(m).concat(Object.keys(t), Object.keys(bb))).forEach(k => {
          const v = rec(bb[k], m[k], t[k], false);
          if (v !== undefined) out[k] = v;
        });
        return out;
      }
      if (m === undefined) return same(t, b) ? undefined : t;
      if (t === undefined) return same(m, b) ? undefined : m;
      if (stampOf(m) > stampOf(t)) { losers.push(t); return m; }
      losers.push(m); return t;                // a tie goes to the repo: the other computer saved first
    }
    const value = rec(base, mine, theirs, true);
    return { value, losers };
  }

  function create(opt) {
    const API = opt.api, cfg = opt.config, toast = opt.toast || (() => {}), DELAY = opt.delay == null ? 1500 : opt.delay;
    const enc = opt.encode || (s => (typeof Buffer !== 'undefined' ? Buffer.from(s, 'utf8').toString('base64') : btoa(unescape(encodeURIComponent(s)))));
    const dec = opt.decode || (b => (typeof Buffer !== 'undefined' ? Buffer.from(b, 'base64').toString('utf8') : decodeURIComponent(escape(atob(b)))));
    const S = { cache: new Map(), base: new Map(), sha: new Map(), pending: new Map(), unconfirmed: new Map(), names: new Map(), loaded: false, loading: null, timer: null, flushing: null, inFlight: 0, error: '', conflicts: 0, listeners: [], verified: '', truncated: false, hold: 0, extras: [], gql: true };
    const changed = () => S.listeners.forEach(f => { try { f(); } catch (e) { } });
    const ident = x => x.owner + '/' + x.repo + '@' + String(x.branch || 'main');
    let target = null, loadingTarget = null, generation = 0;
    // Destination changes drop the old cache and queue. Replacing credentials for the same destination keeps unsaved
    // edits and their merge base, but pauses writes until the repo passes the private check with the new credentials.
    function reset() { S.cache.clear(); S.base.clear(); S.sha.clear(); S.pending.clear(); S.unconfirmed.clear(); S.names.clear(); S.extras = []; S.gql = true; S.loaded = false; S.verified = ''; S.truncated = false; if (S.timer) { clearTimeout(S.timer); S.timer = null; } }
    function c() {
      const x = cfg(), next = x && x.owner && x.repo ? x : null;
      if (target && next && ident(target) === ident(next)) {
        if (target.token !== next.token) {
          target = { ...next, generation }; S.loaded = false; S.verified = ''; S.error = ''; S.gql = true;
        }
        return target.token ? target : null;
      }
      if (target || next) { reset(); S.error = ''; generation++; target = next && { ...next, generation }; }
      return target && target.token ? target : null;
    }
    function checkTarget(x) { if (c() !== x) throw new Error('GitHub configuration changed'); }
    async function request(x, method, path, body, writes = []) {
      checkTarget(x);
      function remember() {
        if (!target || target.generation !== x.generation) return;
        for (const [key, text] of writes) {
          if (!S.unconfirmed.has(key)) S.unconfirmed.set(key, new Set());
          S.unconfirmed.get(key).add(text);
        }
      }
      let result;
      try { result = await API(method, path, body); }
      catch (e) { c(); remember(); throw e; }
      const current = c(), status = result && result.status;
      if (writes.length) {
        // Keep successful replies until the caller applies them, too. A credential change can interrupt that handoff.
        // GraphQL also returns HTTP 200 for definite refusals, which must never mark these documents as submitted.
        const graphql = path === '/graphql';
        const couldHaveLanded = graphql ? status === 200 && !result.json?.errors?.length : status === 200 || status === 201;
        if (couldHaveLanded || !status || status === 408 || status === 499 || status >= 500) remember();
      }
      if (current !== x) throw new Error('GitHub configuration changed');
      return result;
    }
    const wasSubmitted = (key, text) => S.unconfirmed.get(key)?.has(text) === true;
    const base = x => '/repos/' + encodeURIComponent(x.owner) + '/' + encodeURIComponent(x.repo);
    const q = x => '?ref=' + encodeURIComponent(String(x.branch || 'main').replace(/^refs\/heads\//, ''));
    const fpath = (x, sub, name) => base(x) + '/contents/' + DIR + (sub ? '/' + sub : '') + '/' + name;
    const docText = (key, raw) => '{"format":"weld-data","v":1,"key":' + JSON.stringify(key) + ',"savedAt":' + Date.now() + ',"value":' + raw + '}';
    const stampNow = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const archiveWriter = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : Math.random().toString(36).slice(2);
    let archiveSeq = 0;
    const archiveName = (key, kind) => fileName(key).replace(/\.json$/, '') + '-' + kind + '-' + stampNow() + '-' + archiveWriter + '-' + (++archiveSeq) + '.json';
    const branchOf = x => String(x.branch || 'main').replace(/^refs\/heads\//, '');
    // Git's blob hash of what was written, so the next load knows the file is ours (null: the next read re-learns it).
    const subtle = opt.subtle || (typeof crypto !== 'undefined' && crypto && crypto.subtle) || null;
    async function gitSha(text) {
      if (!subtle || typeof TextEncoder === 'undefined') return null;
      try {
        const body = new TextEncoder().encode(text), head = new TextEncoder().encode('blob ' + body.length + '\0'), all = new Uint8Array(head.length + body.length);
        all.set(head); all.set(body, head.length);
        return Array.from(new Uint8Array(await subtle.digest('SHA-1', all)), b => b.toString(16).padStart(2, '0')).join('');
      } catch (e) { return null; }
    }

    async function readFile(x, entry, sub = '') {   // -> { sha, doc, text } | null
      let r = await request(x, 'GET', fpath(x, sub, entry.name) + q(x));
      if (r.status === 404) return null;
      if (r.status !== 200 || !r.json) throw new Error('GitHub answered ' + r.status + ' reading ' + entry.name);
      let text = r.json.content ? dec(String(r.json.content).replace(/\s/g, '')) : null;
      if (text === null) { const b = await request(x, 'GET', base(x) + '/git/blobs/' + r.json.sha); if (b.status !== 200 || !b.json) throw new Error('GitHub answered ' + b.status + ' reading ' + entry.name); text = dec(String(b.json.content).replace(/\s/g, '')); }
      let doc = null; try { doc = JSON.parse(text); } catch (e) { }
      return { sha: r.json.sha, doc, text };
    }
    // Read every file whose sha changed (all the first time); files gone from the repo are dropped unless edited here.
    async function load() {
      if (S.flushing) { await S.flushing; return load(); }
      const x = c(); if (!x) return false;
      if (S.loading) {
        if (loadingTarget === x) return S.loading;
        await S.loading;
        return load();
      }
      loadingTarget = x;
      S.loading = (async () => {
        let any = false;
        try {
          if (S.verified && S.verified !== ident(x)) reset();
          const meta = await request(x, 'GET', base(x));   // personal notes and chats are only stored in a private repo
          if (meta.status === 200 && meta.json && meta.json.private !== true) { reset(); throw new Error(x.owner + '/' + x.repo + ' is a public repo, so nothing is stored in it. Use a private repo in Weld > GitHub'); }
          if (meta.status !== 200 || !meta.json) throw new Error('GitHub answered ' + meta.status + ' checking repository visibility');
          const r = await request(x, 'GET', base(x) + '/contents/' + DIR + q(x));
          let list = [];
          if (r.status === 200 && Array.isArray(r.json)) list = r.json.filter(e => e.type === 'file' && /\.json$/.test(e.name));
          else if (r.status !== 404) throw new Error('GitHub answered ' + r.status + ' listing ' + DIR + (r.status === 401 || r.status === 403 ? ' (check the token has Contents access to this repo)' : ''));
          const truncated = S.truncated = r.status === 200 && Array.isArray(r.json) && r.json.length >= 1000;   // the directory listing is cut off at 1000 entries
          const seen = new Set();
          for (const e of list) {
            const known = S.names.get(e.name);
            if (known && S.sha.get(known) === e.sha) { seen.add(known); continue; }
            const f = await readFile(x, e);
            if (!f || !f.doc || f.doc.format !== 'weld-data' || typeof f.doc.key !== 'string' || fileName(f.doc.key) !== e.name) continue;
            const key = f.doc.key; seen.add(key);
            if (S.pending.has(key)) continue;   // an edit made here is merged when it is written
            S.names.set(e.name, key); S.sha.set(key, f.sha);
            const raw = JSON.stringify(f.doc.value === undefined ? null : f.doc.value);
            S.cache.set(key, raw); S.base.set(key, raw); any = true;
          }
          if (!truncated) Array.from(S.sha.keys()).forEach(k => { if (!seen.has(k) && !S.pending.has(k)) { S.sha.delete(k); S.cache.delete(k); S.base.delete(k); S.names.delete(fileName(k)); any = true; } });
          const first = !S.loaded; S.loaded = true; S.verified = ident(x); S.error = '';
          if (first) any = true;
        } catch (e) { if (c() === x) S.error = 'Could not read Weld data from GitHub: ' + ((e && e.message) || e); }
        S.loading = null; loadingTarget = null;
        if (any) changed();
        return S.loaded;
      })();
      return S.loading;
    }
    function get(key, dflt) {
      if (!c() || !S.cache.has(key)) return dflt;
      const raw = S.cache.get(key); if (raw === null) return dflt;
      try { return JSON.parse(raw); } catch (e) { return dflt; }
    }
    function set(key, value) {
      const x = c();
      if (!x || !S.loaded || S.verified !== ident(x)) return false;
      let raw = null;
      if (value !== null && value !== undefined) { try { raw = JSON.stringify(value); } catch (e) { return false; } if (raw === undefined) return false; }
      S.cache.set(key, raw); S.pending.set(key, raw);
      if (!S.timer) S.timer = setTimeout(() => { S.timer = null; flush().catch(() => { }); }, DELAY);
      return true;
    }
    async function writeConflict(x, key, value) {
      const raw = JSON.stringify(value === undefined ? null : value);
      const hash = await gitSha(raw) || hash8(raw);
      const name = fileName(key).replace(/\.json$/, '') + '-merged-' + hash + '.json';
      const r = await request(x, 'PUT', fpath(x, 'conflicts', name), { message: 'Weld: keep a version that lost a merge (' + key + ')', content: enc(docText(key, raw)), branch: branchOf(x) });
      if (r.status === 200 || r.status === 201) return;
      if (r.status === 409 || r.status === 422) {
        const f = await readFile(x, { name }, 'conflicts');
        if (f && f.doc && f.doc.key === key && JSON.stringify(f.doc.value) === raw) return;
      }
      throw new Error('GitHub answered ' + r.status + ' archiving a conflict for ' + key);
    }
    function syncCache(key, sent, saved) {
      S.unconfirmed.delete(key);
      if (!S.pending.has(key)) {
        if (saved === null) S.cache.delete(key); else S.cache.set(key, saved);
        return;
      }
      // The newer edit was based on the optimistic value, before the in-flight write merged remote changes.
      const queued = S.pending.get(key);
      if (queued === null || sent === null || saved === null || sent === saved) return;
      const rebased = merge(key, JSON.parse(sent), JSON.parse(queued), JSON.parse(saved));
      for (const value of rebased.losers) {
        const name = archiveName(key, 'rebased');
        S.extras.push({ sub: 'conflicts', name, text: docText(key, JSON.stringify(value === undefined ? null : value)) });
      }
      const raw = JSON.stringify(rebased.value === undefined ? null : rebased.value);
      S.pending.set(key, raw); S.cache.set(key, raw);
    }
    async function writeKey(x, key, raw) {
      const name = fileName(key), sent = raw;
      let sha = S.sha.get(key), baseRaw = S.base.get(key);
      for (let attempt = 0; attempt < 4; attempt++) {
        let r;
        if (raw === null) {
          if (!sha && !S.unconfirmed.has(key)) { syncCache(key, sent, null); return; }
          // A create may have landed without a reply. Read its content before treating the deletion as complete.
          r = sha ? await request(x, 'DELETE', fpath(x, '', name), { message: 'Weld: delete ' + key, sha, branch: branchOf(x) }) : { status: 404 };
        } else {
          const text = docText(key, raw);
          r = await request(x, 'PUT', fpath(x, '', name), { message: 'Weld: update ' + key, content: enc(text), sha: sha || undefined, branch: branchOf(x) }, [[key, text]]);
        }
        checkTarget(x);
        if (r.status === 200 || r.status === 201) {
          if (raw === null) { S.sha.delete(key); S.base.delete(key); S.names.delete(name); }
          else {
            const savedSha = r.json?.content?.sha;
            if (typeof savedSha !== 'string' || !savedSha) throw new Error('GitHub did not confirm the saved blob for ' + key);
            S.sha.set(key, savedSha); S.base.set(key, raw); S.names.set(name, key);
          }
          syncCache(key, sent, raw);
          return;
        }
        if (r.status === 409 || r.status === 422 || (r.status === 404 && raw === null)) {   // the repo changed under us, or the file is new/gone
          const f = await readFile(x, { name });
          if (!f) {
            sha = undefined; baseRaw = undefined;
            if (raw === null) { S.sha.delete(key); S.base.delete(key); S.names.delete(name); syncCache(key, sent, null); return; }
            continue;   // gone in the repo: write ours as a new file
          }
          if (!f.doc || f.doc.key !== key) throw new Error('the file name for ' + key + ' is taken by another key; nothing was overwritten');
          const theirsRaw = JSON.stringify(f.doc && f.doc.value !== undefined ? f.doc.value : null);
          sha = f.sha;
          if (raw === null) { if (theirsRaw === baseRaw || wasSubmitted(key, f.text)) continue; S.sha.set(key, sha); S.conflicts++; syncCache(key, sent, theirsRaw); S.base.set(key, theirsRaw); toast('A file you deleted was changed on another computer, so it was kept.', 9000); changed(); return; }
          const m = merge(key, baseRaw === undefined ? undefined : JSON.parse(baseRaw), JSON.parse(raw), JSON.parse(theirsRaw));
          for (const l of m.losers) await writeConflict(x, key, l);
          checkTarget(x);
          raw = JSON.stringify(m.value === undefined ? null : m.value); baseRaw = theirsRaw;
          S.conflicts++; toast('This was also changed on another computer. Both sets of changes were merged' + (m.losers.length ? ' (the version that lost is under _weld-data/conflicts).' : '.'), 9000); changed();
          if (raw === theirsRaw) { S.sha.set(key, sha); S.base.set(key, raw); S.names.set(name, key); syncCache(key, sent, raw); return; }
          continue;
        }
        const e = new Error('GitHub answered ' + r.status + (r.json && r.json.message ? ' ' + r.json.message : '') + ' saving ' + key); e.status = r.status; throw e;
      }
      throw new Error('Could not save ' + key + ': it kept changing on GitHub. Try again.');
    }
    // While a generator Push runs, writes wait (each one is a commit on the same branch and would move it under the push).
    function hold() { S.hold++; }
    function release() { if (S.hold > 0) S.hold--; if (!S.hold && (S.pending.size || S.extras.length) && !S.timer) S.timer = setTimeout(() => { S.timer = null; flush().catch(() => { }); }, DELAY); }

    // ---- one commit per save cycle (1.96.0). Every waiting key, plus any conflict/legacy copies, goes into ONE GraphQL
    // createCommitOnBranch commit instead of a commit per key. One read first returns the branch head and each file's
    // current blob (oid + text), so the same three-way merge as writeKey runs before anything is sent. The commit names
    // that head (expectedHeadOid): if the branch moved meanwhile, GitHub refuses it and the cycle re-reads and retries.
    // No GraphQL (old token, API refusal): the per-key REST writes below are used instead.
    const MAX_FILES = 60, MAX_CHARS = 1500000;
    function takeBatch() {
      const out = []; let size = 0;
      for (const [key, raw] of S.pending) {
        const n = raw === null ? 0 : raw.length;
        if (out.length && (out.length >= MAX_FILES || size + n > MAX_CHARS)) break;
        out.push([key, raw]); size += n;
      }
      out.forEach(([key]) => S.pending.delete(key));
      return out;
    }
    const gqlOk = r => r && r.status === 200 && r.json && !r.json.errors && r.json.data;
    async function readState(x, names) {   // -> { head, files: [{ oid, text } | null] } | null (no GraphQL or no branch)
      const vars = { owner: x.owner, name: x.repo, ref: 'refs/heads/' + branchOf(x) }, decl = ['$owner:String!', '$name:String!', '$ref:String!'];
      let sel = 'ref(qualifiedName:$ref){target{oid}}';
      names.forEach((n, i) => { vars['e' + i] = branchOf(x) + ':' + DIR + '/' + n; decl.push('$e' + i + ':String!'); sel += ' f' + i + ':object(expression:$e' + i + '){...on Blob{oid text isBinary}}'; });
      const r = await request(x, 'POST', '/graphql', { query: 'query(' + decl.join(',') + '){repository(owner:$owner,name:$name){' + sel + '}}', variables: vars });
      const repo = gqlOk(r) && r.json.data.repository;
      if (!repo || !repo.ref || !repo.ref.target || !repo.ref.target.oid) return null;
      return { head: repo.ref.target.oid, files: names.map((n, i) => repo['f' + i] && repo['f' + i].oid ? repo['f' + i] : null) };
    }
    // -> 'ok' | 'rest' (use the REST path for this batch). Throws when GitHub cannot be reached or keeps moving.
    const held = [];   // keys set aside by the last commitBatch (their file name belongs to another key)
    async function commitBatch(x, batch, extras) {
      for (let round = 0; round < 4; round++) {
        const names = batch.map(([key]) => fileName(key)), st = await readState(x, names);
        if (!st) return 'rest';
        const adds = [], dels = [], after = [], merged = [], copies = extras.slice(); held.length = 0;
        for (let i = 0; i < batch.length; i++) {
          const key = batch[i][0], name = names[i], f = st.files[i], known = S.sha.get(key);
          let raw = batch[i][1], theirsRaw = null, theirsText = f && f.text, theirsSha = f ? f.oid : null;
          if (f && f.oid !== known) {   // the repo copy is not the one this computer last synced
            let doc = null;
            if (typeof f.text === 'string') { try { doc = JSON.parse(f.text); } catch (e) { } }
            else { const rf = await readFile(x, { name }); doc = rf && rf.doc; theirsText = rf && rf.text; theirsSha = rf ? rf.sha : theirsSha; }   // large or binary: REST read
            if (!doc || doc.key !== key) { held.push(batch[i]); continue; }   // the file name is taken by another key: never overwrite it
            theirsRaw = JSON.stringify(doc.value === undefined ? null : doc.value);
          }
          if (raw === null) {   // delete
            if (!f) { after.push({ key, name, gone: true }); continue; }
            if (f.oid !== known) {
              if (theirsRaw !== S.base.get(key) && !wasSubmitted(key, theirsText)) { after.push({ key, name, keep: theirsRaw, sha: theirsSha }); merged.push('kept'); continue; }   // changed elsewhere: keep it
            }
            dels.push({ path: DIR + '/' + name }); after.push({ key, name, gone: true }); continue;
          }
          if (theirsRaw !== null) {
            if (theirsRaw === raw) { after.push({ key, name, keep: theirsRaw, sha: theirsSha }); continue; }   // already there (e.g. an earlier commit landed without a reply)
            const baseRaw = S.base.get(key), m = merge(key, baseRaw === undefined ? undefined : JSON.parse(baseRaw), JSON.parse(raw), JSON.parse(theirsRaw));
            m.losers.forEach(l => copies.push({ sub: 'conflicts', name: archiveName(key, 'merged'), text: docText(key, JSON.stringify(l === undefined ? null : l)) }));
            raw = JSON.stringify(m.value === undefined ? null : m.value); merged.push(m.losers.length ? 'lost' : 'merged');
            if (raw === theirsRaw) { after.push({ key, name, keep: theirsRaw, sha: theirsSha }); continue; }
          }
          const text = docText(key, raw);
          adds.push({ path: DIR + '/' + name, contents: enc(text) }); after.push({ key, name, raw, text, sha: await gitSha(text) });
        }
        copies.forEach(e => adds.push({ path: DIR + '/' + e.sub + '/' + e.name, contents: enc(e.text) }));
        if (adds.length || dels.length) {
          const keys = batch.map(([k]) => k), headline = 'Weld: save ' + (keys.length === 1 ? keys[0] : keys.length + ' items (' + keys.slice(0, 3).join(', ') + (keys.length > 3 ? ', ...' : '') + ')');
          const input = { branch: { repositoryNameWithOwner: x.owner + '/' + x.repo, branchName: branchOf(x) }, message: { headline }, expectedHeadOid: st.head, fileChanges: { additions: adds } };
          if (dels.length) input.fileChanges.deletions = dels;
          const writes = after.filter(a => a.text).map(a => [a.key, a.text]);
          const r = await request(x, 'POST', '/graphql', { query: 'mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}', variables: { input } }, writes);
          if (!(gqlOk(r) && r.json.data.createCommitOnBranch && r.json.data.createCommitOnBranch.commit)) {
            const why = (r && r.json && r.json.errors && r.json.errors.map(e => e.message).join('; ')) || (r && r.error) || ('HTTP ' + (r && r.status));
            if (r && r.status === 200 && /expected branch to point to|but it did not|expectedHeadOid/i.test(why)) continue;   // moved: re-read, re-merge
            if (r && r.status === 200) return 'rest';   // refused (permissions, API shape): the REST path reports it properly
            throw new Error('GitHub did not answer the save (' + why + ')');   // may have landed: the next cycle's read sorts it out
          }
        }
        checkTarget(x);
        const sent = new Map(batch);
        for (const a of after) {   // applied only once the commit is in
          if (a.gone) { S.sha.delete(a.key); S.base.delete(a.key); S.names.delete(a.name); syncCache(a.key, sent.get(a.key), null); continue; }
          const raw = a.keep !== undefined ? a.keep : a.raw;
          S.base.set(a.key, raw); S.names.set(a.name, a.key);
          if (a.sha) S.sha.set(a.key, a.sha); else S.sha.delete(a.key);
          syncCache(a.key, sent.get(a.key), raw);
        }
        extras.length = 0;
        if (merged.length) {
          S.conflicts += merged.length;
          toast(merged.includes('kept') && merged.length === 1 ? 'A file you deleted was changed on another computer, so it was kept.'
            : 'Some of this was also changed on another computer. Both sets of changes were merged' + (merged.includes('lost') ? ' (versions that lost are under _weld-data/conflicts).' : '.'), 9000);
          changed();
        }
        return 'ok';
      }
      throw new Error('it kept changing on GitHub. Weld retries on the next save');
    }
    async function restBatch(x, batch, extras) {
      while (extras.length) {
        const e = extras[0];
        const r = await request(x, 'PUT', fpath(x, e.sub, e.name), { message: 'Weld: keep a copy (' + e.sub + ')', content: enc(e.text), branch: branchOf(x) });
        if (r.status !== 200 && r.status !== 201) {
          const saved = r.status === 409 || r.status === 422 ? await readFile(x, e, e.sub) : null;
          if (!saved || saved.text !== e.text) throw new Error('GitHub answered ' + r.status + ' saving ' + e.sub + '/' + e.name);
        }
        extras.shift();
      }
      while (batch.length) {
        const [key, raw] = batch[0];
        await writeKey(x, key, raw);
        batch.shift();
      }
    }
    async function flush() {
      if (S.hold) return;   // kept in pending; release() sends them
      if (S.flushing) { await S.flushing; if ((S.pending.size || S.extras.length) && !S.timer && !S.hold) return flush(); return; }
      if (S.loading) { await S.loading; return flush(); }
      S.flushing = (async () => {
        const x = c(); if (!x || !S.loaded || S.verified !== ident(x)) return;
        while ((S.pending.size || S.extras.length) && !S.hold) {
          const batch = takeBatch(), extras = S.extras.splice(0);
          S.inFlight = batch.length + extras.length;
          try {
            if (!S.gql || (await commitBatch(x, batch, extras)) === 'rest') { S.gql = false; held.length = 0; await restBatch(x, batch, extras); }
            S.error = '';
            if (held.length) {
              held.forEach(([k, v]) => { if (!S.pending.has(k)) S.pending.set(k, v); });
              S.error = 'Could not save ' + held.map(h => h[0]).join(', ') + ': its file name in _weld-data is taken by another key; nothing was overwritten.'; try { toast(S.error, 9000); } catch (z) { }
              held.length = 0; break;
            }
          } catch (e) {
            c(); const current = target;
            if (!current || current.generation !== x.generation) break;
            batch.forEach(([k, v]) => { if (!S.pending.has(k)) S.pending.set(k, S.cache.has(k) ? S.cache.get(k) : v); });
            S.extras = extras.concat(S.extras);
            if (current !== x) break;
            S.error = 'Could not save to GitHub: ' + ((e && e.message) || e) + '. Weld retries on the next save.'; try { toast(S.error, 9000); } catch (z) { }
            break;
          } finally { S.inFlight = 0; }
        }
      })();
      try { await S.flushing; } finally { S.flushing = null; }
    }
    // Legacy copies (browser storage, the old backup folder): the repo wins. A copy of a key the repo lacks is imported;
    // otherwise it is filed under _weld-data/legacy/ so nothing is lost and nothing comes back. -> 'moved' | 'filed' | null (not safe to remove yet)
    async function importLegacy(key, value, source) { return (await importLegacyMany([[key, value]], source)).get(key) || null; }
    // Many at once: everything goes out in as few commits as the size limits allow. -> Map key -> 'moved' | 'filed' | null
    async function importLegacyMany(items, source) {
      const out = new Map(), x = c(); if (!x || !S.loaded || S.verified !== ident(x)) return out;
      const filed = new Map();
      for (const [key, value] of items) {
        let raw; try { raw = JSON.stringify(value === undefined ? null : value); } catch (e) { out.set(key, null); continue; }
        if (!S.cache.has(key) || S.cache.get(key) === null) { out.set(key, set(key, value) ? 'moved' : null); continue; }
        if (raw === S.cache.get(key)) { out.set(key, 'moved'); continue; }
        const e = { sub: 'legacy', name: archiveName(key, source), text: docText(key, raw) };
        S.extras.push(e); filed.set(key, e); out.set(key, 'filed');
      }
      if (S.timer) { clearTimeout(S.timer); S.timer = null; }
      try { await flush(); } catch (e) { }
      if (c() !== x) return new Map();
      for (const [key, r] of out) {
        if (r === 'moved' && S.pending.has(key)) out.set(key, null);
        if (r === 'filed' && S.extras.indexOf(filed.get(key)) !== -1) out.set(key, null);
      }
      return out;
    }
    function status() {
      if (!c()) return 'Saved in your GitHub repo. Set owner, repo and token in Weld > GitHub to load and save.';
      const x = c();
      if (S.error) return S.error;
      return S.loaded ? 'Saved in GitHub: ' + x.owner + '/' + x.repo + '/' + DIR : 'Loading from GitHub...';
    }
    return { get, set, load, flush, importLegacy, importLegacyMany, status, hold, release, held: () => S.hold > 0, ready: () => !!c() && S.loaded, configured: () => !!c(), keys: () => Array.from(S.cache.keys()).filter(k => S.cache.get(k) !== null),
      pending: () => S.pending.size + S.extras.length + S.inFlight, truncated: () => S.truncated, onChange: f => { S.listeners.push(f); }, _state: S };
  }
  return { create, merge, fileName, DIR, canon };
});
