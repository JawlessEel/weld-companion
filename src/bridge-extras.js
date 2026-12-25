/* Skybridge extra capabilities (download, clipboard, notify, tokens): pure validation and sizing.
   The anchor does the side effects; nothing here touches the page, network or storage. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeldBridgeExtras = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';
  const LIMITS = Object.freeze({
    downloadChars: 5 * 1024 * 1024,
    clipboardChars: 1024 * 1024,
    notifyChars: 200,
    tokenInputChars: 2 * 1024 * 1024,
    filename: 120,
    actionName: 64,
    actionDesc: 300,
    actionMaxPerGen: 32,
    actionPayloadChars: 32768,
    emitName: 64,
    emitPayloadChars: 16384
  });
  const MIMES = Object.freeze({ txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', html: 'text/html', htm: 'text/html', xml: 'text/xml', css: 'text/css', js: 'text/javascript', pjs: 'text/plain', log: 'text/plain' });
  const BLOCKED_EXT = /\.(exe|bat|cmd|com|msi|scr|ps1|vbs|jar|app|dmg|sh|pkg|apk|lnk|reg|dll)$/i;
  const ACTION_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
  const EMIT_NAME_RE = /^[a-z][a-z0-9_:.-]{0,63}$/;
  const SECRET_KEY_RE = /token|secret|apikey|api_key|ghToken|bridge|password|credential|sb:perm/i;
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

  // Strip paths, control characters and trailing dots; keep it short. Always returns a usable name.
  function sanitizeFilename(name) {
    let n = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/]+/g, '-').replace(/[<>:"|?*]/g, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').replace(/[. ]+$/, '');
    if (n.length > LIMITS.filename) { const dot = n.lastIndexOf('.'), ext = dot > 0 ? n.slice(dot).slice(0, 12) : ''; n = n.slice(0, LIMITS.filename - ext.length) + ext; }
    return n || 'download.txt';
  }
  // { filename, text, mime? } -> { ok, filename, mime, text } | { ok:false, reason }
  function checkDownload(p) {
    if (!isObj(p)) return { ok: false, reason: 'bad-request' };
    if (typeof p.text !== 'string') return { ok: false, reason: 'text-required' };
    if (p.text.length > LIMITS.downloadChars) return { ok: false, reason: 'too-large' };
    const filename = sanitizeFilename(p.filename);
    if (BLOCKED_EXT.test(filename)) return { ok: false, reason: 'blocked-type' };
    const ext = (filename.match(/\.([a-z0-9]+)$/i) || [])[1];
    const byExt = ext ? MIMES[ext.toLowerCase()] : null;
    if (ext && !byExt) return { ok: false, reason: 'unsupported-type' };
    let mime = byExt || 'text/plain';
    if (typeof p.mime === 'string' && p.mime) {
      const want = p.mime.split(';')[0].trim().toLowerCase();
      if (Object.keys(MIMES).every(k => MIMES[k] !== want)) return { ok: false, reason: 'unsupported-type' };
      mime = want;
    }
    return { ok: true, filename: ext ? filename : filename + '.txt', mime, text: p.text };
  }
  function checkClipboard(p) {
    if (!isObj(p) || typeof p.text !== 'string' || !p.text) return { ok: false, reason: 'text-required' };
    if (p.text.length > LIMITS.clipboardChars) return { ok: false, reason: 'too-large' };
    return { ok: true, text: p.text };
  }
  // One short line for the host page toast.
  function checkNotify(p) {
    if (!isObj(p) || typeof p.text !== 'string') return { ok: false, reason: 'text-required' };
    const text = p.text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.notifyChars);
    if (!text) return { ok: false, reason: 'text-required' };
    const ms = Math.max(1500, Math.min(8000, Number(p.ms) || 3000));
    return { ok: true, text, ms };
  }
  // Fixed-window limiter per key, so a looping generator cannot flood the page with toasts or downloads.
  function rateLimiter(max, windowMs) {
    const hits = new Map();
    return { allow(key, now) {
      now = now == null ? Date.now() : now;
      const list = (hits.get(key) || []).filter(t => now - t < windowMs);
      if (list.length >= max) { hits.set(key, list); return false; }
      list.push(now); hits.set(key, list); return true;
    } };
  }
  // Rough, local estimate (characters / 3, deliberately conservative). No model or network involved.
  function estimateTokens(p) {
    const text = isObj(p) ? p.text : p;
    if (typeof text !== 'string') return { ok: false, reason: 'text-required' };
    if (text.length > LIMITS.tokenInputChars) return { ok: false, reason: 'too-large' };
    const words = (text.trim().match(/\S+/g) || []).length;
    return { ok: true, value: { tokens: Math.ceil(text.length / 3), chars: text.length, words, method: 'estimate-chars-div-3' } };
  }

  function scrubBridgePayload(val, depth) {
    depth = depth || 0;
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t === 'boolean') return val;
    if (t === 'number') return Number.isFinite(val) ? val : null;
    if (t === 'string') return val.length > LIMITS.actionPayloadChars ? val.slice(0, LIMITS.actionPayloadChars) : val;
    if (t === 'function' || t === 'symbol') return undefined;
    if (depth > 5) return '[MaxDepth]';
    if (Array.isArray(val)) return val.slice(0, 100).map(x => scrubBridgePayload(x, depth + 1));
    if (t === 'object') {
      const out = {}, keys = Object.keys(val).slice(0, 80);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (SECRET_KEY_RE.test(k)) out[k] = '[REDACTED]';
        else {
          const v = scrubBridgePayload(val[k], depth + 1);
          if (v !== undefined) out[k] = v;
        }
      }
      return out;
    }
    return String(val);
  }

  function checkActionSpec(p) {
    if (!isObj(p)) return { ok: false, reason: 'bad-action-spec' };
    const name = String(p.name || '').trim();
    if (!ACTION_NAME_RE.test(name)) return { ok: false, reason: 'bad-action-name' };
    const description = String(p.description == null ? '' : p.description).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.actionDesc);
    const rawSchema = isObj(p.inputSchema) ? p.inputSchema : null;
    const props = rawSchema && isObj(rawSchema.properties) ? scrubBridgePayload(rawSchema.properties, 0) : {};
    const req = rawSchema && Array.isArray(rawSchema.required) ? rawSchema.required.filter(x => typeof x === 'string' && x.length <= 64).slice(0, 32) : undefined;
    const inputSchema = Object.assign({ type: 'object', properties: props }, req && req.length ? { required: req } : {});
    return {
      ok: true,
      action: {
        name,
        description: description || ('Invoke generator action "' + name + '".'),
        readOnly: !!p.readOnly,
        inputSchema
      }
    };
  }

  function checkActionCall(p) {
    if (!isObj(p)) return { ok: false, reason: 'bad-request' };
    const action = String(p.action || p.name || '').trim();
    if (!ACTION_NAME_RE.test(action)) return { ok: false, reason: 'bad-action-name' };
    const rawArgs = p.args === undefined ? {} : p.args;
    if (!isObj(rawArgs)) return { ok: false, reason: 'args-must-be-object' };
    let rawLen = 0;
    try { rawLen = JSON.stringify(rawArgs).length; } catch (e) { return { ok: false, reason: 'bad-json' }; }
    if (rawLen > LIMITS.actionPayloadChars) return { ok: false, reason: 'too-large' };
    return { ok: true, action, args: scrubBridgePayload(rawArgs, 0) };
  }

  function checkEmitEvent(p) {
    if (!isObj(p)) return { ok: false, reason: 'bad-request' };
    const event = String(p.event || p.name || '').trim();
    if (!EMIT_NAME_RE.test(event)) return { ok: false, reason: 'bad-event-name' };
    const rawData = p.data === undefined ? null : p.data;
    let rawLen = 0;
    try { rawLen = JSON.stringify(rawData).length; } catch (e) { return { ok: false, reason: 'bad-json' }; }
    if (rawLen > LIMITS.emitPayloadChars) return { ok: false, reason: 'too-large' };
    return { ok: true, event, data: scrubBridgePayload(rawData, 0) };
  }

  return {
    LIMITS, MIMES, sanitizeFilename, checkDownload, checkClipboard, checkNotify, rateLimiter, estimateTokens,
    scrubBridgePayload, checkActionSpec, checkActionCall, checkEmitEvent
  };
});
