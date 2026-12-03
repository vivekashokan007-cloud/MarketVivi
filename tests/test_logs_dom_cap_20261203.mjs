import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const logViewerSource = readFileSync(new URL('../log-viewer.js', import.meta.url), 'utf8');

test('LogViewer caps rendered DOM entries at 120 and clears DOM on unmount while keeping Share export complete', () => {
  const elements = new Map();
  const makeEl = (id, active = true) => {
    const cls = new Set(active ? ['active'] : []);
    return {
      id,
      innerHTML: '',
      textContent: '',
      classList: {
        contains: (c) => cls.has(c),
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c)
      },
      querySelector: () => null,
      addEventListener: () => {}
    };
  };
  for (const id of ['tab-logs', 'lvList', 'lvCount', 'lvModeBadge', 'lvLive']) {
    elements.set(id, makeEl(id, true));
  }
  const allEntries = Array.from({ length: 600 }, (_, i) => ({
    ts: 1700000000000 + i * 1000,
    level: 'I',
    tag: 'TestTag',
    msg: `message ${i}`
  }));
  const requests = [];
  const ctx = {
    window: {},
    document: {
      readyState: 'complete',
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      createElement: () => ({ id: '', textContent: '', style: {} }),
      addEventListener: () => {}
    },
    NativeBridge: {
      getLogBuffer: (arg) => { requests.push(arg); return JSON.stringify(allEntries); },
      getLogCaptureMode: () => 'LOGCAT'
    },
    setTimeout, clearTimeout, setInterval, clearInterval, Date, JSON, String, Math
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(logViewerSource, ctx);

  ctx.LogViewer.render(allEntries);
  const renderedCount = (elements.get('lvList').innerHTML.match(/class="lv-entry /g) || []).length;
  assert.equal(renderedCount, 120);
  assert.match(elements.get('lvList').innerHTML, /480 older entries hidden/);
  ctx.LogViewer.refresh();
  assert.equal(JSON.parse(requests.at(-1)).limit, 120);
  const snapshot = ctx.LogViewer.buildExportSnapshot();
  assert.equal(requests.at(-1), null);
  assert.equal(snapshot.entries.length, 600);

  ctx.LogViewer.unmount();
  assert.equal((elements.get('lvList').innerHTML.match(/class="lv-entry /g) || []).length, 0);
});
