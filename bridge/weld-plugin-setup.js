#!/usr/bin/env node
/* Weld Companion AI Plugin Setup CLI.
 *
 * Generates token-free MCP stdio configs, REST/OpenAPI 3.1 plugin manifests, and
 * macOS LaunchAgent templates in bridge/generated-configs/ (git-ignored) so any AI app
 * (Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity, Cursor, VS Code Copilot,
 * LM Studio, Open WebUI, Hermes, or custom REST agents) can plug into Weld Companion.
 *
 * Never prints or writes the bridge secret token into tracked files or stdout.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const Dev = require('../src/dev-core.js');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(__dirname, '.weld-bridge.json');
const OUT_DIR = path.join(__dirname, 'generated-configs');

function probePort(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1200 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode === 200 && data && data.ok && typeof data.bridge === 'string') {
            return resolve({ state: 'weld', health: data });
          }
        } catch (e) {}
        resolve({ state: 'occupied' });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ state: 'occupied' }); });
    req.on('error', err => {
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'ENOENT')) {
        const srv = net.createServer();
        srv.once('error', () => resolve({ state: 'occupied' }));
        srv.once('listening', () => srv.close(() => resolve({ state: 'free' })));
        srv.listen(port, '127.0.0.1');
      } else {
        resolve({ state: 'occupied' });
      }
    });
  });
}

async function pickPort(preferred) {
  const start = Number.isInteger(preferred) && preferred > 0 && preferred < 65536 ? preferred : 8765;
  for (let p = start; p < start + 25; p++) {
    const res = await probePort(p);
    if (res.state === 'weld' || res.state === 'free') return { port: p, state: res.state, health: res.health || null };
  }
  return { port: start, state: 'occupied', health: null };
}

function loadOrCreateConfig(configFile, chosenPort, rotate) {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) {}
  let changed = false;
  if (!cfg.token || rotate) { cfg.token = crypto.randomBytes(24).toString('hex'); changed = true; }
  if (chosenPort && cfg.port !== chosenPort) { cfg.port = chosenPort; changed = true; }
  if (!cfg.port) { cfg.port = 8765; changed = true; }
  if (changed) fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  return cfg;
}

function buildGeneratedArtifacts({ rootDir, nodePath, port }) {
  const stdioScript = path.join(rootDir, 'bridge', 'weld-mcp-stdio.js');
  const bridgeScript = path.join(rootDir, 'bridge', 'weld-bridge.js');
  const tools = Dev.BRIDGE_TOOLS.map(t => ({
    name: t.name,
    description: t.description,
    readOnly: !!t.readOnly,
    destructive: !!t.destructive,
    inputSchema: t.inputSchema
  }));

  const mcpStdio = {
    mcpServers: {
      weld: {
        command: nodePath,
        args: [stdioScript]
      }
    }
  };

  const codexToml = [
    '# Add to ~/.codex/config.toml (token-free local stdio adapter)',
    '[mcp_servers.weld]',
    'command = ' + JSON.stringify(nodePath),
    'args = [' + JSON.stringify(stdioScript) + ']',
    ''
  ].join('\n');

  const claudeCodeCmd = [
    '# Register Weld Companion in Claude Code (token-free stdio adapter)',
    'claude mcp add --scope user weld -- ' + JSON.stringify(nodePath) + ' ' + JSON.stringify(stdioScript),
    ''
  ].join('\n');

  const pluginManifest = {
    schema_version: '1.0',
    name_for_human: 'Weld Companion AI Plugin',
    name_for_model: 'weld_companion',
    description_for_human: 'Read, edit, save, and control live Perchance webpages through Weld Companion.',
    bridge_url: 'http://127.0.0.1:' + port,
    health_url: 'http://127.0.0.1:' + port + '/health',
    protocols: {
      mcp_stdio: { command: nodePath, args: [stdioScript] },
      mcp_http: { url_template: 'http://127.0.0.1:' + port + '/mcp/<WELD_TOKEN>' },
      rest_openapi: {
        manifest_url_template: 'http://127.0.0.1:' + port + '/plugin/<WELD_TOKEN>/manifest.json',
        openapi_url_template: 'http://127.0.0.1:' + port + '/plugin/<WELD_TOKEN>/openapi.json',
        call_url_template: 'http://127.0.0.1:' + port + '/plugin/<WELD_TOKEN>/call/<TOOL_NAME>'
      }
    },
    tool_count: tools.length,
    tools
  };

  const openapiPaths = {};
  for (const t of tools) {
    openapiPaths['/plugin/{token}/call/' + t.name] = {
      post: {
        operationId: t.name,
        summary: t.name.replace(/^weld_/, '').replace(/_/g, ' '),
        description: t.description,
        parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: false, content: { 'application/json': { schema: t.inputSchema } } },
        responses: { '200': { description: 'Tool execution result' } }
      }
    };
  }
  const openapiSpec = {
    openapi: '3.1.0',
    info: { title: 'Weld Companion AI Plugin API', version: '1.1.0' },
    servers: [{ url: 'http://127.0.0.1:' + port }],
    paths: openapiPaths
  };

  const macLaunchdPlist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key><string>com.weld.bridge</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>' + nodePath + '</string>',
    '    <string>' + bridgeScript + '</string>',
    '  </array>',
    '  <key>WorkingDirectory</key><string>' + rootDir + '</string>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '  <key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>65536</integer></dict>',
    '  <key>HardResourceLimits</key><dict><key>NumberOfFiles</key><integer>65536</integer></dict>',
    '  <key>StandardOutPath</key><string>/tmp/weld-bridge.log</string>',
    '  <key>StandardErrorPath</key><string>/tmp/weld-bridge.log</string>',
    '</dict>',
    '</plist>',
    ''
  ].join('\n');

  const windowsScheduledTaskPs1 = [
    "$ErrorActionPreference = 'Stop'",
    "$taskName = 'WeldCompanionBridge'",
    "$conhostExe = 'C:\\WINDOWS\\System32\\conhost.exe'",
    "$nodeExe = '" + String(nodePath).replace(/'/g, "''") + "'",
    "$scriptPath = '" + String(bridgeScript).replace(/'/g, "''") + "'",
    "$action = New-ScheduledTaskAction -Execute $conhostExe -Argument ('--headless \"' + $nodeExe + '\" \"' + $scriptPath + '\"') -WorkingDirectory '" + String(rootDir).replace(/'/g, "''") + "'",
    "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -Hidden",
    "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null",
    "Start-ScheduledTask -TaskName $taskName",
    ""
  ].join('\r\n');

  return {
    'mcp-stdio.json': JSON.stringify(mcpStdio, null, 2) + '\n',
    'codex-config.toml': codexToml,
    'claude-code-command.txt': claudeCodeCmd,
    'plugin-manifest.json': JSON.stringify(pluginManifest, null, 2) + '\n',
    'openapi-plugin.json': JSON.stringify(openapiSpec, null, 2) + '\n',
    'mac-launchd.plist': macLaunchdPlist,
    'windows-scheduled-task.ps1': windowsScheduledTaskPs1
  };
}

async function runSetup(options) {
  options = options || {};
  const configFile = options.configFile || CONFIG_FILE;
  const outDir = options.outDir || OUT_DIR;
  const rootDir = options.rootDir || ROOT;
  const nodePath = options.nodePath || process.execPath;

  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) {}
  const requestedPort = options.port || existing.port || 8765;

  if (options.checkOnly) {
    const status = await probePort(requestedPort);
    return { ok: status.state === 'weld', port: requestedPort, state: status.state, health: status.health || null };
  }

  const picked = options.port ? { port: options.port, ...(await probePort(options.port)) } : await pickPort(requestedPort);
  loadOrCreateConfig(configFile, picked.port, !!options.rotateToken);
  const files = buildGeneratedArtifacts({ rootDir, nodePath, port: picked.port });
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [name, content] of Object.entries(files)) {
    const dest = path.join(outDir, name);
    fs.writeFileSync(dest, content, { mode: 0o600 });
    written.push(dest);
  }
  return {
    ok: true,
    port: picked.port,
    portChanged: picked.port !== requestedPort,
    requestedPort,
    bridgeState: picked.state,
    health: picked.health || null,
    toolCount: Dev.BRIDGE_TOOLS.length,
    outDir,
    written
  };
}

async function main() {
  const args = process.argv.slice(2);
  const pi = args.indexOf('--port');
  const port = pi !== -1 && args[pi + 1] ? parseInt(args[pi + 1], 10) : null;
  const checkOnly = args.includes('--check');
  const rotateToken = args.includes('--rotate-token');
  const asJson = args.includes('--json');

  const res = await runSetup({ port, checkOnly, rotateToken });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
    if (checkOnly && !res.ok) process.exitCode = 1;
    return;
  }
  if (checkOnly) {
    if (res.ok) {
      console.log('Weld bridge is running on loopback port ' + res.port + ' (v' + res.health.bridge + ', tabs: ' + res.health.tabs + ', tools: ' + res.health.tools + ').');
    } else {
      console.log('Weld bridge is not running on loopback port ' + res.port + ' (port state: ' + res.state + '). Start it with: npm run bridge');
      process.exitCode = 1;
    }
    return;
  }
  console.log('Weld Companion AI Plugin setup complete.');
  console.log('  Loopback port:  ' + res.port + (res.portChanged ? ' (port ' + res.requestedPort + ' was in use by another process)' : ''));
  console.log('  Bridge status:  ' + res.bridgeState);
  console.log('  Available tools: ' + res.toolCount + ' (read, analyze, propose/direct edit, save, DOM query/action, JS eval, storage, console, navigate)');
  console.log('  Generated files: ' + res.outDir);
  for (const f of res.written) console.log('    - ' + path.basename(f));
  console.log('');
  console.log('Next steps:');
  console.log('  1. Start the bridge: npm run bridge');
  console.log('  2. In Perchance, open Weld -> Dev -> Agent bridge -> set Bridge URL to http://127.0.0.1:' + res.port + ' -> press Connect.');
  console.log('  3. Enable "Let agents edit & save directly" and/or "Let agents control the webpage" in Weld -> Dev -> Agent bridge.');
  console.log('  4. Plug bridge/generated-configs/mcp-stdio.json (or openapi-plugin.json) into your AI app.');
}

if (require.main === module) {
  main().catch(err => {
    console.error('Plugin setup failed: ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
  });
}

module.exports = { probePort, pickPort, buildGeneratedArtifacts, runSetup };
