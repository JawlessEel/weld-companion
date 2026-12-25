// Tests for the Weld AI Plugin Setup CLI, REST/OpenAPI plugin endpoints, and full webpage control tools.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createBridge } = require('../bridge/weld-bridge.js');
const { runSetup, probePort } = require('../bridge/weld-plugin-setup.js');
const Dev = require('../src/dev-core.js');

function raw(port, { method = 'GET', path: p, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

(async () => {
  // 1. Verify all 25 tools exist in BRIDGE_TOOLS
  const names = Dev.BRIDGE_TOOLS.map(t => t.name);
  assert.equal(names.length, 25, 'expected 25 bridge tools');
  for (const expected of [
    'weld_apply_edit', 'weld_verify_state', 'weld_save', 'weld_page_info', 'weld_dom_query',
    'weld_dom_action', 'weld_eval', 'weld_navigate', 'weld_storage',
    'weld_console', 'weld_reload_preview', 'weld_watch_events', 'weld_generator_actions'
  ]) {
    assert.ok(names.includes(expected), 'missing tool ' + expected);
  }

  // 2. Verify /health and /plugin/<token>/* REST + OpenAPI endpoints
  const bridge = createBridge({ token: 'PLUGINSECRETTOKEN1234', toolMs: { default: 1500 }, clientTtl: 1200 });
  const { port } = await bridge.listen(0);
  const TOKEN = 'PLUGINSECRETTOKEN1234';

  const health = await raw(port, { path: '/health' });
  assert.equal(health.status, 200);
  const healthJson = JSON.parse(health.text);
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.tools, 25);
  assert.ok(!health.text.includes(TOKEN), '/health must never leak token');

  // Probe live Weld bridge
  const probed = await probePort(port);
  assert.equal(probed.state, 'weld');
  assert.equal(probed.health.tools, 25);

  // Wrong token & foreign origin checks
  assert.equal((await raw(port, { path: '/plugin/BADTOKEN/tools' })).status, 404);
  assert.equal((await raw(port, { path: '/plugin/' + TOKEN + '/tools', headers: { Origin: 'https://evil.example.com' } })).status, 403);

  // Manifest, OpenAPI, and tools discovery
  const manifestRes = await raw(port, { path: '/plugin/' + TOKEN + '/manifest.json' });
  assert.equal(manifestRes.status, 200);
  const manifest = JSON.parse(manifestRes.text);
  assert.equal(manifest.tool_count, 25);
  assert.ok(manifest.protocols.includes('rest-openapi'));
  assert.equal(manifest.tools.find(t => t.name === 'weld_dom_action').annotations.destructiveHint, true);
  assert.equal(manifest.tools.find(t => t.name === 'weld_eval').annotations.destructiveHint, true);
  assert.equal(manifest.tools.find(t => t.name === 'weld_propose_edit').annotations.destructiveHint, false);
  assert.equal(manifest.tools.find(t => t.name === 'weld_verify_state').annotations.readOnlyHint, true);
  assert.equal(manifest.tools.find(t => t.name === 'weld_verify_state').annotations.destructiveHint, false);
  assert.equal(manifest.tools.find(t => t.name === 'weld_watch_events').annotations.readOnlyHint, true);
  assert.equal(manifest.tools.find(t => t.name === 'weld_generator_actions').annotations.readOnlyHint, false);

  const openapiRes = await raw(port, { path: '/plugin/' + TOKEN + '/openapi.json' });
  assert.equal(openapiRes.status, 200);
  const openapi = JSON.parse(openapiRes.text);
  assert.equal(openapi.openapi, '3.1.0');
  assert.ok(openapi.paths['/plugin/{token}/call/weld_eval']);
  assert.ok(openapi.paths['/plugin/{token}/call/weld_apply_edit']);
  assert.ok(openapi.paths['/plugin/{token}/call/weld_verify_state']);
  assert.ok(openapi.paths['/plugin/{token}/call/weld_watch_events']);
  assert.ok(openapi.paths['/plugin/{token}/call/weld_generator_actions']);

  // REST tool call (offline status + primer + unknown tool)
  const statusCall = await raw(port, { method: 'POST', path: '/plugin/' + TOKEN + '/call/weld_status', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(statusCall.status, 200);
  assert.equal(JSON.parse(statusCall.text).ok, true);
  assert.equal(JSON.parse(statusCall.text).result.connected, false);

  const unknownCall = await raw(port, { method: 'POST', path: '/plugin/' + TOKEN + '/call/weld_nope', body: '{}' });
  assert.equal(unknownCall.status, 404);

  // REST tool call round-trip with a fake connected tab
  let running = true;
  const seen = [];
  const poller = (async () => {
    while (running) {
      const r = await raw(port, { path: '/weld/' + TOKEN + '/poll?cid=tab-1&slug=demo-gen&mode=edit&v=1.99.0&wait=1' });
      for (const cmd of JSON.parse(r.text).commands) {
        seen.push(cmd);
        await raw(port, { method: 'POST', path: '/weld/' + TOKEN + '/reply', body: JSON.stringify({ id: cmd.id, ok: true, result: { echoed: cmd.tool, args: cmd.args } }) });
      }
    }
  })();
  await new Promise(r => setTimeout(r, 80));

  const editCall = await raw(port, {
    method: 'POST',
    path: '/plugin/' + TOKEN + '/call/weld_apply_edit',
    headers: { 'Content-Type': 'application/json', 'X-Weld-Agent': 'test-ai-app' },
    body: JSON.stringify({ pane: 'dsl', new_text: 'output = hello', save: true })
  });
  assert.equal(editCall.status, 200);
  const editJson = JSON.parse(editCall.text);
  assert.equal(editJson.ok, true);
  assert.equal(editJson.result.echoed, 'weld_apply_edit');
  assert.equal(editJson.result.args._agent, 'test-ai-app');

  const evalCall = await raw(port, {
    method: 'POST',
    path: '/plugin/' + TOKEN + '/call/weld_eval',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'preview', code: '1 + 1' })
  });
  assert.equal(evalCall.status, 200);
  assert.equal(JSON.parse(evalCall.text).result.echoed, 'weld_eval');

  running = false;
  await bridge.close();
  await poller.catch(() => {});

  // 3. Verify weld-plugin-setup.js generates token-free configs in a temp dir
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weld-plugin-setup-'));
  try {
    const cfgFile = path.join(tmp, '.weld-bridge.json');
    const outDir = path.join(tmp, 'generated-configs');
    const res = await runSetup({ configFile: cfgFile, outDir, rootDir: path.resolve(__dirname, '..'), port: 18766 });
    assert.equal(res.ok, true);
    assert.equal(res.port, 18766);
    assert.equal(res.toolCount, 25);
    const savedCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.match(savedCfg.token, /^[0-9a-f]{48}$/);
    for (const fname of ['mcp-stdio.json', 'codex-config.toml', 'claude-code-command.txt', 'plugin-manifest.json', 'openapi-plugin.json', 'mac-launchd.plist', 'windows-scheduled-task.ps1']) {
      const content = fs.readFileSync(path.join(outDir, fname), 'utf8');
      assert.ok(content.length > 20, fname + ' should be non-empty');
      assert.ok(!content.includes(savedCfg.token), fname + ' must never embed the secret bridge token');
    }
    const winTask = fs.readFileSync(path.join(outDir, 'windows-scheduled-task.ps1'), 'utf8');
    assert.ok(winTask.includes('conhost.exe') && winTask.includes('--headless'), 'windows-scheduled-task.ps1 must wrap node in conhost.exe --headless');
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(outDir, 'mcp-stdio.json'), 'utf8'));
    assert.ok(mcpCfg.mcpServers.weld.args[0].endsWith('weld-mcp-stdio.js'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('Plugin setup, REST/OpenAPI bridge endpoints, and 25-tool contract tests passed');
})().catch(err => {
  console.error(err);
  process.exit(1);
});
