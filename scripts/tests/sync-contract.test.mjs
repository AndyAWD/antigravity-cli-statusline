import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasBOM } from '../../skills/agy-cli-statusline/scripts/lib/core/fs-utils.mjs';
import { ALL_STANDARD_METRIC_IDS, NERD_FONT_MAP, SUPPORTED_LOCALES } from '../../skills/agy-cli-statusline/scripts/lib/metrics/registry.mjs';
import {
  getStaticMetricTextLabels,
  resolveChipShortTitle,
  resolveMetricStyleTextLabel
} from '../../src/app/edit-labels.js';
import {
  buildRightColumnGroups,
  buildRightColumnSlots,
  buildStripRows,
  isDashboardSnapshot,
  listEqual,
  moveBlockAcrossLayout,
  moveBlockInRows,
  moveRowInRows,
  rowsEqual
} from '../../src/app/drag-rows.js';
import { APP_UI_STRINGS } from '../../src/app/i18n.js';
import { NF_ICON_SPECS, NF_SVG_NS, createNfSvgElement } from '../../src/app/nf-icons.js';
import { computeSrcAppSha256 } from '../build-app.mjs';
import { StatuslineMcpHandler } from '../mcp/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('src/app/i18n.js covers all SUPPORTED_LOCALES with identical key sets', () => {
  const baseKeys = Object.keys(APP_UI_STRINGS.us).sort();
  const requiredNewKeys = [
    'barSuffix',
    'editingBadge',
    'editGuide',
    'undo',
    'styleTextShort',
    'styleNf',
    'styleNfShort',
    'styleSwitchToNf',
    'dropRowHere',
    'autoUpdateHooksHint',
    'autoUpdateHooksHintNoPrev',
    'savedBothAndHooksToast',
    'rightColTitle',
    'rightColEmptyHint',
    'clearRightCol',
    'rightColSpacer',
    'rightFullWidthNote',
    'rightUnavailableNote',
    'addRightSpacer',
    'inRightColBadge'
  ];
  const removedLegacyKeys = [
    'moveUp', 'moveDown', 'moveLeft', 'moveRight', 'doneEdit', 'deployHooksCheck',
    'rightAlignLabel', 'rightAlignColumn', 'rightAlignRight', 'rightColLabel',
    'addRightCol', 'dropNewRightCol', 'dropBetweenRightCols', 'dropRightColHere',
    'dragRightColTip', 'mergeLeftCol', 'removeRightCol', 'rightColCountSummary'
  ];
  for (const locale of SUPPORTED_LOCALES) {
    assert.ok(APP_UI_STRINGS[locale], `APP_UI_STRINGS missing locale: ${locale}`);
    assert.deepEqual(
      Object.keys(APP_UI_STRINGS[locale]).sort(),
      baseKeys,
      `APP_UI_STRINGS.${locale} key mismatch`
    );
    for (const k of requiredNewKeys) {
      assert.equal(typeof APP_UI_STRINGS[locale][k], 'string', `APP_UI_STRINGS.${locale}.${k} missing`);
      assert.ok(APP_UI_STRINGS[locale][k].length > 0, `APP_UI_STRINGS.${locale}.${k} empty`);
    }
    assert.match(APP_UI_STRINGS[locale].importPlaceholder, /,\s*r,\s*e4/);
    assert.doesNotMatch(APP_UI_STRINGS[locale].importPlaceholder, /,\s*n,\s*r\b/i, 'importPlaceholder must not leave a trailing n right before r');
    assert.match(APP_UI_STRINGS[locale].importPlaceholder, /nf/i);
    for (const k of removedLegacyKeys) {
      assert.equal(k in APP_UI_STRINGS[locale], false, `APP_UI_STRINGS.${locale}.${k} should be removed`);
    }
  }
});

test('scripts/mcp/statusline-app.html is up-to-date, BOM-free, self-contained, and under 1 MiB', () => {
  const htmlPath = path.join(ROOT, 'scripts', 'mcp', 'statusline-app.html');
  assert.equal(fs.existsSync(htmlPath), true, 'statusline-app.html must exist (run npm run build:app)');
  const buf = fs.readFileSync(htmlPath);
  assert.equal(hasBOM(buf), false, 'statusline-app.html must not contain UTF-8 BOM');
  assert.equal(buf.length < 1024 * 1024, true, 'statusline-app.html must be under 1 MiB');

  const html = buf.toString('utf8');
  assert.equal(/<script[^>]+src=/i.test(html), false, 'statusline-app.html must not contain external script src');
  assert.equal(/<link[^>]+href=/i.test(html), false, 'statusline-app.html must not contain external link href');
  assert.equal(/[←↑↓]/.test(html), false, 'statusline-app.html must not contain legacy arrow button glyphs');
  assert.equal(html.includes('.strip-flow-clip'), true, 'statusline-app.html must wrap strip items in .strip-flow-clip');
  assert.equal(html.includes('.strip-item::before'), true, 'statusline-app.html must render strip separators via .strip-item::before');
  assert.equal(html.includes('.strip-item-content'), true, 'statusline-app.html must keep each metric label and value inside .strip-item-content');
  assert.equal(html.includes('pinnedConversationId'), true, 'statusline-app.html must support auto-follow vs pinned conversation mode');
  assert.equal(html.includes('deployHooksCheck'), false, 'statusline-app.html must not contain legacy manual deployHooksCheck checkbox');
  assert.equal(html.includes('is-nf-style'), true, 'statusline-app.html must include .is-nf-style CSS/class support');
  assert.equal(html.includes('nf-glyph'), true, 'statusline-app.html must include .nf-glyph span wrapper for Nerd Font PUA glyphs');
  assert.equal(html.includes('nf-svg'), true, 'statusline-app.html must include .nf-svg inline SVG vector styling');
  assert.equal(html.includes(NF_SVG_NS), true, 'statusline-app.html must embed inline SVG namespace for Nerd Font icons');
  assert.equal(html.includes('styleNfShort'), true, 'statusline-app.html must include styleNfShort button text');
  assert.equal(html.includes('style-seg-btn-text'), true, 'statusline-app.html must include .style-seg-btn-text CSS/class');
  assert.equal(html.includes('style-seg-btn-emoji'), true, 'statusline-app.html must include .style-seg-btn-emoji CSS/class');
  assert.equal(html.includes('style-seg-btn-nf'), true, 'statusline-app.html must include .style-seg-btn-nf CSS/class');
  assert.equal(html.includes('chip-title-text'), true, 'statusline-app.html must include .chip-title-text class');
  assert.equal(html.includes('drawer-item-text'), true, 'statusline-app.html must include .drawer-item-text class');

  const mainJs = fs.readFileSync(path.join(ROOT, 'src', 'app', 'main.js'), 'utf8');
  assert.equal(mainJs.includes('buildDualIconContent'), true, 'main.js must use buildDualIconContent for dual-icon labels');
  assert.equal(mainJs.includes('buildStyleSegElement'), true, 'main.js must use buildStyleSegElement for style switcher buttons');
  assert.equal(mainJs.includes('resolveMetricStyleTextLabel'), true, 'main.js must use resolveMetricStyleTextLabel for text style button labels');
  assert.equal(mainJs.includes('getDashboardArgs'), true, 'main.js must route dashboard calls through getDashboardArgs()');
  assert.equal(/callToolSafe\('statusline_dashboard',\s*\{[^}]*snap\.session\?\.conversationId/.test(mainJs), false, 'main.js must use getDashboardArgs() instead of hardcoding snap.session?.conversationId on refresh');
  assert.equal(/import\s*\{[^}]*\bformatResetTime\b[^}]*\}\s*from\s*['"][^'"]*time-format\.mjs['"]/.test(mainJs), true, 'main.js must import formatResetTime from shared time-format.mjs');
  assert.equal(/\bfunction\s+formatLiveCountdown\b/.test(mainJs), false, 'main.js must not reimplement duplicate formatLiveCountdown logic');
  assert.equal(/\bfunction\s+computeDraftOrderExpressions\b/.test(mainJs), false, 'main.js must use shared formatOrderExpressions instead of duplicate computeDraftOrderExpressions');
  assert.equal(/getPercentageTier/.test(mainJs), true, 'main.js must use shared getPercentageTier from ansi.mjs');
  assert.equal(mainJs.includes('breakdownOpen'), true, 'main.js must persist token breakdown details open state across refreshes');
  assert.equal(mainJs.includes('advDetailsOpen'), true, 'main.js must persist advanced drawer details open state across re-renders');
  assert.equal(mainJs.includes("saveConfigAction('save-lang')"), true, 'main.js language selector must use save-lang instead of save-panel');
  assert.equal(mainJs.includes("state.editLabelStyle = 'text'"), true, 'main.js order import must reset state.editLabelStyle to text');
  assert.equal(html.includes('breakdownOpen'), true, 'statusline-app.html must include breakdownOpen state');
  assert.equal(html.includes('save-lang'), true, 'statusline-app.html must include save-lang action');
  assert.equal(html.includes('.strip-grid'), true, 'statusline-app.html must include .strip-grid two-column CSS');
  assert.equal(html.includes('.edit-workspace-split'), true, 'statusline-app.html must include .edit-workspace-split side-by-side editor CSS');
  assert.equal(html.includes('.edit-right-col-box'), true, 'statusline-app.html must include .edit-right-col-box editor CSS');
  assert.equal(html.includes('.edit-right-chips'), true, 'statusline-app.html must include .edit-right-chips vertical column CSS');
  assert.equal(html.includes('.monitor-cards-right.is-right-only'), true, 'statusline-app.html must include right-only card layout CSS');
  assert.doesNotMatch(html, /\b(?:editRightAlign|editRightCols|is-right-flush)\b/);

  const m = html.match(/<!--\s*source-sha256:\s*([a-f0-9]{64})\s*-->/i);
  assert.ok(m, 'statusline-app.html must embed source-sha256 comment');
  const actualHash = computeSrcAppSha256(path.join(ROOT, 'src', 'app'));
  assert.equal(m[1], actualHash, 'statusline-app.html is stale; run npm run build:app');

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const verMatch = html.match(/<!--\s*app-version:\s*([^\s]+)\s*-->/i);
  assert.ok(verMatch, 'statusline-app.html must embed app-version comment');
  assert.equal(verMatch[1], pkg.version);
});

test('plugin.json, mcp_config.json, hooks.json, serverInfo.version, and assets/logo.svg satisfy structural invariants', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'antigravity-cli-statusline');
  assert.equal(pluginJson.displayName, 'Statusline');
  assert.equal(pluginJson.version, pkg.version);
  assert.equal(fs.existsSync(path.join(ROOT, pluginJson.logo)), true);

  const handler = new StatuslineMcpHandler();
  const initRes = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {} } });
  assert.equal(initRes.result.serverInfo.version, pkg.version);

  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks.json'), 'utf8'));
  const group = hooksJson['statusline-session-tracker'];
  assert.ok(group.SessionStart && group.PreInvocation && group.PostInvocation && group.Stop);
  for (const eventName of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
    const cmd = group[eventName][0].command;
    assert.equal(cmd.includes(`record-session.mjs ${eventName}`), true);
    assert.equal(cmd.includes(`run-hook.cmd ${eventName}`), true);
    assert.equal(cmd.includes(`run-hook.sh ${eventName}`), true);
  }

  const runHookShPath = path.join(ROOT, 'scripts', 'hooks', 'run-hook.sh');
  const runHookCmdPath = path.join(ROOT, 'scripts', 'hooks', 'run-hook.cmd');
  assert.equal(fs.existsSync(runHookShPath), true);
  assert.equal(fs.existsSync(runHookCmdPath), true);
  const runHookShBuf = fs.readFileSync(runHookShPath);
  assert.equal(hasBOM(runHookShBuf), false);
  assert.equal(runHookShBuf.toString('utf8').includes('\r'), false, 'run-hook.sh must use LF only');
  const runHookCmdBuf = fs.readFileSync(runHookCmdPath);
  assert.equal(hasBOM(runHookCmdBuf), false);
  const runHookCmdStr = runHookCmdBuf.toString('utf8');
  assert.equal(/[^\r]\n/.test(runHookCmdStr), false, 'run-hook.cmd must use CRLF only');

  const mcpJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpJson.mcpServers.statusline.command, 'node');
});

test('moveBlockInRows handles same-row left/right reordering, cross-row moves, between-rows, new-row, and drawer dedup', () => {
  const base = [
    ['a', 'b', 'c'],
    ['d']
  ];

  // 同列左往右拖至目標前/後
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'a', rowIdx: 0, colIdx: 0 }, { kind: 'chip', rowIdx: 0, colIdx: 2, position: 'before' }),
    [['b', 'a', 'c'], ['d']]
  );
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'a', rowIdx: 0, colIdx: 0 }, { kind: 'chip', rowIdx: 0, colIdx: 2, position: 'after' }),
    [['b', 'c', 'a'], ['d']]
  );

  // 同列右往左拖至目標前/後
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'c', rowIdx: 0, colIdx: 2 }, { kind: 'chip', rowIdx: 0, colIdx: 0, position: 'before' }),
    [['c', 'a', 'b'], ['d']]
  );
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'c', rowIdx: 0, colIdx: 2 }, { kind: 'chip', rowIdx: 0, colIdx: 0, position: 'after' }),
    [['a', 'c', 'b'], ['d']]
  );

  // 拖回原地自身前/後皆應維持不變 (no-op)
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'b', rowIdx: 0, colIdx: 1 }, { kind: 'chip', rowIdx: 0, colIdx: 1, position: 'before' }),
    base
  );
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'b', rowIdx: 0, colIdx: 1 }, { kind: 'chip', rowIdx: 0, colIdx: 1, position: 'after' }),
    base
  );

  // 跨列拖曳且原列變空時應自動收除空列
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'd', rowIdx: 1, colIdx: 0 }, { kind: 'chip', rowIdx: 0, colIdx: 1, position: 'before' }),
    [['a', 'd', 'b', 'c']]
  );

  // 拖曳至兩列之間建立新列（包含原列清空時索引偏移處理）
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'd', rowIdx: 1, colIdx: 0 }, { kind: 'between-rows', rowIdx: 0 }),
    [['d'], ['a', 'b', 'c']]
  );
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'b', rowIdx: 0, colIdx: 1 }, { kind: 'between-rows', rowIdx: 1 }),
    [['a', 'c'], ['b'], ['d']]
  );

  // 拖曳至最底建立新列 (new-row)
  assert.deepEqual(
    moveBlockInRows(base, { from: 'row', id: 'a', rowIdx: 0, colIdx: 0 }, { kind: 'new-row' }),
    [['b', 'c'], ['d'], ['a']]
  );

  // 從抽屜拖入全新指標與已存在指標（搬移不重複）
  assert.deepEqual(
    moveBlockInRows(base, { from: 'drawer', id: 'e' }, { kind: 'chip', rowIdx: 1, colIdx: 0, position: 'after' }),
    [['a', 'b', 'c'], ['d', 'e']]
  );
  assert.deepEqual(
    moveBlockInRows(base, { from: 'drawer', id: 'd' }, { kind: 'row', rowIdx: 0 }),
    [['a', 'b', 'c', 'd']]
  );
  // 確保不會改變原陣列參考
  assert.deepEqual(base, [['a', 'b', 'c'], ['d']]);
});

test('moveRowInRows reorders rows cleanly up, to bottom, and handles no-op', () => {
  const rows = [['r0'], ['r1'], ['r2']];

  // 下移至最底
  assert.deepEqual(moveRowInRows(rows, 0, 3), [['r1'], ['r2'], ['r0']]);
  // 下移一格（插至 r1 與 r2 之間）
  assert.deepEqual(moveRowInRows(rows, 0, 2), [['r1'], ['r0'], ['r2']]);
  // 上移至頂端
  assert.deepEqual(moveRowInRows(rows, 2, 0), [['r2'], ['r0'], ['r1']]);
  // 原地不移動 (no-op)
  assert.deepEqual(moveRowInRows(rows, 1, 1), rows);
  assert.deepEqual(moveRowInRows(rows, 1, 2), rows);
  assert.deepEqual(rows, [['r0'], ['r1'], ['r2']]);
});

test('rowsEqual compares 2D row arrays accurately', () => {
  assert.equal(rowsEqual([['a', 'b'], ['c']], [['a', 'b'], ['c']]), true);
  assert.equal(rowsEqual([[]], [[]]), true);
  assert.equal(rowsEqual([['a', 'b'], ['c']], [['b', 'a'], ['c']]), false);
  assert.equal(rowsEqual([['a', 'b'], ['c']], [['a', 'b'], ['c'], []]), false);
  assert.equal(rowsEqual([['a']], [['a', 'b']]), false);
  assert.equal(rowsEqual(null, [['a']]), false);
});

test('isDashboardSnapshot distinguishes full snapshots from save-panel / save-both responses', () => {
  const saveResponse = {
    ok: true,
    action: 'save-panel',
    layout: { lang: 'zh-tw', items: ['model-name'] },
    orderExpressions: {},
    cliSyncResult: null
  };
  assert.equal(isDashboardSnapshot(saveResponse), false);
  assert.equal(isDashboardSnapshot({ ok: true, action: 'save-both', layout: { lang: 'us', items: [] } }), false);
  assert.equal(isDashboardSnapshot(null), false);

  const fullSnapshot = {
    layout: { lang: 'zh-tw', items: ['model-name'] },
    registry: { supportedLocales: ['zh-tw', 'zh-cn', 'us', 'jp'], metrics: [] },
    renderedItems: { text: {}, emoji: {} }
  };
  assert.equal(isDashboardSnapshot(fullSnapshot), true);
});

test('src/app/nf-icons.js covers all 35 unique NERD_FONT_MAP glyphs and builds valid inline SVGs', () => {
  const uniqueGlyphs = Array.from(new Set(Object.values(NERD_FONT_MAP)));
  assert.equal(uniqueGlyphs.length, 35);

  const mockDoc = {
    createElementNS(ns, tag) {
      const attrs = {};
      const children = [];
      return {
        ns,
        tag,
        attrs,
        children,
        setAttribute(k, v) { attrs[k] = v; },
        appendChild(child) { children.push(child); }
      };
    }
  };

  for (const glyph of uniqueGlyphs) {
    assert.ok(Array.isArray(NF_ICON_SPECS[glyph]) && NF_ICON_SPECS[glyph].length > 0, `Missing NF_ICON_SPECS for U+${glyph.codePointAt(0).toString(16)}`);
    const svg = createNfSvgElement(glyph, mockDoc);
    assert.ok(svg, `createNfSvgElement returned null for U+${glyph.codePointAt(0).toString(16)}`);
    assert.equal(svg.ns, NF_SVG_NS);
    assert.equal(svg.tag, 'svg');
    assert.equal(svg.attrs.class, 'nf-glyph nf-svg');
    assert.equal(svg.attrs.viewBox, '0 0 24 24');
    assert.ok(svg.children.length > 0);
  }
  assert.equal(createNfSvgElement('X', mockDoc), null);
});

test('buildRightColumnGroups and moveBlockAcrossLayout handle cross-side drag, reordering, spacers, and dedup', () => {
  const pairs = [
    { val: 'quota', bar: 'quota-bar', merged: 'quota+bar' },
    { val: 'cache-hit-total', bar: 'cache-hit-total-bar', merged: 'cache-hit-total+bar' }
  ];
  const grouped = buildRightColumnGroups(
    ['pending-input', 'n', 'quota', 'quota-bar', 'cache-hit-total', 'cache-hit-total-bar', 'n'],
    { 'pending-input': 'emoji', quota: 'emoji', 'quota-bar': 'emoji', 'cache-hit-total': 'nf', 'cache-hit-total-bar': 'nf' },
    'text',
    pairs
  );
  assert.equal(grouped.length, 4);
  assert.equal(grouped[0].key, 'pending-input');
  assert.equal(grouped[1], null);
  assert.equal(grouped[2].key, 'quota+bar');
  assert.equal(grouped[3].key, 'cache-hit-total+bar');
  assert.equal(grouped[3].style, 'nf');
  assert.deepEqual(buildRightColumnGroups(['n', 'n'], {}, 'text', pairs), []);
  assert.equal(listEqual(['a', 'b'], ['a', 'b']), true);
  assert.equal(listEqual(['a', 'b'], ['b', 'a']), false);

  const rows = [['model-name', 'git-branch'], ['memory-usage']];
  const right = ['pending-input', 'background-tasks'];

  // Left row -> right column end (collapses emptied row)
  const res1 = moveBlockAcrossLayout(
    rows,
    right,
    { from: 'row', id: 'memory-usage', rowIdx: 1, colIdx: 0 },
    { kind: 'right-col' }
  );
  assert.deepEqual(res1.rows, [['model-name', 'git-branch']]);
  assert.deepEqual(res1.rightItems, ['pending-input', 'background-tasks', 'memory-usage']);

  // Right column -> reorder before index 0
  const res2 = moveBlockAcrossLayout(
    res1.rows,
    res1.rightItems,
    { from: 'right', id: 'memory-usage', rightIdx: 2 },
    { kind: 'right-chip', rightIdx: 0, position: 'before' }
  );
  assert.deepEqual(res2.rightItems, ['memory-usage', 'pending-input', 'background-tasks']);

  // Right column -> back into left row before git-branch
  const res3 = moveBlockAcrossLayout(
    res2.rows,
    res2.rightItems,
    { from: 'right', id: 'pending-input', rightIdx: 1 },
    { kind: 'chip', rowIdx: 0, colIdx: 1, position: 'before' }
  );
  assert.deepEqual(res3.rows, [['model-name', 'pending-input', 'git-branch']]);
  assert.deepEqual(res3.rightItems, ['memory-usage', 'background-tasks']);

  // Drawer -> right column deduplicates across left & right
  const res4 = moveBlockAcrossLayout(
    res3.rows,
    res3.rightItems,
    { from: 'drawer', id: 'git-branch' },
    { kind: 'right-chip', rightIdx: 0, position: 'after' }
  );
  assert.deepEqual(res4.rows, [['model-name', 'pending-input']]);
  assert.deepEqual(res4.rightItems, ['memory-usage', 'git-branch', 'background-tasks']);

  // Spacer 'n' cannot be dragged into left row, can reorder in right column
  const resSpacerNoop = moveBlockAcrossLayout(
    [['model-name']],
    ['n', 'pending-input'],
    { from: 'right', id: 'n', rightIdx: 0 },
    { kind: 'row', rowIdx: 0 }
  );
  assert.deepEqual(resSpacerNoop.rows, [['model-name']]);
  assert.deepEqual(resSpacerNoop.rightItems, ['n', 'pending-input']);

  const resSpacerMove = moveBlockAcrossLayout(
    [['model-name']],
    ['n', 'pending-input'],
    { from: 'right', id: 'n', rightIdx: 0 },
    { kind: 'right-chip', rightIdx: 1, position: 'after' }
  );
  assert.deepEqual(resSpacerMove.rightItems, ['pending-input', 'n']);
});

test('right editor slot numbers share a row only for adjacent value and bar with matching styles (including nf & cache-hit-total)', () => {
  const pairs = [
    { val: 'quota', bar: 'quota-bar', merged: 'quota+bar' },
    { val: 'cache-hit-total', bar: 'cache-hit-total-bar', merged: 'cache-hit-total+bar' }
  ];
  const rightItems = ['quota', 'quota-bar', 'n', 'cache-hit-total', 'cache-hit-total-bar', 'n'];
  const values = makeRenderedItems({
    quota: 'Quota: 65%', 'quota-bar': '[#####    ]', 'quota+bar': 'Quota: 65% [#####    ]',
    'cache-hit-total': 'Total Cache Hit: 70.0%', 'cache-hit-total-bar': '[#######   ]',
    'cache-hit-total+bar': 'Total Cache Hit: 70.0% [#######   ]'
  });
  const renderedItems = { text: values, emoji: values, nf: values };
  const numbers = (...args) => buildRightColumnSlots(...args, pairs, renderedItems).map(({ number }) => number);
  assert.deepEqual(numbers(rightItems, { 'cache-hit-total': 'nf', 'cache-hit-total-bar': 'nf' }, 'text'), [1, 1, 2, 3, 3, 4]);
  assert.deepEqual(numbers(rightItems, { 'quota-bar': 'emoji', 'cache-hit-total': 'nf', 'cache-hit-total-bar': 'emoji' }, 'text'), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(numbers(['quota-bar', 'n', 'quota'], {}, 'emoji'), [1, 2, 3]);
});

test('editor right slots exclude full-width and unavailable values without moving their editable chips', () => {
  const pairs = [{ val: 'quota', bar: 'quota-bar', merged: 'quota+bar' }];
  const rightItems = [
    'plugin-update', 'conversation-title', 'tool-confirmation', 'pending-input',
    'n', 'quota', 'quota-bar', 'n', 'background-tasks'
  ];
  const renderedItems = { text: makeRenderedItems({
    'plugin-update': 'Update available\nagy plugin install test-fixture',
    'tool-confirmation': '',
    'pending-input': 'Pending: 2',
    'quota+bar': 'Quota: 65% [#####    ]',
    'background-tasks': 'Tasks: 1'
  }) };
  const slots = buildRightColumnSlots(rightItems, {}, 'text', pairs, renderedItems);
  assert.deepEqual(slots.map(({ kind, number, pairedWithNext }) => [kind, number, pairedWithNext]), [
    ['full', null, false], ['unavailable', null, false], ['unavailable', null, false],
    ['cell', 1, false], ['spacer', 2, false], ['cell', 3, true], ['cell', 3, false],
    ['spacer', 4, false], ['cell', 5, false]
  ]);
  const plan = buildStripRows({ rightItems, adjacentPairs: pairs, renderedItems });
  assert.deepEqual(stripRowKeys(plan), [
    ['paired', [], 'pending-input'], ['paired', [], 'quota+bar'],
    ['paired', [], 'background-tasks'], ['full', ['plugin-update'], null]
  ]);
});

test('strip pure-right display has no synthetic leading spacer and right multiline has no paired row', () => {
  const snapshot = {
    items: [],
    rightItems: ['plugin-update', 'pending-input'],
    renderedItems: { text: makeRenderedItems({
      'plugin-update': 'Update available\nagy plugin install test-fixture',
      'pending-input': 'Pending: 2'
    }) }
  };
  const plan = buildStripRows(snapshot);
  assert.equal(plan.hasRightColumn, true);
  assert.deepEqual(stripRowKeys(plan), [
    ['paired', [], 'pending-input'],
    ['full', ['plugin-update'], null]
  ]);
  assert.match(plan.rows[1].left[0].itemData.plainText, /\nagy plugin install/);
  assert.deepEqual(stripRowKeys(buildStripRows({
    ...snapshot, rightItems: ['plugin-update']
  })), [['full', ['plugin-update'], null]]);
});

test('strip separates multiline blocks and left spacers without advancing the right slot, and preserves nf style', () => {
  const pairs = [{ val: 'cache-hit-total', bar: 'cache-hit-total-bar', merged: 'cache-hit-total+bar' }];
  const plan = buildStripRows({
    items: ['plugin-update', 'model-name', 'n', 'n', 'git-branch', 'n', 'memory-usage'],
    rightItems: ['cache-hit-total', 'cache-hit-total-bar', 'n', 'background-tasks', 'conversation-title'],
    itemStyles: { 'model-name': 'nf', 'cache-hit-total': 'nf', 'cache-hit-total-bar': 'nf' },
    adjacentPairs: pairs,
    renderedItems: {
      text: makeRenderedItems({
        'plugin-update': 'Update available\nagy plugin install test-fixture',
        'git-branch': 'Git: test',
        'memory-usage': 'Mem: 60 MB',
        'background-tasks': 'Tasks: 0',
        'conversation-title': 'Title\nsecond line'
      }),
      nf: makeRenderedItems({
        'model-name': '\uEE0D  Model-nf',
        'cache-hit-total+bar': '\uF080  70.0% [#######   ]'
      })
    }
  });
  assert.deepEqual(stripRowKeys(plan), [
    ['full', ['plugin-update'], null],
    ['paired', ['model-name'], 'cache-hit-total+bar'],
    ['spacer', [], null],
    ['full', ['git-branch'], null],
    ['paired', ['memory-usage'], 'background-tasks'],
    ['full', ['conversation-title'], null]
  ]);
  assert.equal(plan.rows[1].left[0].group.style, 'nf');
  assert.equal(plan.rows[1].right.group.style, 'nf');
});

test('strip trims leading and trailing left spacers to match CLI rendering', () => {
  const renderedItems = {
    text: makeRenderedItems({
      'model-name': 'Model: G',
      'pending-input': 'Pending: 2',
      'background-tasks': 'Tasks: 1'
    })
  };
  assert.deepEqual(
    stripRowKeys(buildStripRows({ items: ['n'], rightItems: ['pending-input'], renderedItems })),
    [['paired', [], 'pending-input']]
  );
  assert.deepEqual(
    stripRowKeys(buildStripRows({ items: ['model-name', 'n'], rightItems: ['pending-input', 'background-tasks'], renderedItems })),
    [
      ['paired', ['model-name'], 'pending-input'],
      ['paired', [], 'background-tasks']
    ]
  );
  assert.deepEqual(
    stripRowKeys(buildStripRows({ items: ['n', 'model-name', 'n'], rightItems: ['pending-input'], renderedItems })),
    [['paired', ['model-name'], 'pending-input']]
  );
});

test('src/app/edit-labels.js resolves localized short labels across all 41 metrics, locale switches, and empty plugin-update', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const labels = getStaticMetricTextLabels(locale);
    for (const id of ALL_STANDARD_METRIC_IDS) {
      assert.equal(typeof labels[id], 'string', `[${locale}] missing static short label for ${id}`);
      assert.ok(labels[id].length > 0, `[${locale}] empty static short label for ${id}`);
      assert.equal(labels[id].includes(':'), false, `[${locale}] static short label must not include colon for ${id}`);
    }
  }

  // Empty plugin-update (up-to-date) must still return concise localized short label
  const emptyUpdateRendered = { text: { 'plugin-update': { plainText: '', label: '' } } };
  assert.equal(resolveMetricStyleTextLabel('plugin-update', { editLang: 'zh-tw', snapLang: 'zh-tw', renderedItems: emptyUpdateRendered }), '更新提醒');
  assert.equal(resolveMetricStyleTextLabel('plugin-update', { editLang: 'us', snapLang: 'us', renderedItems: emptyUpdateRendered }), 'Update');
  assert.equal(resolveMetricStyleTextLabel('plugin-update', { editLang: 'jp', snapLang: 'jp', renderedItems: emptyUpdateRendered }), '更新通知');
  assert.equal(resolveChipShortTitle('plugin-update', { editLang: 'zh-tw', snapLang: 'zh-tw', renderedItems: emptyUpdateRendered }), '更新提醒');

  // Unsaved locale switch (editLang !== snapLang) must use target locale short labels instead of long descriptions
  const zhRendered = { text: { 'model-name': { label: '模型' }, 'quota-bar': { label: '五小時可用' } } };
  assert.equal(
    resolveMetricStyleTextLabel('model-name', { editLang: 'us', snapLang: 'zh-tw', renderedItems: zhRendered, shortTitle: 'Current AI model name' }),
    'Model'
  );
  assert.equal(
    resolveChipShortTitle('quota-bar', { editLang: 'us', snapLang: 'zh-tw', renderedItems: zhRendered, isBarMetric: true, barSuffix: 'Bar' }),
    '5-hr Available Bar'
  );

  // Same locale with live dynamic label (e.g. active-model role) must prefer renderedInfo.label
  const liveRoleRendered = { text: { 'active-model': { label: '規劃者' } } };
  assert.equal(
    resolveMetricStyleTextLabel('active-model', { editLang: 'zh-tw', snapLang: 'zh-tw', renderedItems: liveRoleRendered }),
    '規劃者'
  );
});

function makeRenderedItems(byId) {
  return Object.fromEntries(Object.entries(byId).map(([id, plainText]) => [id, {
    plainText,
    segments: [{ text: plainText }]
  }]));
}

function stripRowKeys(plan) {
  return plan.rows.map(({ kind, left = [], right }) => [
    kind,
    left.map(({ group }) => group.key),
    right?.group.key || null
  ]);
}
