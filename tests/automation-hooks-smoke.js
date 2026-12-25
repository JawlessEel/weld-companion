#!/usr/bin/env node
/* End-to-end multi-hook smoke test across Weld Companion (v1.101.0 wip/weld-automation-hooks)
 * and AetherMonkey's Perchance connector (when checked out alongside weld-companion).
 *
 * Exercises all 4 hook families in a real two-frame VM browser + live loopback HTTP servers:
 *   Hook A: weld_watch_events + POST /weld/<token>/events + zero-polling wait_ms wakeup + SEP-3416 loopback webhook
 *   Hook B: weld_verify_state + weld_propose_edit(verify:true) + weld_apply_edit(after_edit_verify, rollback_on_error)
 *   Hook C: Skybridge sb.registerAction / sb.emit <-> top-frame anchor <-> WebMCP document.modelContext + weld_generator_actions
 *   Hook D: Read-only in-browser agent diagnostic hooks (onSave 0-token findings-diff + onError bug-hunt agent with 60s cooldown)
 */
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const P = require('../src/project-core.js');
const Dev = require('../src/dev-core.js');
const BC = require('../src/backup-core.js');
const X = require('../src/bridge-extras.js');
const AgentCore = require('../src/agent-core.js');
const { createBridge } = require('../bridge/weld-bridge.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return;
    await sleep(20);
  }
  throw new Error('Timed out waiting for: ' + label);
}

function httpRaw(port, { method = 'GET', path: reqPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

class FakeElement {
  constructor(tag, attrs = {}, children = []) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.attrs = Object.assign({}, attrs);
    this.children = [];
    this.events = {};
    this.style = {};
    this.value = attrs.value != null ? String(attrs.value) : '';
    this.checked = !!attrs.checked;
    this.disabled = !!attrs.disabled;
    this.textContent = attrs.text != null ? String(attrs.text) : '';
    this.isConnected = true;
    (children || []).forEach(c => this.appendChild(c));
    if (typeof attrs.onclick === 'function') this.events.click = attrs.onclick;
  }
  appendChild(c) { if (c) { c.parentNode = this; this.children.push(c); } return c; }
  removeChild(c) { this.children = this.children.filter(x => x !== c); if (c) c.parentNode = null; }
  replaceChild(next, old) { const i = this.children.indexOf(old); if (i >= 0) { next.parentNode = this; this.children[i] = next; } }
  get firstChild() { return this.children[0] || null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, fn) { this.events[type] = fn; }
  querySelector(sel) {
    const id = String(sel || '').replace(/^#/, '');
    const walk = n => [n, ...(n.children || []).flatMap(walk)];
    return walk(this).find(n => n.attrs && n.attrs.id === id) || null;
  }
}

(async () => {
  // 1. Validate Perchance DSL square-block hygiene in weld-skybridge-dsl.txt
  const dslPluginRaw = fs.readFileSync(path.join(ROOT, 'weld-skybridge/weld-skybridge-dsl.txt'), 'utf8');
  const outIdx = dslPluginRaw.indexOf('$output() =>');
  assert.notEqual(outIdx, -1, 'weld-skybridge-dsl.txt must declare $output() =>');
  const dslLines = dslPluginRaw.slice(outIdx + '$output() =>'.length).split('\n');
  dslLines.forEach((line, idx) => {
    const stripped = line.replace(/\\\[|\\\]/g, '');
    // Ignore pure // comment lines; code lines inside $output() => must never contain unescaped [...]
    if (/^\s*\/\//.test(stripped)) return;
    const codePart = stripped.replace(/\/\/.*$/, '');
    assert.equal(/\[[^\]]*\]/.test(codePart), false, 'Unescaped [...] in weld-skybridge-dsl.txt code at $output line ' + (idx + 1) + ': ' + line);
  });
  const skybridgeFnBody = dslLines.map(l => l.replace(/^  /, '')).join('\n').replace(/\\\[/g, '[').replace(/\\\]/g, ']');

  // 2. Spin up SEP-3416 loopback webhook receiver + live Weld HTTP MCP bridge
  const sep3416Received = [];
  const webhookServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try { sep3416Received.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise(r => webhookServer.listen(0, '127.0.0.1', r));
  const webhookPort = webhookServer.address().port;

  const TOKEN = crypto.randomBytes(24).toString('hex');
  const bridge = createBridge({
    token: TOKEN,
    eventWebhookUrl: 'http://127.0.0.1:' + webhookPort + '/sep3416'
  });
  const { port: bridgePort } = await bridge.listen(0, '127.0.0.1');

  const timers = new Set();
  const trackTimeout = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  };
  const untrackTimeout = t => { timers.delete(t); clearTimeout(t); };
  const intervals = new Set();
  const trackInterval = (fn, ms) => { const t = setInterval(fn, ms); intervals.add(t); return t; };
  const untrackInterval = t => { intervals.delete(t); clearInterval(t); };

  let topWindow = null;
  try {
    // 3. Extract the real Skybridge anchor + action host + event bus from weld-companion.user.js
    const userJs = fs.readFileSync(path.join(ROOT, 'weld-companion.user.js'), 'utf8');
    const sbStart = userJs.indexOf('  var SB = "weld.skybridge";');
    const sbEnd = userJs.indexOf('  // Narrow adapter shared by the Studio.');
    assert.ok(sbStart > 0 && sbEnd > sbStart, 'located Skybridge anchor block in weld-companion.user.js');
    const evStart = userJs.indexOf('  var WC_CONSOLE_BUF = [];');
    const evEnd = userJs.indexOf('  function wcSafeSerialize(');
    assert.ok(evStart > 0 && evEnd > evStart, 'located WC_EVENT_SUBS block in weld-companion.user.js');

    // Wire a two-frame postMessage bus: topWindow (https://perchance.org) <-> childWindow (https://aa11bb22cc33dd44ee55ff6677889900.perchance.org)
    const topMsgListeners = [];
    const childMsgListeners = [];
    const topRegisteredWebMcp = [];
    const childRegisteredWebMcp = [];
    const gmStore = new Map();
    let activeSlug = 'dad-chat-ranker';
    let livePanels = {
      dsl: '$meta\n  title = DadChat Ranker\n  description = Tier ranking studio\n\nweldSkybridge = {import:weld-skybridge-plugin}\n\ntier\n  S\n  A\n  B\n\noutput\n  Tier [tier]\n',
      html: '<div id="board">[output]</div>\n<script id="weld-generator-connection"></script>'
    };
    let saveTriggers = 0;
    let previewReloads = 0;
    let previewConsoleBuf = [];

    const childWindow = {
      isSecureContext: true,
      location: { origin: 'https://aa11bb22cc33dd44ee55ff6677889900.perchance.org', pathname: '/', search: '', hash: '' },
      localStorage: { _m: new Map(), getItem(k) { return this._m.get(k) || null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } },
      console,
      addEventListener(type, fn) { if (type === 'message') childMsgListeners.push(fn); },
      removeEventListener() {},
      postMessage(data) {
        trackTimeout(() => {
          const ev = { data, origin: topWindow.location.origin, source: topWindow };
          childMsgListeners.slice().forEach(fn => fn(ev));
        }, 2);
      }
    };
    childWindow.window = childWindow;
    childWindow.self = childWindow;

    const topDocument = {
      hidden: false,
      readyState: 'complete',
      body: new FakeElement('body'),
      createElement: tag => new FakeElement(tag),
      getElementById: () => null,
      querySelector: sel => (sel === '#outputIframeEl' ? { contentWindow: childWindow, src: childWindow.location.origin + '/' } : null),
      addEventListener() {},
      removeEventListener() {},
      modelContext: {
        registerTool(spec) { topRegisteredWebMcp.push(spec); }
      }
    };

    topWindow = {
      isSecureContext: true,
      location: { origin: 'https://perchance.org', href: 'https://perchance.org/dad-chat-ranker#edit', hostname: 'perchance.org', pathname: '/dad-chat-ranker', search: '', hash: '#edit' },
      frames: [childWindow],
      document: topDocument,
      console: Object.create(console),
      confirm: () => true,
      addEventListener(type, fn) { if (type === 'message') topMsgListeners.push(fn); },
      removeEventListener() {},
      postMessage(data) {
        trackTimeout(() => {
          const ev = { data, origin: childWindow.location.origin, source: childWindow };
          topMsgListeners.slice().forEach(fn => fn(ev));
        }, 2);
      },
      WeldProjectCore: P,
      WeldDevCore: Dev,
      WeldBackupCore: BC,
      WeldBridgeExtras: X,
      WeldAgentCore: AgentCore
    };
    topWindow.window = topWindow;
    topWindow.self = topWindow;
    topWindow.top = topWindow;
    childWindow.top = topWindow;
    childWindow.parent = topWindow;

    // Evaluate top-frame event bus + Skybridge anchor in topContext
    const topCtx = vm.createContext({
      window: topWindow,
      unsafeWindow: topWindow,
      document: topDocument,
      location: topWindow.location,
      console: topWindow.console,
      URL, Blob, Map, Set, Promise, Date, Math, JSON, Number, String, Boolean, Array, Object, RegExp, Error, isFinite, parseInt,
      BroadcastChannel: undefined,
      setTimeout: trackTimeout,
      clearTimeout: untrackTimeout,
      setInterval: trackInterval,
      clearInterval: untrackInterval,
      indexedDB: { open() { const r = {}; trackTimeout(() => r.onerror && r.onerror(), 0); return r; } },
      NS: 'weldCompanion',
      gget: (k, d) => (gmStore.has(k) ? JSON.parse(gmStore.get(k)) : d),
      gset: (k, v) => { gmStore.set(k, JSON.stringify(v)); return true; },
      GM_listValues: () => Array.from(gmStore.keys()),
      autoSaveOn: () => false,
      genName: () => activeSlug,
      toast: () => {},
      copyText: () => Promise.resolve(true),
      aiConfig: () => ({ provider: 'localai', models: { localai: 'qwen-coder' }, endpoints: { localai: 'http://127.0.0.1:1234' }, keys: {} }),
      PROVIDERS: {},
      lookupModelLimits: () => ({}),
      callOwnAI: (_cfg, _sys, _usr, cb) => cb(null, 'ok'),
      callOwnAIStream: () => {},
      GM_xmlhttpRequest: () => {}
    });

    vm.runInContext(userJs.slice(sbStart, sbEnd) + '\n' + userJs.slice(evStart, evEnd), topCtx);
    topCtx.mountSkybridgeAnchor();

    // Wire weldProjectHost on topWindow and load real src/dev-ui.js + src/agent-ui.js
    function gmRequest(opts, cb) {
      const u = new URL(opts.url);
      httpRaw( Number(u.port), {
        method: opts.method || 'GET',
        path: u.pathname + u.search,
        headers: opts.headers || {},
        body: opts.data != null ? opts.data : undefined
      }).then(
        res => cb(null, { status: res.status, text: res.text }),
        err => cb(err, null)
      );
    }

    let agentAskCount = 0;
    topWindow.weldProject = {
      current: () => ({ name: activeSlug, dsl: livePanels.dsl, html: livePanels.html, deps: null })
    };
    topWindow.docIdToView = { modelText: { state: { doc: livePanels.dsl } } };
    topWindow.weldCompanion = { version: '1.101.0' };
    topWindow.weldProjectHost = {
      version: '1.101.0',
      el: (tag, attrs, children) => new FakeElement(tag, attrs, children),
      get: topCtx.gget,
      set: topCtx.gset,
      toast: () => {},
      copy: async () => true,
      slug: () => activeSlug,
      isEdit: () => true,
      live: () => ({ dsl: livePanels.dsl, html: livePanels.html }),
      apply: (dsl, html) => { livePanels.dsl = dsl; if (html != null) livePanels.html = html; return true; },
      applyPane: (pane, text) => { livePanels[pane === 'html' ? 'html' : 'dsl'] = text; return true; },
      diff: (a, b) => ({ rows: [], stats: { add: 0, del: 0, same: a === b ? 1 : 0 } }),
      favorites: () => [activeSlug],
      request: gmRequest,
      gh: { config: () => ({ owner: '', repo: '', branch: 'main', token: '' }), resolve: () => ({ cfg: {} }), token: () => false, api: () => Promise.resolve({ status: 0, json: null }), fetch: (_u, cb) => cb('offline') },
      aiReady: () => true,
      aiAsk: (_system, user) => {
        agentAskCount++;
        return {
          ok: true,
          abort() {},
          promise: Promise.resolve('Read-only bug-hunt diagnostic for ' + activeSlug + ': inspected trigger (' + String(user).slice(0, 60) + ').')
        };
      },
      page: {
        console: async () => ({ top: topCtx.WC_CONSOLE_BUF.slice(), preview: previewConsoleBuf.slice() }),
        reloadPreview: async () => {
          previewReloads++;
          topCtx.wcEmitEvent('preview_rendered', { source: 'reloadPreview', reloaded: 'update' });
          return { ok: true, reloaded: 'update' };
        },
        save: async () => {
          saveTriggers++;
          topCtx.wcEmitEvent('save_completed', { status: 'saved', ms: 12 });
          return { ok: true };
        }
      },
      events: {
        emit: topCtx.wcEmitEvent,
        subscribe: topCtx.wcSubscribeEvent
      },
      skybridge: {
        listActions: topCtx.sbListGeneratorActions,
        callAction: topCtx.sbCallGeneratorAction,
        publishBus: topCtx.sbPublishBusFromHost
      }
    };

    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/dev-ui.js'), 'utf8'), topCtx);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/agent-ui.js'), 'utf8'), topCtx);

    const devParent = new FakeElement('main');
    const agentParent = new FakeElement('main');
    topWindow.weldDev.render(devParent);
    topWindow.weldAgents.render(agentParent);

    // 4. Boot child generator frame (#outputIframeEl) with weld-skybridge-dsl.txt + AetherMonkey connector snippet
    const childDoc = {
      readyState: 'complete',
      body: new FakeElement('body'),
      createElement: tag => new FakeElement(tag),
      getElementById: () => null,
      modelContext: {
        registerTool(spec) { childRegisteredWebMcp.push(spec); }
      }
    };
    const aetherConnectorPath = path.resolve(ROOT, '../AetherMonkey/extension/core/perchance-connector.js');
    let aetherConnector = null;
    if (fs.existsSync(aetherConnectorPath)) {
      aetherConnector = await import(pathToFileURL(aetherConnectorPath).href);
    }

    const childRoot = {
      weldSkybridge() {
        return vm.runInContext('(function(){\n' + skybridgeFnBody + '\n})()', childCtx);
      }
    };
    const childCtx = vm.createContext({
      window: childWindow,
      self: childWindow,
      top: topWindow,
      parent: topWindow,
      document: childDoc,
      location: childWindow.location,
      localStorage: childWindow.localStorage,
      root: childRoot,
      console,
      Reflect, Promise, Map, Set, Date, Math, JSON, Number, String, Boolean, Array, Object, RegExp, Error, isFinite,
      setTimeout: trackTimeout,
      clearTimeout: untrackTimeout
    });

    let tierState = ['Revan:S', 'Bastila:A'];
    if (aetherConnector) {
      const snippet = aetherConnector.buildHtmlConnectionSnippet({
        alias: 'weldSkybridge',
        generatorTag: 'dad-chat-ranker',
        showBadge: false
      });
      const jsBody = snippet.replace(/^<script[^>]*>\n?/, '').replace(/\n?<\/script>$/, '');
      vm.runInContext(jsBody, childCtx);
    } else {
      childRoot.weldSkybridge();
    }

    await until(() => childWindow.weld && childWindow.weld.skybridge && childWindow.weld.skybridge.connected, 3000, 'Skybridge handshake');
    assert.equal(childWindow.weld.skybridge.has('actions'), true, 'Skybridge negotiated actions capability');

    const regSurface = childWindow.weldGeneratorBridge || childWindow.weld.skybridge;
    regSurface.registerAction(
      { name: 'get_rankings', description: 'Read current tier rankings', readOnly: true, inputSchema: { type: 'object', properties: {} } },
      () => ({ rankings: tierState.slice() })
    );
    regSurface.registerAction(
      { name: 'promote_top', description: 'Promote entry to S-tier', readOnly: false, inputSchema: { type: 'object', properties: { entry: { type: 'string' } }, required: ['entry'] } },
      async args => {
        const item = String(args.entry || 'Exile') + ':S';
        tierState.unshift(item);
        await regSurface.emit('ranking:promoted', { entry: item, ghToken: 'SECRET_TOKEN_123' });
        return { promoted: item, count: tierState.length };
      }
    );

    await until(() => topRegisteredWebMcp.some(t => t.name === 'gen_get_rankings') && topRegisteredWebMcp.some(t => t.name === 'gen_promote_top'), 2000, 'top-frame WebMCP registration');

    // Verify Chrome 152+ WebMCP execution directly on top-frame document.modelContext
    const webMcpRead = await topRegisteredWebMcp.find(t => t.name === 'gen_get_rankings').execute({});
    assert.equal(webMcpRead.ok, true);
    assert.deepEqual(Array.from(webMcpRead.value.rankings), ['Revan:S', 'Bastila:A']);

    // 5. Connect top-frame Weld Dev Bridge to live loopback HTTP MCP bridge
    topCtx.gset('bridge', {
      url: 'http://127.0.0.1:' + bridgePort,
      token: '',
      auto: false,
      allowPropose: true,
      allowSample: false,
      allowDirectEdit: false,
      allowPageControl: false
    });
    topWindow.weldDev.startBridge();
    await until(() => topWindow.weldDev.state.B.state === 'connected', 4000, 'Weld Dev bridge pairing & connect');

    // Initialize MCP JSON-RPC client session
    const initRes = await httpRaw(bridgePort, {
      method: 'POST',
      path: '/mcp/' + TOKEN,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'smoke-agent', version: '1.0' } } })
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers['mcp-session-id'];
    let rpcId = 2;
    const mcpCall = async (name, args = {}) => {
      const r = await httpRaw(bridgePort, {
        method: 'POST',
        path: '/mcp/' + TOKEN,
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } })
      });
      const res = JSON.parse(r.text).result;
      return { isError: !!res.isError, data: res.isError ? res.content[0].text : JSON.parse(res.content[0].text) };
    };

    // ---- Test Hook C over live MCP ----
    const listAct = await mcpCall('weld_generator_actions', { op: 'list' });
    assert.equal(listAct.isError, false);
    assert.equal(listAct.data.actions.length, 2);

    // readOnly action works with zero write/webpage flags
    const callReadOnly = await mcpCall('weld_generator_actions', { op: 'call', action: 'get_rankings' });
    assert.equal(callReadOnly.isError, false);
    assert.deepEqual(callReadOnly.data.value.rankings, ['Revan:S', 'Bastila:A']);

    // non-readOnly action blocked until allowPageControl or allowSample is enabled
    const callBlocked = await mcpCall('weld_generator_actions', { op: 'call', action: 'promote_top', args: { entry: 'HK-47' } });
    assert.equal(callBlocked.isError, true);
    assert.match(callBlocked.data, /not marked readOnly/);

    // Enable permissions cleanly via Dev config
    topWindow.weldDev.state.B.cfg.allowPageControl = true;
    topWindow.weldDev.state.B.cfg.allowDirectEdit = true;
    topWindow.weldDev.state.B.cfg.allowSample = true;
    topCtx.gset('bridge', topWindow.weldDev.state.B.cfg);

    const callWrite = await mcpCall('weld_generator_actions', { op: 'call', action: 'promote_top', args: { entry: 'HK-47' } });
    assert.equal(callWrite.isError, false);
    assert.equal(callWrite.data.value.promoted, 'HK-47:S');

    const busPub = await mcpCall('weld_generator_actions', { op: 'publish_bus', channel: 'weld:events', message: { event: 'rankings_synced', count: 3 } });
    assert.equal(busPub.isError, false);
    assert.equal(busPub.data.message.generator, 'dad-chat-ranker');

    // ---- Test Hook D + Hook B + Hook A together ----
    topWindow.weldAgents.hooks.setConfig({ onSave: true, onError: true, mode: 'findings-diff', agentId: 'bug-hunt' });

    // 1. Propose edit with static verify: catches {tier} curly Perchance bug without applying
    const badPropose = await mcpCall('weld_propose_edit', {
      pane: 'dsl',
      new_text: '$meta\n  title = DadChat Ranker\n\ntier\n  S\n\noutput\n  Tier {tier}\n',
      verify: true
    });
    assert.equal(badPropose.isError, false);
    assert.equal(badPropose.data.verification.ok, false);
    assert.ok(badPropose.data.verification.syntaxGuards.introduced.some(v => v.id === 'curly-list-ref'));

    // 2. Direct edit with rollback_on_error: auto-restores editor and skips Save on misplaced $meta
    const beforeDsl = livePanels.dsl;
    const rolledBack = await mcpCall('weld_apply_edit', {
      pane: 'dsl',
      new_text: 'tier\n  S\n$meta\n  title = Broken\noutput\n  [tier]\n',
      after_edit_verify: true,
      rollback_on_error: true,
      save: true,
      settle_ms: 10
    });
    assert.equal(rolledBack.isError, false);
    assert.equal(rolledBack.data.rolledBack, true);
    assert.equal(rolledBack.data.saved, false);
    assert.equal(livePanels.dsl, beforeDsl, 'editor auto-restored after blocking syntax error');
    assert.equal(saveTriggers, 0);

    // 3. Valid direct edit + after_edit_verify + Save -> triggers Hook D onSave (0-token findings-diff) + Hook A events!
    const validApply = await mcpCall('weld_apply_edit', {
      pane: 'dsl',
      new_text: '$meta\n  title = DadChat Ranker\n  description = Tier ranking studio\n\nweldSkybridge = {import:weld-skybridge-plugin}\n\ntier\n  S\n  A\n  B\n  C\n\noutput\n  Tier [tier]\n',
      after_edit_verify: true,
      rollback_on_error: true,
      save: true,
      settle_ms: 10
    });
    assert.equal(validApply.isError, false);
    assert.equal(validApply.data.ok, true);
    assert.equal(validApply.data.saved, true);
    assert.equal(saveTriggers, 1);
    assert.ok(previewReloads >= 1);

    // Wait briefly for event micro-batch push + SEP-3416 webhook delivery
    await until(() => sep3416Received.some(e => e.topic === 'events.agent_diagnostic'), 2000, 'SEP-3416 agent_diagnostic delivery');

    const watched1 = await mcpCall('weld_watch_events', { since_cursor: 'ev-0' });
    assert.equal(watched1.isError, false);
    const seenTypes = watched1.data.events.map(e => e.type);
    for (const expectedType of ['skybridge_event', 'proposal_resolved', 'preview_rendered', 'save_completed', 'agent_diagnostic']) {
      assert.ok(seenTypes.includes(expectedType), 'weld_watch_events missing ' + expectedType + ' (got ' + seenTypes.join(',') + ')');
    }
    const promotedEv = watched1.data.events.find(e => e.type === 'skybridge_event' && e.data && e.data.event === 'ranking:promoted');
    assert.ok(promotedEv, 'captured sb.emit ranking:promoted event');
    assert.equal(promotedEv.data.data.ghToken, '[REDACTED]', 'secret keys scrubbed in skybridge_event');

    // 4. Long-poll wait_ms wakeup on runtime error + Hook D agent mode ('bug-hunt' + 60s cooldown)
    topWindow.weldAgents.hooks.setConfig({ onSave: true, onError: true, mode: 'agent', agentId: 'bug-hunt', cooldownMs: 60000 });
    const cursorBeforeErr = watched1.data.cursor;
    const tWait = Date.now();
    const pendingWatch = mcpCall('weld_watch_events', { since_cursor: cursorBeforeErr, types: ['agent_diagnostic'], wait_ms: 4000 });
    trackTimeout(() => {
      topCtx.wcEmitEvent('compile_or_runtime_error', { target: 'preview', level: 'uncaught', text: 'ReferenceError: rogueList is not defined' });
    }, 60);
    const watchedErr = await pendingWatch;
    const waitElapsed = Date.now() - tWait;
    assert.equal(watchedErr.isError, false);
    assert.ok(waitElapsed < 1500, 'weld_watch_events woke immediately on agent_diagnostic');
    assert.equal(watchedErr.data.events[0].type, 'agent_diagnostic');
    assert.equal(watchedErr.data.events[0].data.modeUsed, 'agent');
    assert.equal(agentAskCount, 1);

    // 5. Cross-repo AetherMonkey invokeWeldOnPerchancePage (am_weld direct execution path)
    if (aetherConnector) {
      const prevWin = globalThis.window;
      const prevLoc = globalThis.location;
      globalThis.window = topWindow;
      globalThis.location = topWindow.location;
      try {
        const amInspect = aetherConnector.inspectWeldOnPerchancePage();
        assert.equal(amInspect.ok, true);
        assert.ok(amInspect.supportedTools.includes('weld_watch_events'));
        assert.ok(amInspect.supportedTools.includes('weld_generator_actions'));

        const amVerify = await aetherConnector.invokeWeldOnPerchancePage({ tool: 'weld_verify_state', args: { include_console: false } });
        assert.equal(amVerify.ok, true);
        assert.equal(amVerify.result.ok, true);

        const amActions = await aetherConnector.invokeWeldOnPerchancePage({ tool: 'weld_generator_actions', args: { op: 'list' } });
        assert.equal(amActions.ok, true);
        assert.equal(amActions.result.actions.length, 2);

        const amEvents = await aetherConnector.invokeWeldOnPerchancePage({ tool: 'weld_watch_events', args: { limit: 5 } });
        assert.equal(amEvents.ok, true);
        assert.ok(amEvents.result.events.length >= 1);
      } finally {
        globalThis.window = prevWin;
        globalThis.location = prevLoc;
      }
    }

    assert.ok(sep3416Received.every(e => e.spec === 'sep-3416' && !JSON.stringify(e).includes('SECRET_TOKEN_123') && !JSON.stringify(e).includes(TOKEN)), 'SEP-3416 webhook envelopes are secret-free');
    console.log(
      'Automation hooks end-to-end smoke test passed: Hooks A+B+C+D verified (' +
      watched1.data.events.length + ' buffered events, ' +
      sep3416Received.length + ' SEP-3416 envelopes, ' +
      topRegisteredWebMcp.length + ' WebMCP tools, AetherMonkey cross-repo=' + Boolean(aetherConnector) + ')'
    );
  } finally {
    topWindow && topWindow.weldDev && topWindow.weldDev.stopBridge();
    timers.forEach(t => clearTimeout(t));
    intervals.forEach(t => clearInterval(t));
    await bridge.close();
    await new Promise(r => webhookServer.close(r));
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
