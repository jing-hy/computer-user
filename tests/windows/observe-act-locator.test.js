import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Issue #9: src/observe.ps1 action=act did
//   `Parse-Locator ([string]$p.locator)['hwnd']`
// In PowerShell argument mode the ['hwnd'] is treated as an extra argument, so
// the whole hashtable came back and the next line blew up converting it to
// [int64]. Every control-level action (invoke / set_value / focus / select)
// failed with "Cannot convert ... Hashtable ... to type System.Int64".
const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '../../src');
const observeScript = path.join(srcDir, 'observe.ps1');

// A function call followed by an index, e.g. `Fn ($x)['k']`.
// Safe forms are `$local['k']`, `(Fn ($x))['k']`, or assigning first.
const ARGUMENT_MODE_INDEX = /[A-Za-z][\w-]*\s+\([^()]*\)\s*\[/;

test('issue #9 regression: no .ps1 indexes a function call in argument mode', () => {
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.ps1'));
  assert.ok(files.includes('observe.ps1'), 'observe.ps1 must exist');
  const hits = [];
  for (const file of files) {
    const lines = readFileSync(path.join(srcDir, file), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      const code = line.replace(/#.*$/, '');
      if (ARGUMENT_MODE_INDEX.test(code)) hits.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, [], 'index the result of a call only after assigning/bracketing it');
});

function runObserve(payload) {
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', observeScript, '-Json', b64],
    { encoding: 'utf8', timeout: 120000 },
  );
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function lastJson(out) {
  const line = (out || '').split(/\r?\n/).pop() || '';
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

test('issue #9 regression: action=act reaches the pattern call on a live control', (t) => {
  if (process.platform !== 'win32') return t.skip('windows only');
  const listed = lastJson(runObserve({ action: 'windows' }).out);
  if (!listed || !listed.ok || !Array.isArray(listed.windows) || listed.windows.length === 0) {
    return t.skip('no windows listed in this session');
  }
  // Pick a window that exposes a Pane: Pane rarely implements SelectionItemPattern,
  // so kind=select stays side-effect free while still resolving locator -> hwnd ->
  // foreground fence -> GetCurrentPattern.
  let probe = null;
  for (const win of listed.windows.slice(0, 6)) {
    const handle = Number(win.handle);
    if (!Number.isSafeInteger(handle) || handle <= 0) continue;
    const snap = lastJson(runObserve({ action: 'snapshot', handle, maxDepth: 6, maxNodes: 120 }).out);
    if (!snap || !snap.ok) continue;
    const pane = (snap.elements || []).find((el) => el.role === 'Pane');
    if (pane) {
      probe = { handle, locator: pane.id };
      break;
    }
  }
  if (!probe || typeof probe.locator !== 'string') return t.skip('no Pane control reachable in this session');

  const res = lastJson(runObserve({ action: 'act', kind: 'select', locator: probe.locator, requireForeground: false }).out);
  assert.ok(res, 'act must print one JSON line');
  const text = JSON.stringify(res);
  assert.ok(!/Hashtable/.test(text), `act must not fail converting a hashtable: ${text}`);
  assert.ok(!/Int64/.test(text), `act must not fail converting to Int64: ${text}`);
  assert.ok(!/target not found/.test(text), `a fresh snapshot locator must still resolve: ${text}`);
  assert.equal(typeof res.ok, 'boolean', `act must report ok: ${text}`);
});
