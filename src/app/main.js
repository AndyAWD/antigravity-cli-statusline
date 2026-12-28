import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';
import { formatResetTime } from '../../skills/agy-cli-statusline/scripts/lib/collectors/time-format.mjs';
import { formatOrderExpressions } from '../../skills/agy-cli-statusline/scripts/lib/metrics/layout-utils.mjs';
import { ANSI_HEX_PALETTE, getPercentageTier } from '../../skills/agy-cli-statusline/scripts/lib/renderers/ansi.mjs';
import {
  buildRightColumnSlots,
  buildStripRows,
  groupRowWithAdjacentMerges,
  isDashboardSnapshot,
  itemsToRows,
  listEqual,
  moveBlockAcrossLayout,
  moveRowInRows,
  resolveRenderedRightCells,
  rowsEqual,
  rowsToItems
} from './drag-rows.js';
import { resolveChipShortTitle, resolveMetricStyleTextLabel } from './edit-labels.js';
import { getUiStrings } from './i18n.js';
import { createNfSvgElement } from './nf-icons.js';

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '2.2.0';
const app = new App({ name: 'Statusline', version: APP_VERSION }, {});
const MAX_UNDO_HISTORY = 30;

const state = {
  snapshot: null,
  pinnedConversationId: '',
  tab: 'monitor', // 'monitor' | 'prefs'
  editMode: false,
  editRows: [],
  editRightItems: [],
  editItemStyles: {},
  editLabelStyle: 'text',
  editTimeFormat: 'smart',
  editBarLength: 10,
  editLang: 'zh-tw',
  editHistory: [],
  suppressNextClick: false,
  searchQuery: '',
  inFlight: false,
  refreshTimer: null,
  countdownTimer: null,
  dragState: null,
  toastTimer: null,
  breakdownOpen: false,
  advDetailsOpen: false,
  lastContextByConv: new Map()
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  let hasDeferredValue = false;
  let deferredValue;
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'value') {
      hasDeferredValue = true;
      deferredValue = v;
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    if (typeof child === 'string') node.appendChild(document.createTextNode(child));
    else node.appendChild(child);
  }
  if (hasDeferredValue) {
    node.value = deferredValue;
  }
  return node;
}

function showToast(msg) {
  const old = document.getElementById('toast-box');
  if (old) old.remove();
  if (state.toastTimer) clearTimeout(state.toastTimer);
  const box = el('div', { id: 'toast-box', className: 'toast', textContent: msg });
  document.body.appendChild(box);
  state.toastTimer = setTimeout(() => box.remove(), 2600);
}

async function copyTextWithFallback(text, t) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(t.copied);
      return;
    }
  } catch (_) {}
  try {
    const ta = el('textarea', { value: text });
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) {
      showToast(t.copied);
      return;
    }
  } catch (_) {}
  const old = document.getElementById('copy-fallback-box');
  if (old) old.remove();
  const fallbackInput = el('input', {
    className: 'input-ctrl',
    value: text,
    readonly: 'readonly',
    style: 'width:100%;'
  });
  const bar = el('div', { id: 'copy-fallback-box', className: 'copy-fallback-bar' }, [
    el('div', { className: 'edit-row-header' }, [
      el('span', { textContent: t.copyFallbackHint }),
      el('button', {
        className: 'btn btn-sm',
        textContent: t.close,
        onClick: () => bar.remove()
      })
    ]),
    fallbackInput
  ]);
  document.body.appendChild(bar);
  fallbackInput.focus();
  fallbackInput.select();
}

const TIER_CSS_VARS = {
  blue: 'var(--tier-blue)',
  green: 'var(--tier-green)',
  yellow: 'var(--tier-yellow)',
  red: 'var(--tier-red)'
};

const HEX_TO_THEME_VAR = {
  [ANSI_HEX_PALETTE.white]: 'var(--fg-1)',
  [ANSI_HEX_PALETTE.blue]: 'var(--tier-blue-fg)',
  [ANSI_HEX_PALETTE.green]: 'var(--tier-green-fg)',
  [ANSI_HEX_PALETTE.yellow]: 'var(--tier-yellow-fg)',
  [ANSI_HEX_PALETTE.red]: 'var(--tier-red-fg)',
  [ANSI_HEX_PALETTE.gray]: 'var(--fg-3)'
};

function getTierColor(pct) {
  return TIER_CSS_VARS[getPercentageTier(pct)];
}

function mapAnsiColorToThemeVar(hexColor) {
  if (!hexColor) return '';
  return HEX_TO_THEME_VAR[String(hexColor).toLowerCase()] || hexColor;
}

function getCountdownIsoForKey(key, snap) {
  if (!snap?.quotas) return '';
  if (key === 'quota-reset-countdown') return snap.quotas.shortTerm?.resetTime || '';
  if (key === 'quota-weekly-countdown') return snap.quotas.weekly?.resetTime || '';
  return '';
}

const NF_PUA_SPLIT_RE = /([\uE000-\uF8FF]+)/g;
const NF_PUA_TEST_RE = /[\uE000-\uF8FF]/;
const NF_PUA_EXACT_RE = /^[\uE000-\uF8FF]+$/;

function renderColoredSegments(segments = [], countdownIso = '', isNfStyle = false) {
  const frag = document.createDocumentFragment();
  let lastNonEmptySpan = null;
  let pendingCollapseAfterNf = false;
  for (const seg of segments) {
    const span = el('span');
    if (isNfStyle && typeof seg.text === 'string' && NF_PUA_TEST_RE.test(seg.text)) {
      for (let chunk of seg.text.split(NF_PUA_SPLIT_RE)) {
        if (!chunk) continue;
        if (NF_PUA_EXACT_RE.test(chunk)) {
          for (const ch of chunk) {
            const svg = createNfSvgElement(ch);
            if (svg) {
              span.appendChild(svg);
            } else {
              span.appendChild(el('span', { className: 'nf-glyph', textContent: ch }));
            }
          }
          pendingCollapseAfterNf = true;
        } else {
          if (pendingCollapseAfterNf) {
            if (chunk.startsWith('  ')) chunk = chunk.slice(1);
            pendingCollapseAfterNf = false;
          }
          span.appendChild(document.createTextNode(chunk));
        }
      }
    } else {
      let txt = typeof seg.text === 'string' ? seg.text : '';
      if (isNfStyle && pendingCollapseAfterNf && txt.length > 0) {
        if (txt.startsWith('  ')) txt = txt.slice(1);
        pendingCollapseAfterNf = false;
      }
      span.textContent = txt;
    }
    const mappedColor = mapAnsiColorToThemeVar(seg.color);
    if (mappedColor) span.style.color = mappedColor;
    if (seg.bold) span.style.fontWeight = '700';
    if (seg.text && seg.text.trim() && !(isNfStyle && NF_PUA_EXACT_RE.test(seg.text.trim()))) {
      lastNonEmptySpan = span;
    }
    frag.appendChild(span);
  }
  if (countdownIso && lastNonEmptySpan) {
    lastNonEmptySpan.setAttribute('data-countdown-iso', countdownIso);
    const syncedText = formatResetTime(countdownIso);
    if (syncedText) lastNonEmptySpan.textContent = syncedText;
  }
  return frag;
}

function buildDualIconContent(emoji, nfGlyph, text, textClassName) {
  const frag = document.createDocumentFragment();
  if (emoji) {
    frag.appendChild(el('span', {
      className: 'dual-icon-emoji',
      'aria-hidden': 'true',
      textContent: emoji
    }));
  }
  if (nfGlyph) {
    const svg = createNfSvgElement(nfGlyph);
    if (svg) {
      frag.appendChild(svg);
    } else {
      frag.appendChild(el('span', {
        className: 'nf-glyph',
        'aria-hidden': 'true',
        textContent: nfGlyph
      }));
    }
  }
  frag.appendChild(el('span', {
    className: textClassName,
    textContent: text
  }));
  return frag;
}

function buildStyleSegElement({ id, effectiveStyle, textBtnLabel, emoji, nfGlyph, t }) {
  const resolvedTextLabel = textBtnLabel || t.styleTextShort;
  const resolvedEmoji = emoji || '😊';
  const nfIcon = nfGlyph ? createNfSvgElement(nfGlyph) : null;

  return el('span', { className: 'style-seg' }, [
    el('button', {
      className: `style-seg-btn style-seg-btn-text ${effectiveStyle === 'text' ? 'is-active' : ''}`,
      title: `${t.styleSwitchToText} (${resolvedTextLabel})`,
      'aria-label': t.styleSwitchToText,
      onClick: () => {
        if (effectiveStyle === 'text') return;
        pushEditUndoSnapshot();
        state.editItemStyles[id] = 'text';
        render();
      }
    }, [
      el('span', { className: 'style-seg-text-inner', textContent: resolvedTextLabel })
    ]),
    el('button', {
      className: `style-seg-btn style-seg-btn-emoji ${effectiveStyle === 'emoji' ? 'is-active' : ''}`,
      textContent: resolvedEmoji,
      title: `${t.styleSwitchToEmoji} (${resolvedEmoji})`,
      'aria-label': t.styleSwitchToEmoji,
      onClick: () => {
        if (effectiveStyle === 'emoji') return;
        pushEditUndoSnapshot();
        state.editItemStyles[id] = 'emoji';
        render();
      }
    }),
    el('button', {
      className: `style-seg-btn style-seg-btn-nf ${effectiveStyle === 'nf' ? 'is-active' : ''}`,
      title: t.styleSwitchToNf,
      'aria-label': t.styleSwitchToNf,
      onClick: () => {
        if (effectiveStyle === 'nf') return;
        pushEditUndoSnapshot();
        state.editItemStyles[id] = 'nf';
        render();
      }
    }, [
      nfIcon || el('span', { textContent: t.styleNfShort })
    ])
  ]);
}

function cloneEditSnapshot() {
  return {
    editRows: state.editRows.map(r => [...r]),
    editRightItems: [...state.editRightItems],
    editItemStyles: { ...state.editItemStyles },
    editLabelStyle: state.editLabelStyle,
    editLang: state.editLang
  };
}

function pushEditUndoSnapshot() {
  state.editHistory.push(cloneEditSnapshot());
  if (state.editHistory.length > MAX_UNDO_HISTORY) {
    state.editHistory.shift();
  }
}

function undoEdit() {
  if (!state.editMode || state.editHistory.length === 0) return;
  const prev = state.editHistory.pop();
  state.editRows = prev.editRows;
  state.editRightItems = Array.isArray(prev.editRightItems) ? [...prev.editRightItems] : [];
  state.editItemStyles = prev.editItemStyles;
  state.editLabelStyle = prev.editLabelStyle;
  if (prev.editLang) state.editLang = prev.editLang;
  render();
}

function syncEditDraftFromSnapshot(snap) {
  state.editRows = itemsToRows(snap.layout.items);
  state.editRightItems = Array.isArray(snap.layout.rightItems) ? [...snap.layout.rightItems] : [];
  state.editItemStyles = { ...(snap.layout.itemStyles || {}) };
  state.editLabelStyle = snap.layout.labelStyle || 'text';
  state.editTimeFormat = snap.layout.timeFormat || 'smart';
  state.editBarLength = snap.layout.barLength || 10;
  state.editLang = snap.layout.lang || 'zh-tw';
  state.editHistory = [];
}

const MAX_REMEMBERED_CONTEXTS = 20;

function hasPositiveUsageSnapshot(u) {
  if (!u || typeof u !== 'object') return false;
  return (
    (Number(u.inputTokens || 0) || 0) +
    (Number(u.outputTokens || 0) || 0) +
    (Number(u.thinkingOutputTokens || 0) || 0) +
    (Number(u.responseOutputTokens || 0) || 0) +
    (Number(u.cacheReadTokens || 0) || 0) +
    (Number(u.cacheCreationTokens || 0) || 0)
  ) > 0;
}

function applyIncomingSnapshot(snap) {
  state.snapshot = snap;
  const convId = snap?.session?.conversationId || '';
  const ctx = snap?.context;
  if (!convId || !ctx || typeof ctx !== 'object') return;

  const incomingBreakdown = Array.isArray(ctx.tokenBreakdown) ? ctx.tokenBreakdown : [];
  const incomingUsage = hasPositiveUsageSnapshot(ctx.usage) ? ctx.usage : null;
  if (incomingBreakdown.length === 0 && !incomingUsage) return;

  const prev = state.lastContextByConv.get(convId) || null;
  state.lastContextByConv.delete(convId);
  state.lastContextByConv.set(convId, {
    tokenBreakdown: incomingBreakdown.length > 0 ? incomingBreakdown : (prev?.tokenBreakdown || []),
    usage: incomingUsage || prev?.usage || null,
    totalInput: Number(ctx.totalInput || 0) || prev?.totalInput || 0,
    effectiveCeiling: Number(ctx.effectiveCeiling || 0) || prev?.effectiveCeiling || 0,
    cacheHitRate: typeof ctx.cacheHitRate === 'number' ? ctx.cacheHitRate : (prev?.cacheHitRate ?? null),
    cacheHitTotalRate: typeof ctx.cacheHitTotalRate === 'number' ? ctx.cacheHitTotalRate : (prev?.cacheHitTotalRate ?? null)
  });
  if (state.lastContextByConv.size > MAX_REMEMBERED_CONTEXTS) {
    const oldestKey = state.lastContextByConv.keys().next().value;
    if (oldestKey) state.lastContextByConv.delete(oldestKey);
  }
}

async function callToolSafe(name, args) {
  if (state.inFlight && name === 'statusline_dashboard' && !args?.forceRefresh) return null;
  if (name === 'statusline_dashboard') state.inFlight = true;
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.isError) {
      const t = getUiStrings(state.editMode ? state.editLang : (state.snapshot?.layout?.lang || 'zh-tw'));
      const errMsg = res.content?.[0]?.text || t.saveErrorToast;
      showToast(errMsg);
      return null;
    }
    if (name === 'statusline_dashboard' && isDashboardSnapshot(res?.structuredContent)) {
      applyIncomingSnapshot(res.structuredContent);
      if (!state.editMode) syncEditDraftFromSnapshot(state.snapshot);
      render();
    }
    return res;
  } catch (err) {
    showToast(err?.message || 'Tool call failed');
    return null;
  } finally {
    if (name === 'statusline_dashboard') state.inFlight = false;
  }
}

async function saveConfigAction(action, extra = {}) {
  const snap = state.snapshot;
  if (!snap?.uiSessionToken) return null;
  const layout = {
    lang: state.editLang,
    items: rowsToItems(state.editRows),
    rightItems: state.editRightItems,
    itemStyles: state.editItemStyles,
    labelStyle: state.editLabelStyle,
    timeFormat: state.editTimeFormat,
    barLength: state.editBarLength
  };
  return callToolSafe('statusline_save_config', {
    uiSessionToken: snap.uiSessionToken,
    action,
    layout,
    panelPrefs: snap.panelPrefs,
    workspacePath: snap.session?.projectPath || '',
    ...extra
  });
}

function getDashboardArgs(extra = {}) {
  return state.pinnedConversationId
    ? { conversationId: state.pinnedConversationId, ...extra }
    : { ...extra };
}

function scheduleAutoRefresh() {
  if (state.refreshTimer) clearInterval(state.refreshTimer);
  const sec = state.snapshot?.panelPrefs?.autoRefreshSec || 0;
  if (sec > 0) {
    state.refreshTimer = setInterval(() => {
      if (document.hidden || state.editMode || state.inFlight) return;
      void callToolSafe('statusline_dashboard', getDashboardArgs());
    }, sec * 1000);
  }
}

function clearDropVisuals() {
  document.querySelectorAll('.drop-active, .drop-before, .drop-after').forEach((n) => {
    n.classList.remove('drop-active', 'drop-before', 'drop-after');
  });
}

function startDrag(ev, payload) {
  if (ev.button !== 0) return;

  const captureEl = ev.currentTarget;
  const pointerId = ev.pointerId;
  const startX = ev.clientX;
  const startY = ev.clientY;
  let lastClientX = startX;
  let lastClientY = startY;
  let draggingStarted = false;
  let ghost = null;
  let currentDropTarget = null;
  let scrollRafId = null;
  const containerEl = document.querySelector('.rows-container');

  const isEffectiveBlockDrop = (candidate) => {
    const next = moveBlockAcrossLayout(state.editRows, state.editRightItems, payload, candidate);
    return !rowsEqual(next.rows, state.editRows) || !listEqual(next.rightItems, state.editRightItems);
  };

  const updateHitTarget = (clientX, clientY) => {
    clearDropVisuals();
    currentDropTarget = null;

    const hit = document.elementFromPoint(clientX, clientY);
    if (!hit) return;

    if (payload.dragKind === 'block') {
      const rightChipEl = hit.closest('[data-drop-kind="right-chip"]');
      if (rightChipEl) {
        if (payload.sourceEl && rightChipEl === payload.sourceEl) return;
        const rightIdx = parseInt(rightChipEl.getAttribute('data-right-idx') || '0', 10);
        const rect = rightChipEl.getBoundingClientRect();
        const position = clientY < (rect.top + rect.height / 2) ? 'before' : 'after';
        const candidate = { kind: 'right-chip', rightIdx, position };
        if (isEffectiveBlockDrop(candidate)) {
          rightChipEl.classList.add(position === 'before' ? 'drop-before' : 'drop-after');
          currentDropTarget = candidate;
        }
        return;
      }

      const rightColEl = hit.closest('[data-drop-kind="right-col"]');
      if (rightColEl) {
        const candidate = { kind: 'right-col' };
        if (isEffectiveBlockDrop(candidate)) {
          rightColEl.classList.add('drop-active');
          currentDropTarget = candidate;
        }
        return;
      }
      const chipEl = hit.closest('[data-drop-kind="chip"]');
      if (chipEl) {
        if (payload.sourceEl && chipEl === payload.sourceEl) return;
        const rowIdx = parseInt(chipEl.getAttribute('data-row') || '0', 10);
        const colIdx = parseInt(chipEl.getAttribute('data-col') || '0', 10);
        const rect = chipEl.getBoundingClientRect();
        const position = clientX < (rect.left + rect.width / 2) ? 'before' : 'after';
        const candidate = { kind: 'chip', rowIdx, colIdx, position };
        if (isEffectiveBlockDrop(candidate)) {
          chipEl.classList.add(position === 'before' ? 'drop-before' : 'drop-after');
          currentDropTarget = candidate;
        }
        return;
      }

      const betweenEl = hit.closest('[data-drop-kind="between-rows"]:not(.drop-slot-between-tail):not(.drop-slot-noop)');
      if (betweenEl) {
        const candidate = {
          kind: 'between-rows',
          rowIdx: parseInt(betweenEl.getAttribute('data-row') || '0', 10)
        };
        if (isEffectiveBlockDrop(candidate)) {
          betweenEl.classList.add('drop-active');
          currentDropTarget = candidate;
        }
        return;
      }

      const newRowEl = hit.closest('[data-drop-kind="new-row"]');
      if (newRowEl) {
        const candidate = { kind: 'new-row' };
        if (isEffectiveBlockDrop(candidate)) {
          newRowEl.classList.add('drop-active');
          currentDropTarget = candidate;
        }
        return;
      }

      const rowEl = hit.closest('[data-drop-kind="row"]');
      if (rowEl) {
        const candidate = {
          kind: 'row',
          rowIdx: parseInt(rowEl.getAttribute('data-row') || '0', 10)
        };
        if (isEffectiveBlockDrop(candidate)) {
          rowEl.classList.add('drop-active');
          currentDropTarget = candidate;
        }
      }
      return;
    }

    if (payload.dragKind === 'row') {
      let insertRowIdx = null;
      const betweenEl = hit.closest('[data-drop-kind="between-rows"]');
      if (betweenEl) {
        insertRowIdx = parseInt(betweenEl.getAttribute('data-row') || '0', 10);
      } else {
        const rowEl = hit.closest('[data-drop-kind="row"]');
        if (rowEl) {
          const rIdx = parseInt(rowEl.getAttribute('data-row') || '0', 10);
          const rect = rowEl.getBoundingClientRect();
          insertRowIdx = clientY < (rect.top + rect.height / 2) ? rIdx : rIdx + 1;
        }
      }

      if (
        insertRowIdx !== null &&
        insertRowIdx !== payload.rowIdx &&
        insertRowIdx !== payload.rowIdx + 1
      ) {
        const targetSlot = document.querySelector(
          `[data-drop-kind="between-rows"][data-row="${insertRowIdx}"]`
        );
        if (targetSlot) targetSlot.classList.add('drop-active');
        currentDropTarget = { kind: 'row-slot', insertRowIdx };
      }
    }
  };

  const tickAutoScroll = () => {
    if (!draggingStarted) return;
    const EDGE_THRESHOLD = 56;
    const SCROLL_SPEED = 10;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    let deltaY = 0;

    if (lastClientY < EDGE_THRESHOLD) {
      const ratio = Math.max(0.2, (EDGE_THRESHOLD - lastClientY) / EDGE_THRESHOLD);
      deltaY = -Math.ceil(SCROLL_SPEED * ratio);
    } else if (vh > 0 && lastClientY > vh - EDGE_THRESHOLD) {
      const ratio = Math.max(0.2, (lastClientY - (vh - EDGE_THRESHOLD)) / EDGE_THRESHOLD);
      deltaY = Math.ceil(SCROLL_SPEED * ratio);
    }

    if (deltaY !== 0) {
      window.scrollBy(0, deltaY);
      updateHitTarget(lastClientX, lastClientY);
    }
    scrollRafId = window.requestAnimationFrame(tickAutoScroll);
  };

  const beginDragSession = (moveEv) => {
    draggingStarted = true;
    window.getSelection?.()?.removeAllRanges?.();
    if (captureEl && captureEl.setPointerCapture) {
      try { captureEl.setPointerCapture(pointerId); } catch (_) {}
    }

    if (
      payload.dragKind === 'row' ||
      (payload.dragKind === 'block' && payload.from === 'row' && (state.editRows[payload.rowIdx]?.length || 0) <= 1)
    ) {
      document.querySelector(
        `[data-drop-kind="between-rows"][data-row="${payload.rowIdx}"]`
      )?.classList.add('drop-slot-noop');
      document.querySelector(
        `[data-drop-kind="between-rows"][data-row="${payload.rowIdx + 1}"]`
      )?.classList.add('drop-slot-noop');
    }

    ghost = (payload.emoji || payload.nfGlyph)
      ? el('div', { className: 'drag-ghost' }, [
          buildDualIconContent(payload.emoji || '', payload.nfGlyph || '', payload.label || '', 'drag-ghost-text')
        ])
      : el('div', { className: 'drag-ghost', textContent: payload.label });
    ghost.style.left = `${moveEv.clientX + 12}px`;
    ghost.style.top = `${moveEv.clientY + 12}px`;
    document.body.appendChild(ghost);

    payload.sourceEl?.classList.add(payload.dragKind === 'row' ? 'row-dragging' : 'chip-dragging');
    containerEl?.classList.add(payload.dragKind === 'row' ? 'is-dragging-row' : 'is-dragging-block');
    state.dragState = { ...payload, ghost };
    scrollRafId = window.requestAnimationFrame(tickAutoScroll);
  };

  const onMove = (moveEv) => {
    lastClientX = moveEv.clientX;
    lastClientY = moveEv.clientY;

    if (!draggingStarted) {
      if (Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY) < 4) {
        return;
      }
      beginDragSession(moveEv);
    }

    if (ghost) {
      ghost.style.left = `${moveEv.clientX + 12}px`;
      ghost.style.top = `${moveEv.clientY + 12}px`;
    }
    updateHitTarget(moveEv.clientX, moveEv.clientY);
  };

  const cleanup = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('keydown', onKeyDown);
    if (captureEl && captureEl.releasePointerCapture) {
      try {
        if (!captureEl.hasPointerCapture || captureEl.hasPointerCapture(pointerId)) {
          captureEl.releasePointerCapture(pointerId);
        }
      } catch (_) {}
    }
    if (scrollRafId !== null) {
      window.cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
    clearDropVisuals();
    document.querySelectorAll('.drop-slot-noop').forEach((n) => n.classList.remove('drop-slot-noop'));
    payload.sourceEl?.classList.remove('chip-dragging', 'row-dragging');
    containerEl?.classList.remove('is-dragging-block', 'is-dragging-row');
    if (ghost) ghost.remove();
    state.dragState = null;
  };

  const onUp = (upEv) => {
    const wasDragging = draggingStarted;
    if (wasDragging) {
      updateHitTarget(upEv.clientX, upEv.clientY);
    }
    const dropToApply = currentDropTarget;
    cleanup();

    if (wasDragging) {
      state.suppressNextClick = true;
      setTimeout(() => { state.suppressNextClick = false; }, 50);
      if (dropToApply) {
        applyDrop(payload, dropToApply);
      }
    }
  };

  const onCancel = () => cleanup();
  const onBlur = () => cleanup();
  const onKeyDown = (kEv) => {
    if (kEv.key === 'Escape') cleanup();
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp, { once: true });
  window.addEventListener('pointercancel', onCancel, { once: true });
  window.addEventListener('blur', onBlur, { once: true });
  window.addEventListener('keydown', onKeyDown);
}

function applyDrop(payload, dropTarget) {
  if (payload.dragKind === 'row' && dropTarget.kind === 'row-slot') {
    const nextRows = moveRowInRows(state.editRows, payload.rowIdx, dropTarget.insertRowIdx);
    if (rowsEqual(nextRows, state.editRows)) return;
    pushEditUndoSnapshot();
    state.editRows = nextRows;
    render();
    return;
  }

  if (payload.dragKind === 'block') {
    const next = moveBlockAcrossLayout(state.editRows, state.editRightItems, payload, dropTarget);
    if (rowsEqual(next.rows, state.editRows) && listEqual(next.rightItems, state.editRightItems)) {
      return;
    }
    pushEditUndoSnapshot();
    state.editRows = next.rows;
    state.editRightItems = next.rightItems;
    render();
  }
}

function buildMetricCardElement(g, snap) {
  const itemData = snap.renderedItems?.[g.style]?.[g.key] || snap.renderedItems?.text?.[g.key];
  if (!itemData || !itemData.plainText) return null;

  const card = el('div', { className: 'metric-card' });
  const hasSeparateLabel = Boolean(itemData.label && g.style === 'text');
  if (hasSeparateLabel) {
    card.appendChild(el('div', { className: 'metric-card-label', textContent: itemData.label }));
  }
  const displaySegments = hasSeparateLabel && Array.isArray(itemData.valueSegments)
    ? itemData.valueSegments
    : itemData.segments;
  const valEl = el('div', {
    className: g.style === 'nf' ? 'metric-card-val is-nf-style' : 'metric-card-val'
  }, [
    renderColoredSegments(displaySegments, getCountdownIsoForKey(g.key, snap), g.style === 'nf')
  ]);
  card.appendChild(valEl);

  let barPct = null;
  if (g.key.startsWith('quota-weekly')) barPct = snap.quotas.weekly.remainingPct;
  else if (g.key === 'quota' || g.key === 'quota-bar' || g.key === 'quota+bar') barPct = snap.quotas.shortTerm.remainingPct;
  else if (g.key.startsWith('context-used')) barPct = snap.context.usedPct;
  else if (g.key.startsWith('token-count')) barPct = snap.context.tokenPct ?? snap.context.usedPct;
  else if (g.key.startsWith('cache-hit-total') && typeof snap.context?.cacheHitTotalRate === 'number') {
    barPct = snap.context.cacheHitTotalRate;
  }
  else if (g.key.startsWith('cache-hit') && typeof snap.context?.cacheHitRate === 'number') {
    barPct = snap.context.cacheHitRate;
  }

  if (barPct !== null) {
    const fillPct = Math.max(0, Math.min(100, barPct));
    const isUsage = g.key.startsWith('context-used') || g.key.startsWith('token-count');
    const colorPct = isUsage ? (100 - fillPct) : fillPct;
    const fill = el('div', { className: 'progress-fill' });
    fill.style.width = `${fillPct}%`;
    fill.style.background = getTierColor(colorPct);
    card.appendChild(el('div', { className: 'progress-track' }, [fill]));
  }
  return card;
}

function renderEditRightColumnBox(snap, t) {
  const rightList = Array.isArray(state.editRightItems) ? state.editRightItems : [];
  const nonSpacerCount = rightList.filter(id => id !== 'n').length;
  const box = el('div', {
    className: 'edit-right-col-box',
    'data-drop-kind': 'right-col'
  });

  const header = el('div', { className: 'edit-right-col-header' }, [
    el('div', { className: 'topbar-group' }, [
      el('span', { className: 'edit-row-title', textContent: t.rightColTitle }),
      el('span', { className: 'edit-row-count', textContent: t.rowItemCount.replace('{count}', String(nonSpacerCount)) })
    ]),
    el('div', { className: 'edit-right-col-header-row' }, [
      el('button', {
        className: 'btn btn-sm',
        textContent: t.addRightSpacer,
        onClick: () => {
          pushEditUndoSnapshot();
          state.editRightItems.push('n');
          render();
        }
      }),
      rightList.length > 0
        ? el('button', {
            className: 'btn btn-sm',
            textContent: t.clearRightCol,
            onClick: () => {
              pushEditUndoSnapshot();
              state.editRightItems = [];
              render();
            }
          })
        : null
    ])
  ]);

  const chipsWrap = el('div', { className: 'edit-right-chips' });
  if (rightList.length === 0) {
    chipsWrap.appendChild(el('span', {
      className: 'edit-right-empty-hint',
      textContent: t.rightColEmptyHint
    }));
  } else {
    const slots = buildRightColumnSlots(
      rightList, state.editItemStyles, state.editLabelStyle, snap.registry.adjacentPairs, snap.renderedItems
    );
    rightList.forEach((id, rIdx) => {
      const { kind, number, pairedWithNext } = slots[rIdx];
      const note = kind === 'full' ? t.rightFullWidthNote : (kind === 'unavailable' ? t.rightUnavailableNote : undefined);
      const slotBadge = el('span', {
        className: 'edit-right-slot-num',
        textContent: number === null ? (kind === 'full' ? '↳' : '—') : `#${number}`,
        'data-slot-kind': kind,
        title: note,
        'aria-label': note
      });
      if (id === 'n') {
        const spacerChip = el('div', {
          className: 'chip chip-spacer',
          'data-drop-kind': 'right-chip',
          'data-right-idx': String(rIdx),
          title: t.rightColSpacer
        });
        spacerChip.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          if (ev.target?.closest?.('button, input, select, textarea, a, label')) return;
          startDrag(ev, {
            dragKind: 'block',
            from: 'right',
            id: 'n',
            rightIdx: rIdx,
            sourceEl: spacerChip,
            label: t.rightColSpacer
          });
        });
        spacerChip.appendChild(el('span', { className: 'chip-handle', textContent: '⋮⋮' }));
        spacerChip.appendChild(slotBadge);
        spacerChip.appendChild(el('span', { className: 'chip-title', textContent: t.rightColSpacer }));
        spacerChip.appendChild(el('button', {
          className: 'chip-remove-btn',
          textContent: '×',
          title: t.removeBlock,
          onClick: () => {
            pushEditUndoSnapshot();
            state.editRightItems.splice(rIdx, 1);
            render();
          }
        }));
        chipsWrap.appendChild(spacerChip);
        return;
      }

      const emoji = snap.registry.emojiMap[id] || '•';
      const effectiveStyle = state.editItemStyles[id] || state.editLabelStyle;
      const renderedInfo = snap.renderedItems?.text?.[id];
      const metricDef = snap.registry.metrics.find(m => m.id === id);
      const nfGlyph = snap.registry.nerdFontMap?.[id] || metricDef?.nf || '';
      const isBarMetric = snap.registry.adjacentPairs.some(p => p.bar === id);
      const shortTitle = resolveChipShortTitle(id, {
        editLang: state.editLang,
        snapLang: snap.layout?.lang,
        renderedItems: snap.renderedItems,
        metricDef,
        isBarMetric,
        barSuffix: t.barSuffix
      });
      const textBtnLabel = resolveMetricStyleTextLabel(id, {
        editLang: state.editLang,
        snapLang: snap.layout?.lang,
        renderedItems: snap.renderedItems,
        shortTitle,
        fallbackShort: t.styleTextShort
      });
      const liveVal = renderedInfo?.valueText || renderedInfo?.plainText || '';

      const chip = el('div', {
        className: 'chip',
        'data-drop-kind': 'right-chip',
        'data-right-idx': String(rIdx),
        title: liveVal ? `${id} · ${liveVal}` : id
      });

      chip.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        if (ev.target?.closest?.('button, input, select, textarea, a, label')) return;
        startDrag(ev, {
          dragKind: 'block',
          from: 'right',
          id,
          rightIdx: rIdx,
          sourceEl: chip,
          emoji,
          nfGlyph,
          label: shortTitle
        });
      });

      chip.appendChild(el('span', { className: 'chip-handle', textContent: '⋮⋮' }));
      chip.appendChild(slotBadge);
      chip.appendChild(el('span', { className: 'chip-title' }, [
        buildDualIconContent(emoji, nfGlyph, shortTitle, 'chip-title-text')
      ]));
      chip.appendChild(buildStyleSegElement({
        id,
        effectiveStyle,
        textBtnLabel,
        emoji,
        nfGlyph,
        t
      }));
      chip.appendChild(el('button', {
        className: 'chip-remove-btn',
        textContent: '×',
        title: t.removeBlock,
        onClick: () => {
          pushEditUndoSnapshot();
          state.editRightItems.splice(rIdx, 1);
          render();
        }
      }));

      chipsWrap.appendChild(chip);
      if (pairedWithNext) {
        chipsWrap.appendChild(el('span', {
          className: 'chip-merge-link',
          textContent: '🔗',
          title: t.mergePairTip
        }));
      }
    });
  }

  box.appendChild(header);
  box.appendChild(chipsWrap);
  return box;
}

function renderMonitorView(root, snap, t) {
  const rows = state.editMode ? state.editRows : itemsToRows(snap.layout.items);
  const itemStyles = state.editMode ? state.editItemStyles : (snap.layout.itemStyles || {});
  const labelStyle = state.editMode ? state.editLabelStyle : (snap.layout.labelStyle || 'text');
  const density = snap.panelPrefs?.viewDensity || 'cards';

  if (snap.updateInfo?.updateAvailable) {
    const banner = el('div', { className: 'update-banner' }, [
      el('span', {
        textContent: `⚠️ ${t.updateBanner}: ${snap.updateInfo.installedTag} → ${snap.updateInfo.latestTag}`
      }),
      el('div', { className: 'topbar-group' }, [
        el('button', {
          className: 'btn btn-sm',
          textContent: t.copyCmd,
          onClick: () => copyTextWithFallback('agy plugin install https://github.com/AndyAWD/antigravity-cli-statusline', t)
        }),
        app.getHostCapabilities()?.openLinks
          ? el('button', {
              className: 'btn btn-sm',
              textContent: t.openRelease,
              onClick: () => app.openLink({ url: snap.updateInfo.releaseUrl })
            })
          : null
      ])
    ]);
    root.appendChild(banner);
  }

  const container = el('div', {
    className: state.editMode ? 'rows-container is-edit-mode' : 'rows-container'
  });

  if (state.editMode) {
    container.appendChild(el('div', { className: 'edit-guide-bar' }, [
      el('span', { className: 'edit-guide-text', textContent: t.editGuide }),
      el('button', {
        className: 'btn btn-sm',
        textContent: `↶ ${t.undo}`,
        disabled: state.editHistory.length === 0 ? 'disabled' : null,
        onClick: () => undoEdit()
      })
    ]));

    const leftCol = el('div', { className: 'edit-left-col' });

    rows.forEach((row, rIdx) => {
      leftCol.appendChild(el('div', {
        className: 'drop-slot-between',
        'data-drop-kind': 'between-rows',
        'data-row': String(rIdx)
      }, [
        el('span', { className: 'drop-label-block', textContent: t.dropBetweenRows }),
        el('span', { className: 'drop-label-row', textContent: t.dropRowHere })
      ]));

      const rowBox = el('div', {
        className: 'edit-row-box',
        'data-drop-kind': 'row',
        'data-row': String(rIdx)
      });

      const rowDragHandle = el('div', {
        className: 'edit-row-drag-handle',
        title: t.dragRowTip,
        onPointerdown: (ev) => {
          if (ev.button !== 0) return;
          if (ev.target?.closest?.('button, input, select, textarea, a, label')) return;
          startDrag(ev, {
            dragKind: 'row',
            rowIdx: rIdx,
            sourceEl: rowBox,
            label: t.rowLabel.replace('{n}', String(rIdx + 1))
          });
        }
      }, [
        el('span', { className: 'chip-handle', textContent: '⋮⋮' }),
        el('span', { className: 'edit-row-title', textContent: t.rowLabel.replace('{n}', String(rIdx + 1)) }),
        el('span', { className: 'edit-row-count', textContent: t.rowItemCount.replace('{count}', String(row.length)) })
      ]);

      const header = el('div', { className: 'edit-row-header' }, [
        rowDragHandle,
        el('div', { className: 'topbar-group' }, [
          rIdx > 0
            ? el('button', {
                className: 'btn btn-sm',
                textContent: t.mergeUp,
                onClick: () => {
                  pushEditUndoSnapshot();
                  const copy = state.editRows.map(r => [...r]);
                  copy[rIdx - 1].push(...copy[rIdx]);
                  copy.splice(rIdx, 1);
                  state.editRows = copy;
                  render();
                }
              })
            : null,
          rows.length > 1
            ? el('button', {
                className: 'chip-remove-btn',
                textContent: '×',
                title: t.removeRow,
                onClick: () => {
                  pushEditUndoSnapshot();
                  const copy = state.editRows.map(r => [...r]);
                  copy.splice(rIdx, 1);
                  state.editRows = copy.length ? copy : [[]];
                  render();
                }
              })
            : null
        ])
      ]);

      const chipsWrap = el('div', { className: 'edit-chips' });
      if (row.length === 0) {
        chipsWrap.appendChild(el('span', {
          className: 'metric-card-label',
          textContent: t.emptyRowHint
        }));
      } else {
        row.forEach((id, cIdx) => {
          const emoji = snap.registry.emojiMap[id] || '•';
          const effectiveStyle = state.editItemStyles[id] || state.editLabelStyle;
          const nextId = row[cIdx + 1];
          const isPaired = nextId && snap.registry.adjacentPairs.some(p =>
            ((id === p.val && nextId === p.bar) || (id === p.bar && nextId === p.val)) &&
            effectiveStyle === (state.editItemStyles[nextId] || state.editLabelStyle)
          );

          const renderedInfo = snap.renderedItems?.text?.[id];
          const metricDef = snap.registry.metrics.find(m => m.id === id);
          const nfGlyph = snap.registry.nerdFontMap?.[id] || metricDef?.nf || '';
          const isBarMetric = snap.registry.adjacentPairs.some(p => p.bar === id);
          const shortTitle = resolveChipShortTitle(id, {
            editLang: state.editLang,
            snapLang: snap.layout?.lang,
            renderedItems: snap.renderedItems,
            metricDef,
            isBarMetric,
            barSuffix: t.barSuffix
          });
          const textBtnLabel = resolveMetricStyleTextLabel(id, {
            editLang: state.editLang,
            snapLang: snap.layout?.lang,
            renderedItems: snap.renderedItems,
            shortTitle,
            fallbackShort: t.styleTextShort
          });
          const liveVal = renderedInfo?.valueText || renderedInfo?.plainText || '';

          const chip = el('div', {
            className: 'chip',
            'data-drop-kind': 'chip',
            'data-row': String(rIdx),
            'data-col': String(cIdx),
            title: liveVal ? `${id} · ${liveVal}` : id
          });

          chip.addEventListener('pointerdown', (ev) => {
            if (ev.button !== 0) return;
            if (ev.target?.closest?.('button, input, select, textarea, a, label')) return;
            startDrag(ev, {
              dragKind: 'block',
              from: 'row',
              id,
              rowIdx: rIdx,
              colIdx: cIdx,
              sourceEl: chip,
              emoji,
              nfGlyph,
              label: shortTitle
            });
          });

          chip.appendChild(el('span', { className: 'chip-handle', textContent: '⋮⋮' }));
          chip.appendChild(el('span', { className: 'chip-title' }, [
            buildDualIconContent(emoji, nfGlyph, shortTitle, 'chip-title-text')
          ]));
          chip.appendChild(buildStyleSegElement({
            id,
            effectiveStyle,
            textBtnLabel,
            emoji,
            nfGlyph,
            t
          }));
          chip.appendChild(el('button', {
            className: 'chip-remove-btn',
            textContent: '×',
            title: t.removeBlock,
            onClick: () => {
              pushEditUndoSnapshot();
              state.editRows[rIdx].splice(cIdx, 1);
              if (state.editRows[rIdx].length === 0 && state.editRows.length > 1) {
                state.editRows.splice(rIdx, 1);
              }
              render();
            }
          }));

          chipsWrap.appendChild(chip);
          if (isPaired) {
            chipsWrap.appendChild(el('span', {
              className: 'chip-merge-link',
              textContent: '🔗',
              title: t.mergePairTip
            }));
          }
        });
      }

      rowBox.appendChild(header);
      rowBox.appendChild(chipsWrap);
      leftCol.appendChild(rowBox);
    });

    leftCol.appendChild(el('div', {
      className: 'drop-slot-between drop-slot-between-tail',
      'data-drop-kind': 'between-rows',
      'data-row': String(rows.length)
    }, [
      el('span', { className: 'drop-label-row', textContent: t.dropRowHere })
    ]));

    leftCol.appendChild(el('div', {
      className: 'drop-new-row',
      'data-drop-kind': 'new-row',
      textContent: t.dropNewRow
    }));

    leftCol.appendChild(el('div', { className: 'topbar-group' }, [
      el('button', {
        className: 'btn btn-sm',
        textContent: t.addEmptyRow,
        onClick: () => {
          pushEditUndoSnapshot();
          state.editRows.push([]);
          render();
        }
      })
    ]));

    const workspaceSplit = el('div', { className: 'edit-workspace-split' }, [
      leftCol,
      renderEditRightColumnBox(snap, t)
    ]);
    container.appendChild(workspaceSplit);

    root.appendChild(container);
    renderEditorDrawer(root, snap, t);
    return;
  }

  const rightItems = Array.isArray(snap.layout.rightItems) ? snap.layout.rightItems : [];

  if (density === 'strip') {
    const plan = buildStripRows({
      items: snap.layout.items,
      rightItems,
      itemStyles,
      labelStyle,
      adjacentPairs: snap.registry.adjacentPairs,
      renderedItems: snap.renderedItems
    });
    const strip = plan.hasRightColumn ? el('div', { className: 'strip-grid' }) : container;
    const fullClass = plan.hasRightColumn ? ' strip-grid-full' : '';
    const renderMetric = ({ group, itemData }) =>
      renderColoredSegments(itemData.segments, getCountdownIsoForKey(group.key, snap), group.style === 'nf');
    const renderFlow = (metrics) => el('div', { className: 'strip-flow-clip' }, [
      el('div', { className: 'strip-flow' }, metrics.map(metric =>
        el('span', {
          className: metric.itemData.plainText.includes('\n') ? 'strip-item strip-item-multiline' : 'strip-item'
        }, [el('span', {
          className: metric.group.style === 'nf' ? 'strip-item-content is-nf-style' : 'strip-item-content'
        }, [renderMetric(metric)])])
      ))
    ]);

    for (const entry of plan.rows) {
      if (entry.kind === 'spacer') {
        const spacer = el('div', { className: fullClass.trim() });
        spacer.style.height = '6px';
        strip.appendChild(spacer);
      } else if (entry.kind === 'paired') {
        const hasLeft = entry.left.length > 0;
        strip.appendChild(el('div', { className: hasLeft ? 'strip-grid-left' : 'strip-grid-left is-empty' }, [
          hasLeft ? renderFlow(entry.left) : null
        ]));
        strip.appendChild(el('div', { className: 'strip-grid-right' }, [
          el('span', { className: 'strip-right-divider', textContent: '│' }),
          el('span', {
            className: entry.right.group.style === 'nf' ? 'strip-right-cell is-nf-style' : 'strip-right-cell'
          }, [renderMetric(entry.right)])
        ]));
      } else {
        const [only] = entry.left;
        const content = plan.hasRightColumn && entry.left.length === 1 && only.itemData.plainText.includes('\n')
          ? el('span', {
              className: only.group.style === 'nf' ? 'strip-item-content is-nf-style' : 'strip-item-content'
            }, [renderMetric(only)])
          : renderFlow(entry.left);
        strip.appendChild(el('div', { className: 'strip-row' + fullClass }, [content]));
      }
    }
    if (plan.hasRightColumn) container.appendChild(strip);
  } else {
    const rightCells = resolveRenderedRightCells(
      rightItems, itemStyles, labelStyle, snap.registry.adjacentPairs, snap.renderedItems
    );
    const hasRightColumn = rightCells.length > 0;
    const leftCardRows = (Array.isArray(snap.layout.items) && snap.layout.items.some(x => x !== 'n' && x !== 'newline'))
      ? itemsToRows(snap.layout.items)
      : [];
    while (leftCardRows.length > 0 && leftCardRows[0].length === 0) leftCardRows.shift();
    while (leftCardRows.length > 0 && leftCardRows[leftCardRows.length - 1].length === 0) leftCardRows.pop();

    for (const row of leftCardRows) {
      if (row.length === 0) {
        const spacer = el('div');
        spacer.style.height = '6px';
        container.appendChild(spacer);
        continue;
      }

      const groups = groupRowWithAdjacentMerges(row, itemStyles, labelStyle, snap.registry.adjacentPairs);
      const rowGrid = el('div', { className: 'row-cards' });
      for (const g of groups) {
        const card = buildMetricCardElement(g, snap);
        if (card) rowGrid.appendChild(card);
      }
      if (rowGrid.childNodes.length > 0) {
        container.appendChild(rowGrid);
      }
    }

    if (hasRightColumn) {
      const rightCardsList = el('div', { className: 'monitor-cards-right-list' });
      for (const rCell of rightCells) {
        if (rCell === null) {
          rightCardsList.appendChild(el('div', { className: 'monitor-cards-right-spacer' }));
          continue;
        }
        const card = buildMetricCardElement(rCell.group, snap);
        if (card) rightCardsList.appendChild(card);
      }
      const hasLeftCards = container.childNodes.length > 0;
      const rightPanel = el('aside', {
        className: hasLeftCards ? 'monitor-cards-right' : 'monitor-cards-right is-right-only'
      }, [
        el('div', { className: 'monitor-cards-right-header', textContent: t.rightColTitle }),
        rightCardsList
      ]);
      if (hasLeftCards) {
        container.classList.add('monitor-cards-main');
        const splitWrap = el('div', { className: 'monitor-cards-split' }, [
          container,
          rightPanel
        ]);
        root.appendChild(splitWrap);
      } else {
        root.appendChild(rightPanel);
      }
    } else {
      root.appendChild(container);
    }
  }

  if (density === 'strip') {
    root.appendChild(container);
  }

  // 可收合 tokenBreakdown 明細抽屜（含視覺堆疊條與 usage 摘要；同對話串流真空期退讓記憶體快照防閃滅）
  const activeConvId = snap.session?.conversationId || '';
  const rememberedCtx = activeConvId ? state.lastContextByConv.get(activeConvId) : null;
  const liveBreakdown = Array.isArray(snap.context?.tokenBreakdown) ? snap.context.tokenBreakdown : [];
  const effectiveBreakdown = liveBreakdown.length > 0
    ? liveBreakdown
    : (Array.isArray(rememberedCtx?.tokenBreakdown) ? rememberedCtx.tokenBreakdown : []);
  const effectiveUsage = hasPositiveUsageSnapshot(snap.context?.usage)
    ? snap.context.usage
    : (rememberedCtx?.usage || snap.context?.usage || null);
  const summaryTotalInput = Number(snap.context?.totalInput || 0) > 0
    ? Number(snap.context.totalInput)
    : (Number(rememberedCtx?.totalInput || 0) || 0);
  const summaryCeiling = Number(snap.context?.effectiveCeiling || 0) > 0
    ? Number(snap.context.effectiveCeiling)
    : (Number(rememberedCtx?.effectiveCeiling || 0) || 0);
  const effectiveCacheHitRate = typeof snap.context?.cacheHitRate === 'number'
    ? snap.context.cacheHitRate
    : rememberedCtx?.cacheHitRate;

  const hasBreakdown = effectiveBreakdown.length > 0;
  const hasUsage = Boolean(effectiveUsage);
  if (hasBreakdown || hasUsage) {
    const palette = ['#57caff', '#5cdb6d', '#ffd427', '#ff7daf', '#a78bfa', '#fb923c'];
    const totalRef = summaryCeiling > 0 ? summaryCeiling : Math.max(1, summaryTotalInput);
    const stackedBar = hasBreakdown ? el('div', { className: 'stacked-bar' }) : null;
    if (stackedBar) {
      effectiveBreakdown.forEach((g, idx) => {
        const w = Math.max(0, Math.min(100, (g.numTokens / totalRef) * 100));
        if (w <= 0) return;
        const seg = el('div', {
          className: 'stacked-seg',
          title: `${g.name}: ${g.numTokens.toLocaleString()}`
        });
        seg.style.width = `${w}%`;
        seg.style.background = palette[idx % palette.length];
        stackedBar.appendChild(seg);
      });
    }

    const cacheHitSuffix = typeof effectiveCacheHitRate === 'number'
      ? ` (${effectiveCacheHitRate.toFixed(1)}%)`
      : '';
    const usageEl = hasUsage
      ? el('div', {
          className: 'usage-summary-row',
          textContent: `${t.usageSummary}: ${t.usageInput} ${(Number(effectiveUsage.inputTokens || 0) || 0).toLocaleString()} · ${t.usageOutput} ${(Number(effectiveUsage.outputTokens || 0) || 0).toLocaleString()} · ${t.usageThinking} ${(Number(effectiveUsage.thinkingOutputTokens || 0) || 0).toLocaleString()} · ${t.usageCache} ${(Number(effectiveUsage.cacheReadTokens || 0) || 0).toLocaleString()}${cacheHitSuffix}`
        })
      : null;

    const details = el('details', { className: 'breakdown-card' }, [
      el('summary', { textContent: `${t.tokenBreakdownTitle} (${summaryTotalInput.toLocaleString()} / ${summaryCeiling.toLocaleString()})` }),
      stackedBar,
      ...effectiveBreakdown.map((g, idx) => {
        const pct = summaryCeiling > 0
          ? Math.min(100, (g.numTokens / summaryCeiling) * 100).toFixed(1)
          : '0.0';
        const dot = el('span', { className: 'breakdown-dot' });
        dot.style.background = palette[idx % palette.length];
        return el('div', { style: 'display:flex;justify-content:space-between;margin-top:4px;' }, [
          el('span', {}, [dot, g.name]),
          el('span', { textContent: `${g.numTokens.toLocaleString()} (${pct}%)` })
        ]);
      }),
      usageEl
    ]);
    details.open = Boolean(state.breakdownOpen);
    details.addEventListener('toggle', () => {
      if (details.isConnected) state.breakdownOpen = details.open;
    });
    root.appendChild(details);
  }
}

function renderDrawerCategories(catsContainer, snap, t) {
  catsContainer.innerHTML = '';
  const leftUsedIds = new Set(rowsToItems(state.editRows).filter(x => x !== 'n'));
  const rightUsedIds = new Set((state.editRightItems || []).filter(x => x !== 'n'));
  const q = state.searchQuery.trim().toLowerCase();

  for (const cat of snap.registry.categories) {
    const catName = cat.locales?.[state.editLang]?.name || cat.locales?.us?.name || cat.id;
    const catMetrics = snap.registry.metrics.filter(m => {
      if (m.category !== cat.id) return false;
      if (!q) return true;
      const desc = (m.descriptions?.[state.editLang] || m.descriptions?.us || '').toLowerCase();
      return m.id.toLowerCase().includes(q) || desc.toLowerCase().includes(q);
    });
    if (catMetrics.length === 0) continue;

    catsContainer.appendChild(el('div', { className: 'metric-card-label', textContent: catName }));
    const grid = el('div', { className: 'cat-grid' });
    for (const m of catMetrics) {
      const desc = m.descriptions?.[state.editLang] || m.descriptions?.us || m.id;
      const inLeft = leftUsedIds.has(m.id);
      const inRight = rightUsedIds.has(m.id);
      const active = inLeft || inRight;
      const toggleMetric = () => {
        pushEditUndoSnapshot();
        if (active) {
          if (inLeft) {
            const nextRows = [];
            for (const r of state.editRows) {
              const had = r.length > 0;
              const filtered = r.filter(x => x !== m.id);
              if (!had || filtered.length > 0) {
                nextRows.push(filtered);
              }
            }
            state.editRows = nextRows.length > 0 ? nextRows : [[]];
          }
          if (inRight) {
            state.editRightItems = state.editRightItems.filter(x => x !== m.id);
          }
        } else {
          if (state.editRows.length === 0) state.editRows.push([]);
          state.editRows[state.editRows.length - 1].push(m.id);
        }
        render();
      };

      const nfGlyph = m.nf || snap.registry.nerdFontMap?.[m.id] || '';
      const badgeText = inRight ? `│${t.inRightColBadge}` : (inLeft ? '✓' : '＋');
      const itemWrap = el('div', {
        className: `drawer-item ${active ? 'is-active' : ''}`,
        role: 'button',
        tabindex: '0',
        title: `${m.id} · ${t.dragHandleTip}`,
        onPointerdown: (ev) => {
          if (ev.button !== 0) return;
          startDrag(ev, {
            dragKind: 'block',
            from: 'drawer',
            id: m.id,
            sourceEl: itemWrap,
            emoji: m.emoji,
            nfGlyph,
            label: desc
          });
        },
        onClick: () => {
          if (state.suppressNextClick) {
            state.suppressNextClick = false;
            return;
          }
          toggleMetric();
        },
        onKeydown: (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            toggleMetric();
          }
        }
      }, [
        el('span', { className: 'chip-handle', textContent: '⋮⋮' }),
        el('span', { className: 'drawer-item-label' }, [
          buildDualIconContent(m.emoji, nfGlyph, desc, 'drawer-item-text')
        ]),
        el('span', { className: inRight ? 'drawer-item-badge is-right-col' : 'drawer-item-badge', textContent: badgeText })
      ]);
      grid.appendChild(itemWrap);
    }
    catsContainer.appendChild(grid);
  }
}

function renderEditorDrawer(root, snap, t) {
  const drawer = el('div', { className: 'drawer-box' });
  drawer.appendChild(el('div', { className: 'metric-card-val', textContent: t.drawerTitle }));

  const catsContainer = el('div', { id: 'drawer-categories' });

  const controls = el('div', { className: 'topbar-group' }, [
    el('input', {
      className: 'input-ctrl',
      placeholder: t.searchPlaceholder,
      value: state.searchQuery,
      onInput: (e) => {
        state.searchQuery = e.target.value;
        renderDrawerCategories(catsContainer, snap, t);
      }
    }),
    el('span', { className: 'metric-card-label', textContent: t.presetsLabel }),
    el('button', {
      className: 'btn btn-sm',
      textContent: t.presetCore,
      onClick: () => {
        pushEditUndoSnapshot();
        state.editRows = [
          ['model-name', 'quota', 'quota-bar', 'quota-reset-countdown'],
          ['context-used', 'context-used-bar', 'token-count'],
          ['git-branch', 'vcs-dirty', 'agent-state']
        ];
        state.editRightItems = [];
        render();
      }
    }),
    el('button', {
      className: 'btn btn-sm',
      textContent: t.presetFull,
      onClick: () => {
        pushEditUndoSnapshot();
        const all = snap.registry.metrics.map(m => m.id);
        state.editRows = [all.slice(0, 8), all.slice(8, 18), all.slice(18, 28), all.slice(28)];
        state.editRightItems = [];
        render();
      }
    })
  ]);
  drawer.appendChild(controls);
  renderDrawerCategories(catsContainer, snap, t);
  drawer.appendChild(catsContainer);

  // 進階參數與舊版排序匯入/匯出（預設收合以保持排版聚焦）
  const importInput = el('input', {
    className: 'input-ctrl',
    placeholder: t.importPlaceholder,
    style: 'flex:1;min-width:180px;'
  });

  const advRow = el('div', { className: 'topbar-group' }, [
    el('label', { className: 'metric-card-label', textContent: t.defaultStyleLabel }),
    el('select', {
      className: 'select-ctrl',
      value: state.editLabelStyle,
      onChange: (e) => {
        pushEditUndoSnapshot();
        state.editLabelStyle = e.target.value;
        render();
      }
    }, [
      el('option', { value: 'text', textContent: t.styleText }),
      el('option', { value: 'emoji', textContent: t.styleEmoji }),
      el('option', { value: 'nf', textContent: t.styleNf })
    ]),
    el('label', { className: 'metric-card-label', textContent: t.timeFormatLabel }),
    el('select', {
      className: 'select-ctrl',
      value: state.editTimeFormat,
      onChange: (e) => { state.editTimeFormat = e.target.value; }
    }, ['smart', 'full', '24h', '12h'].map(tf => el('option', { value: tf, textContent: tf }))),
    el('label', { className: 'metric-card-label', textContent: t.barLengthLabel }),
    el('input', {
      className: 'input-ctrl',
      type: 'number',
      min: '1',
      max: '50',
      style: 'width:64px;',
      value: String(state.editBarLength),
      onChange: (e) => { state.editBarLength = Math.max(1, Math.min(50, parseInt(e.target.value, 10) || 10)); }
    }),
    el('button', {
      className: 'btn btn-sm',
      textContent: t.resetFromCli,
      onClick: async () => {
        const res = await saveConfigAction('reset-from-cli');
        if (!res?.structuredContent?.ok) return;
        state.editMode = false;
        state.editHistory = [];
        const dashRes = await callToolSafe('statusline_dashboard', getDashboardArgs({ forceRefresh: true }));
        if (!dashRes) render();
      }
    })
  ]);

  const impExpRow = el('div', { className: 'topbar-group' }, [
    importInput,
    el('button', {
      className: 'btn btn-sm',
      textContent: t.importBtn,
      onClick: async () => {
        const res = await saveConfigAction('parse-order-expression', { orderExpression: importInput.value });
        const parsed = res?.structuredContent?.parsed;
        if (parsed?.items?.length || parsed?.rightItems?.length) {
          pushEditUndoSnapshot();
          state.editRows = itemsToRows(parsed.items || []);
          state.editRightItems = Array.isArray(parsed.rightItems) ? [...parsed.rightItems] : [];
          state.editItemStyles = { ...(parsed.itemStyles || {}) };
          state.editLabelStyle = 'text';
          render();
        }
      }
    }),
    el('button', {
      className: 'btn btn-sm',
      textContent: t.copyIdExpr,
      onClick: () => {
        const expr = formatOrderExpressions(rowsToItems(state.editRows), state.editItemStyles, state.editLabelStyle, snap.registry.metrics.map(m => m.id), state.editRightItems);
        copyTextWithFallback(expr.idExpression, t);
      }
    }),
    el('button', {
      className: 'btn btn-sm',
      textContent: t.copyNumExpr,
      onClick: () => {
        const expr = formatOrderExpressions(rowsToItems(state.editRows), state.editItemStyles, state.editLabelStyle, snap.registry.metrics.map(m => m.id), state.editRightItems);
        copyTextWithFallback(expr.numericExpression, t);
      }
    })
  ]);

  const advDetails = el('details', { className: 'adv-details' }, [
    el('summary', { textContent: t.advancedSectionTitle }),
    advRow,
    impExpRow
  ]);
  advDetails.open = Boolean(state.advDetailsOpen);
  advDetails.addEventListener('toggle', () => {
    if (advDetails.isConnected) state.advDetailsOpen = advDetails.open;
  });
  drawer.appendChild(advDetails);
  root.appendChild(drawer);

  // 底部固定雙按鈕儲存列（偵測到過舊 CLI 掛鉤時顯示自動更新提示，無需手動勾選）
  const hookSync = snap.hookSync;
  let hookHintText = '';
  if (hookSync?.needsAutoUpdate) {
    const targetVer = hookSync.pluginVersion || APP_VERSION;
    if (hookSync.hookVersion && hookSync.hookVersion !== targetVer) {
      hookHintText = t.autoUpdateHooksHint
        .replace('{from}', hookSync.hookVersion)
        .replace('{to}', targetVer);
    } else {
      hookHintText = t.autoUpdateHooksHintNoPrev.replace('{to}', targetVer);
    }
  }

  const saveBar = el('div', { className: 'sticky-save-bar' }, [
    hookHintText
      ? el('span', { className: 'hook-auto-hint', textContent: `🔄 ${hookHintText}` })
      : null,
    el('div', { className: 'topbar-group save-bar-actions' }, [
      el('button', {
        className: 'btn',
        textContent: t.cancel,
        onClick: () => {
          state.editMode = false;
          syncEditDraftFromSnapshot(snap);
          render();
        }
      }),
      el('button', {
        className: 'btn',
        textContent: t.savePanelOnly,
        onClick: async () => {
          const res = await saveConfigAction('save-panel');
          if (!res?.structuredContent?.ok) return;
          state.editMode = false;
          state.editHistory = [];
          showToast(t.savedPanelToast);
          const dashRes = await callToolSafe('statusline_dashboard', getDashboardArgs({ forceRefresh: true }));
          if (!dashRes) render();
        }
      }),
      el('button', {
        className: 'btn btn-primary',
        textContent: t.saveBoth,
        onClick: async () => {
          const res = await saveConfigAction('save-both');
          if (!res?.structuredContent?.ok) return;
          state.editMode = false;
          state.editHistory = [];
          const syncRes = res.structuredContent.cliSyncResult;
          const partial = syncRes?.results?.some(r => !r.updated);
          const toastMsg = partial
            ? t.cliSyncPartialWarn
            : (syncRes?.hooksAutoUpdated ? t.savedBothAndHooksToast : t.savedBothToast);
          showToast(toastMsg);
          const dashRes = await callToolSafe('statusline_dashboard', getDashboardArgs({ forceRefresh: true }));
          if (!dashRes) render();
        }
      })
    ])
  ]);
  root.appendChild(saveBar);
}

function renderPrefsView(root, snap, t) {
  const prefsBox = el('div', { className: 'drawer-box' }, [
    el('div', { className: 'metric-card-val', textContent: t.prefsTitle }),
    el('label', { className: 'topbar-group' }, [
      el('input', {
        type: 'checkbox',
        checked: snap.panelPrefs.maskEmail,
        onChange: async (e) => {
          snap.panelPrefs.maskEmail = e.target.checked;
          await saveConfigAction('save-prefs');
          await callToolSafe('statusline_dashboard', getDashboardArgs());
        }
      }),
      el('span', { textContent: t.maskEmailLabel })
    ]),
    el('div', { className: 'topbar-group' }, [
      el('span', { textContent: t.autoRefresh }),
      el('select', {
        className: 'select-ctrl',
        value: String(snap.panelPrefs.autoRefreshSec),
        onChange: async (e) => {
          snap.panelPrefs.autoRefreshSec = Number(e.target.value);
          await saveConfigAction('save-prefs');
          scheduleAutoRefresh();
          render();
        }
      }, [
        el('option', { value: '0', textContent: t.off }),
        el('option', { value: '5', textContent: '5s' }),
        el('option', { value: '15', textContent: '15s' }),
        el('option', { value: '30', textContent: '30s' })
      ]),
      el('button', {
        className: 'btn btn-sm',
        textContent: t.checkUpdateNow,
        onClick: () => callToolSafe('statusline_dashboard', getDashboardArgs({
          checkUpdate: true,
          forceRefresh: true
        }))
      })
    ])
  ]);
  root.appendChild(prefsBox);

  const diagBox = el('div', { className: 'drawer-box' }, [
    el('div', { className: 'metric-card-val', textContent: t.diagTitle }),
    el('div', {
      textContent: `${t.diagLsStatus}: ${snap.telemetryStatus.lsConnected ? t.diagLsLive : `${t.diagLsFallback} (${snap.telemetryStatus.source})`}`
    }),
    el('div', {
      textContent: `${t.diagHookStatus}: ${snap.session.lastHookEvent || 'None'} ${snap.session.lastHookAt ? `@ ${snap.session.lastHookAt}` : ''}`
    }),
    el('div', {
      textContent: `${t.diagCliSync}: ${snap.hookSync.status} (Plugin v${snap.hookSync.pluginVersion || '?'} / Hook v${snap.hookSync.hookVersion || '?'})`
    })
  ]);
  root.appendChild(diagBox);
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  root.innerHTML = '';

  const snap = state.snapshot;
  if (!snap) {
    root.appendChild(el('div', { className: 'metric-card-label', textContent: getUiStrings('zh-tw').loading }));
    return;
  }

  const activeLang = state.editMode ? state.editLang : snap.layout.lang;
  const t = getUiStrings(activeLang);

  // 頂部工具列
  const localeLabels = { 'zh-tw': '繁體中文', 'zh-cn': '简体中文', 'us': 'English', 'jp': '日本語' };
  const langSelect = el('select', {
    className: 'select-ctrl',
    value: activeLang,
    onChange: async (e) => {
      const nextLang = e.target.value;
      if (!state.editMode) {
        state.editLang = nextLang;
        await saveConfigAction('save-lang');
        await callToolSafe('statusline_dashboard', getDashboardArgs({ forceRefresh: true }));
      } else {
        if (nextLang !== state.editLang) {
          pushEditUndoSnapshot();
          state.editLang = nextLang;
        }
        render();
      }
    }
  }, (snap.registry.supportedLocales || ['zh-tw', 'zh-cn', 'us', 'jp']).map(code =>
    el('option', { value: code, textContent: localeLabels[code] || code })
  ));

  const activeConvId = snap.session?.conversationId || '';
  const autoOptionLabel = activeConvId
    ? `${t.autoFollowSession} (${activeConvId.slice(0, 8)})`
    : t.autoFollowSession;
  const sessionList = snap.sessions || [];
  const hasPinnedInList = !state.pinnedConversationId || sessionList.some(s => s.conversationId === state.pinnedConversationId);
  const effectiveSelectValue = hasPinnedInList ? (state.pinnedConversationId || '') : '';
  const sessionSelect = el('select', {
    className: 'select-ctrl',
    value: effectiveSelectValue,
    onChange: (e) => {
      state.pinnedConversationId = e.target.value || '';
      void callToolSafe('statusline_dashboard', getDashboardArgs({ forceRefresh: true }));
    }
  }, [
    el('option', { value: '', textContent: autoOptionLabel }),
    ...sessionList.map(s =>
      el('option', {
        value: s.conversationId,
        textContent: `${s.conversationId.slice(0, 8)} (${s.modelName || s.agentState || 'session'})`
      })
    )
  ]);

  const topbar = el('header', { className: 'topbar' }, [
    el('div', { className: 'topbar-group' }, [
      el('button', {
        className: `btn btn-sm ${state.tab === 'monitor' ? 'btn-active' : ''}`,
        textContent: t.tabMonitor,
        onClick: () => { state.tab = 'monitor'; render(); }
      }),
      el('button', {
        className: `btn btn-sm ${state.tab === 'prefs' ? 'btn-active' : ''}`,
        textContent: t.tabPrefs,
        onClick: () => { state.tab = 'prefs'; render(); }
      }),
      snap.sessions?.length ? sessionSelect : null
    ]),
    el('div', { className: 'topbar-group' }, [
      langSelect,
      state.tab === 'monitor' && !state.editMode
        ? el('button', {
            className: 'btn btn-sm',
            textContent: snap.panelPrefs?.viewDensity === 'strip' ? t.densityCards : t.densityStrip,
            onClick: async () => {
              snap.panelPrefs.viewDensity = snap.panelPrefs.viewDensity === 'strip' ? 'cards' : 'strip';
              await saveConfigAction('save-prefs');
              render();
            }
          })
        : null,
      state.tab === 'monitor'
        ? (state.editMode
            ? el('span', { className: 'edit-mode-pill', textContent: `✏️ ${t.editingBadge}` })
            : el('button', {
                className: 'btn btn-sm',
                textContent: `✏️ ${t.editLayout}`,
                onClick: () => {
                  state.editMode = true;
                  syncEditDraftFromSnapshot(snap);
                  render();
                }
              }))
        : null,
      el('button', {
        className: 'btn btn-sm',
        textContent: `🔄 ${t.refresh}`,
        onClick: () => callToolSafe('statusline_dashboard', getDashboardArgs({ forceRefresh: true }))
      })
    ])
  ]);
  root.appendChild(topbar);

  if (state.tab === 'monitor') {
    renderMonitorView(root, snap, t);
  } else {
    renderPrefsView(root, snap, t);
  }
}

function startLocalCountdownTicker() {
  if (state.countdownTimer) clearInterval(state.countdownTimer);
  const updateCountdowns = () => {
    if (document.hidden || state.editMode) return;
    document.querySelectorAll('[data-countdown-iso]').forEach((node) => {
      const iso = node.getAttribute('data-countdown-iso');
      if (iso) {
        const text = formatResetTime(iso);
        if (text) node.textContent = text;
      }
    });
  };
  state.countdownTimer = setInterval(updateCountdowns, 1000);
  if (typeof document !== 'undefined' && !state._visibilityBound) {
    state._visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !state.editMode) {
        updateCountdowns();
        if (!state.inFlight && (state.snapshot?.panelPrefs?.autoRefreshSec || 0) > 0) {
          void callToolSafe('statusline_dashboard', getDashboardArgs());
        }
      }
    });
  }
}

// 嚴格依循官方生命週期：先註冊全部 handler 再 connect()
app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  if (isDashboardSnapshot(result?.structuredContent)) {
    applyIncomingSnapshot(result.structuredContent);
    if (!state.editMode) syncEditDraftFromSnapshot(state.snapshot);
    scheduleAutoRefresh();
    render();
  }
};
app.ontoolcancelled = () => {};
app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.dataset.theme = ctx.theme;
    }
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    startLocalCountdownTicker();
    if (!state.snapshot) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 150);
        const check = () => {
          if (state.snapshot) {
            clearTimeout(timer);
            resolve();
          }
        };
        app.addEventListener?.('toolresult', check, { once: true });
      });
    }
    if (!state.snapshot) {
      await callToolSafe('statusline_dashboard', { hostLocale: ctx?.locale || '' });
      scheduleAutoRefresh();
    }
  } catch (err) {
    const root = document.getElementById('app');
    if (root) {
      root.textContent = `Statusline App failed to connect: ${err?.message || 'unknown error'}`;
    }
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (ev) => {
    if (!state.editMode || state.tab !== 'monitor') return;
    const tag = ev.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && String(ev.key || '').toLowerCase() === 'z') {
      if (state.editHistory.length > 0) {
        ev.preventDefault();
        undoEdit();
      }
    }
  });
}

render();
void boot();
