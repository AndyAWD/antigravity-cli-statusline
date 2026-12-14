/**
 * 分列式視覺畫布（Row-Based Canvas）轉換與相鄰長條圖合併輔助模組。
 * 與 CLI 端 items ('n' 換行分隔) 100% 無損雙向對應。
 */
import { groupAdjacentItems } from '../../skills/agy-cli-statusline/scripts/lib/metrics/layout-utils.mjs';

/**
 * 將一維 items（含 'n'）轉換為二維列陣列 rows。
 * @param {string[]} items
 * @returns {string[][]}
 */
export function itemsToRows(items = []) {
  const rows = [[]];
  for (const item of items) {
    if (item === 'n' || item === 'newline') {
      rows.push([]);
    } else if (typeof item === 'string' && item) {
      rows[rows.length - 1].push(item);
    }
  }
  return rows;
}

/**
 * 將二維列陣列 rows 無損轉回一維 items（列間以 'n' 串接）。
 * @param {string[][]} rows
 * @returns {string[]}
 */
export function rowsToItems(rows = []) {
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    if (i > 0) out.push('n');
    for (const id of rows[i] || []) {
      if (typeof id === 'string' && id && id !== 'n') {
        out.push(id);
      }
    }
  }
  return out;
}

/**
 * 計算單一列內之相鄰長條圖合併項目（供監控態合併顯示與編輯態 🔗 標記）。
 */
export function groupRowWithAdjacentMerges(row = [], itemStyles = {}, defaultStyle = 'text', adjacentPairs = []) {
  return groupAdjacentItems(row, itemStyles, defaultStyle, adjacentPairs, { strictR27: false });
}

/**
 * 在二維分列陣列中移動或插入單一狀態區塊（純函式，回傳新陣列）。
 * @param {string[][]} rows
 * @param {{ from: 'row' | 'drawer', id: string, rowIdx?: number, colIdx?: number }} payload
 * @param {{ kind: 'chip' | 'row' | 'between-rows' | 'new-row', rowIdx?: number, colIdx?: number, position?: 'before' | 'after' }} dropTarget
 * @returns {string[][]}
 */
export function moveBlockInRows(rows = [[]], payload, dropTarget) {
  const copy = (Array.isArray(rows) ? rows : [[]]).map(r => (Array.isArray(r) ? [...r] : []));
  if (copy.length === 0) copy.push([]);

  const id = payload?.id;
  if (typeof id !== 'string' || !id || !dropTarget?.kind) {
    return copy;
  }

  const rawInsertCol = dropTarget.kind === 'chip'
    ? (dropTarget.position === 'after' ? (dropTarget.colIdx ?? 0) + 1 : (dropTarget.colIdx ?? 0))
    : -1;
  let insertCol = rawInsertCol;
  let emptiedSrcRowIdx = -1;

  if (payload.from === 'row') {
    const srcRow = copy[payload.rowIdx];
    const hadItems = Boolean(srcRow && srcRow.length > 0);
    if (srcRow && typeof payload.colIdx === 'number' && payload.colIdx >= 0 && payload.colIdx < srcRow.length) {
      srcRow.splice(payload.colIdx, 1);
      if (hadItems && srcRow.length === 0) {
        emptiedSrcRowIdx = payload.rowIdx;
      }
      if (dropTarget.kind === 'chip' && payload.rowIdx === dropTarget.rowIdx && payload.colIdx < rawInsertCol) {
        insertCol = Math.max(0, rawInsertCol - 1);
      }
    }
  } else if (payload.from === 'drawer') {
    for (let i = 0; i < copy.length; i++) {
      const r = copy[i];
      let idx = r.indexOf(id);
      while (idx !== -1) {
        const hadItems = r.length > 0;
        r.splice(idx, 1);
        if (hadItems && r.length === 0) {
          emptiedSrcRowIdx = i;
        }
        if (dropTarget.kind === 'chip' && i === dropTarget.rowIdx && idx < insertCol) {
          insertCol = Math.max(0, insertCol - 1);
        }
        idx = r.indexOf(id);
      }
    }
  }

  if (dropTarget.kind === 'new-row') {
    copy.push([id]);
  } else if (dropTarget.kind === 'between-rows') {
    const insertRowIdx = Math.max(0, Math.min(copy.length, Number(dropTarget.rowIdx) || 0));
    copy.splice(insertRowIdx, 0, [id]);
    if (emptiedSrcRowIdx >= insertRowIdx) {
      emptiedSrcRowIdx++;
    }
  } else if (dropTarget.kind === 'row' || dropTarget.kind === 'chip') {
    const targetRowIdx = Math.max(0, Math.min(copy.length - 1, Number(dropTarget.rowIdx) || 0));
    const dest = copy[targetRowIdx] || (copy[targetRowIdx] = []);
    if (dropTarget.kind === 'chip') {
      const clampedCol = Math.max(0, Math.min(dest.length, insertCol));
      dest.splice(clampedCol, 0, id);
    } else {
      dest.push(id);
    }
  }

  if (emptiedSrcRowIdx >= 0 && copy[emptiedSrcRowIdx] && copy[emptiedSrcRowIdx].length === 0 && copy.length > 1) {
    copy.splice(emptiedSrcRowIdx, 1);
  }

  return copy.length > 0 ? copy : [[]];
}

/**
 * 在二維分列陣列中移動整列順序（純函式，回傳新陣列）。
 * @param {string[][]} rows
 * @param {number} srcRowIdx
 * @param {number} insertRowIdx
 * @returns {string[][]}
 */
export function moveRowInRows(rows = [[]], srcRowIdx, insertRowIdx) {
  const copy = (Array.isArray(rows) ? rows : [[]]).map(r => (Array.isArray(r) ? [...r] : []));
  if (copy.length === 0) return [[]];
  if (
    typeof srcRowIdx !== 'number' ||
    typeof insertRowIdx !== 'number' ||
    Number.isNaN(srcRowIdx) ||
    Number.isNaN(insertRowIdx) ||
    srcRowIdx < 0 ||
    srcRowIdx >= copy.length
  ) {
    return copy;
  }

  const clampedInsert = Math.max(0, Math.min(copy.length, insertRowIdx));
  if (clampedInsert === srcRowIdx || clampedInsert === srcRowIdx + 1) {
    return copy;
  }

  const [moved] = copy.splice(srcRowIdx, 1);
  const adjusted = srcRowIdx < clampedInsert ? clampedInsert - 1 : clampedInsert;
  copy.splice(adjusted, 0, moved);
  return copy.length > 0 ? copy : [[]];
}

/**
 * 比較兩個二維分列陣列內容是否完全相同。
 * @param {string[][]} a
 * @param {string[][]} b
 * @returns {boolean}
 */
export function rowsEqual(a = [], b = []) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i];
    const rb = b[i];
    if (!Array.isArray(ra) || !Array.isArray(rb) || ra.length !== rb.length) return false;
    for (let j = 0; j < ra.length; j++) {
      if (ra[j] !== rb[j]) return false;
    }
  }
  return true;
}

/**
 * 比較兩個右側欄一維陣列內容是否完全相同。
 * @param {string[]} a
 * @param {string[]} b
 * @returns {boolean}
 */
export function listEqual(a = [], b = []) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 將右側欄依相鄰長條圖分組（'n' 轉為空位；預設裁掉末尾空位）。
 */
export function buildRightColumnGroups(
  rightItems = [], itemStyles = {}, defaultStyle = 'text', adjacentPairs = [], { keepTrailingSpacers = false } = {}
) {
  const cells = groupAdjacentItems(rightItems, itemStyles, defaultStyle, adjacentPairs, { strictR27: false })
    .filter(group => group.key)
    .map(group => group.key === 'n' || group.key === 'newline' ? null : group);
  if (!keepTrailingSpacers) trimTrailingSpacers(cells);
  return cells;
}

function renderedMetric(group, renderedItems) {
  const itemData = renderedItems?.[group.style]?.[group.key] || renderedItems?.text?.[group.key];
  return itemData?.segments?.length && itemData.plainText ? { group, itemData } : null;
}

function trimTrailingSpacers(cells) {
  while (cells.length > 0 && cells.at(-1) === null) cells.pop();
}

function isMultiline(metric) {
  return metric.itemData.plainText.includes('\n');
}

function classifyRightColumnGroups(rightItems, itemStyles, labelStyle, adjacentPairs, renderedItems) {
  return buildRightColumnGroups(rightItems, itemStyles, labelStyle, adjacentPairs, { keepTrailingSpacers: true })
    .map(group => {
      if (group === null) return { kind: 'spacer', ids: ['n'], metric: null };
      const metric = renderedMetric(group, renderedItems);
      const kind = !metric ? 'unavailable' : (isMultiline(metric) ? 'full' : 'cell');
      return { kind, ids: group.ids, metric };
    });
}

/**
 * 依精簡監控列實際分類編號，草稿中的空位仍可單獨編輯。
 * 全寬或沒有值的指標保留在草稿，但不佔用右側列號。
 */
export function buildRightColumnSlots(rightItems, itemStyles, labelStyle, adjacentPairs, renderedItems) {
  let slotNumber = 0;
  return classifyRightColumnGroups(rightItems, itemStyles, labelStyle, adjacentPairs, renderedItems)
    .flatMap(({ kind, ids }) => {
      const number = kind === 'cell' || kind === 'spacer' ? ++slotNumber : null;
      return ids.map((_, index) => ({ kind, number, pairedWithNext: index + 1 < ids.length }));
    });
}

export function resolveRenderedRightCells(rightItems, itemStyles, labelStyle, adjacentPairs, renderedItems) {
  const cells = classifyRightColumnGroups(rightItems, itemStyles, labelStyle, adjacentPairs, renderedItems)
    .filter(({ kind }) => kind !== 'unavailable')
    .map(({ metric }) => metric);
  trimTrailingSpacers(cells);
  return cells;
}

/**
 * 規劃精簡監控列。左側空白分隔和全寬區塊不消耗右側的邏輯列。
 */
export function buildStripRows({
  items = [], rightItems = [], itemStyles = {}, labelStyle = 'text', adjacentPairs = [], renderedItems = {}
} = {}) {
  const rightCells = [];
  const rightFooter = [];
  for (const { kind, metric } of classifyRightColumnGroups(rightItems, itemStyles, labelStyle, adjacentPairs, renderedItems)) {
    if (kind === 'full') rightFooter.push({ kind: 'full', left: [metric] });
    else if (kind !== 'unavailable') rightCells.push(metric);
  }
  trimTrailingSpacers(rightCells);
  const hasRightColumn = rightCells.length > 0 || rightFooter.length > 0;
  const rows = [];
  let rightIndex = 0;
  const pushLeft = (left) => {
    if (left.length === 0) return;
    const right = rightCells[rightIndex++];
    rows.push(right ? { kind: 'paired', left, right } : { kind: 'full', left });
  };

  // itemsToRows([]) 會回傳一個可編輯的空列，但純右監控態不應為它渲染空白。
  for (const row of items.length > 0 ? itemsToRows(items) : []) {
    if (row.length === 0) {
      rows.push({ kind: 'spacer' });
      continue;
    }
    const left = groupRowWithAdjacentMerges(row, itemStyles, labelStyle, adjacentPairs)
      .map(group => renderedMetric(group, renderedItems)).filter(Boolean);
    if (!hasRightColumn) {
      pushLeft(left);
      continue;
    }

    let flow = [];
    for (const metric of left) {
      if (isMultiline(metric)) {
        pushLeft(flow);
        rows.push({ kind: 'full', left: [metric] });
        flow = [];
      } else {
        flow.push(metric);
      }
    }
    pushLeft(flow);
  }

  // 與 CLI 端 buildLeftFlowEntries 對齊：修剪左欄首尾多餘空白列，避免懸掛 n 造成雙端分裂
  while (rows.length > 0 && rows[0].kind === 'spacer') rows.shift();
  while (rows.length > 0 && rows.at(-1).kind === 'spacer') rows.pop();

  for (const right of rightCells.slice(rightIndex)) {
    if (right) rows.push({ kind: 'paired', left: [], right });
  }
  return { hasRightColumn, rows: [...rows, ...rightFooter] };
}

/**
 * 在左側分列與右側垂直欄之間移動或重排單一狀態區塊（純函式，回傳 { rows, rightItems }）。
 * 支援來源：'row'（左側列）、'right'（右側欄）、'drawer'（指標庫）；
 * 支援目標：'chip' | 'row' | 'between-rows' | 'new-row' | 'right-col' | 'right-chip'。
 * @param {string[][]} rows
 * @param {string[]} rightItems
 * @param {{ from: 'row' | 'right' | 'drawer', id: string, rowIdx?: number, colIdx?: number, rightIdx?: number }} payload
 * @param {{ kind: 'chip' | 'row' | 'between-rows' | 'new-row' | 'right-col' | 'right-chip', rowIdx?: number, colIdx?: number, rightIdx?: number, position?: 'before' | 'after' }} dropTarget
 * @returns {{ rows: string[][], rightItems: string[] }}
 */
export function moveBlockAcrossLayout(rows = [[]], rightItems = [], payload, dropTarget) {
  const nextRows = (Array.isArray(rows) ? rows : [[]]).map(r => (Array.isArray(r) ? [...r] : []));
  if (nextRows.length === 0) nextRows.push([]);
  const nextRight = Array.isArray(rightItems) ? [...rightItems] : [];

  const id = payload?.id;
  if (typeof id !== 'string' || !id || !dropTarget?.kind) {
    return { rows: nextRows, rightItems: nextRight };
  }

  const removeFromRows = (targetId) => {
    const cleaned = [];
    for (const r of nextRows) {
      const had = r.length > 0;
      const filtered = r.filter(x => x !== targetId);
      if (!had || filtered.length > 0) {
        cleaned.push(filtered);
      }
    }
    return cleaned.length > 0 ? cleaned : [[]];
  };

  if (dropTarget.kind === 'right-col' || dropTarget.kind === 'right-chip') {
    let workingRows = nextRows;
    let workingRight = nextRight;
    let insertIdx = dropTarget.kind === 'right-chip'
      ? (dropTarget.position === 'after' ? (dropTarget.rightIdx ?? 0) + 1 : (dropTarget.rightIdx ?? 0))
      : workingRight.length;

    if (payload.from === 'right') {
      const srcIdx = typeof payload.rightIdx === 'number' ? payload.rightIdx : workingRight.indexOf(id);
      if (srcIdx >= 0 && srcIdx < workingRight.length) {
        workingRight.splice(srcIdx, 1);
        if (dropTarget.kind === 'right-chip' && srcIdx < insertIdx) {
          insertIdx = Math.max(0, insertIdx - 1);
        }
      }
    } else {
      if (payload.from === 'row') {
        const srcRow = workingRows[payload.rowIdx];
        if (srcRow && typeof payload.colIdx === 'number' && srcRow[payload.colIdx] === id) {
          const had = srcRow.length > 0;
          srcRow.splice(payload.colIdx, 1);
          if (had && srcRow.length === 0 && workingRows.length > 1) {
            workingRows.splice(payload.rowIdx, 1);
          }
        } else {
          workingRows = removeFromRows(id);
        }
      } else if (payload.from === 'drawer') {
        workingRows = removeFromRows(id);
      }
      // 跨側去重：若右側欄已存在相同非 n 指標，先移除舊位再插入
      if (id !== 'n') {
        let existingIdx = workingRight.indexOf(id);
        while (existingIdx !== -1) {
          workingRight.splice(existingIdx, 1);
          if (dropTarget.kind === 'right-chip' && existingIdx < insertIdx) {
            insertIdx = Math.max(0, insertIdx - 1);
          }
          existingIdx = workingRight.indexOf(id);
        }
      }
    }

    const clamped = Math.max(0, Math.min(workingRight.length, insertIdx));
    workingRight.splice(clamped, 0, id);
    return {
      rows: workingRows.length > 0 ? workingRows : [[]],
      rightItems: workingRight
    };
  }

  // 目標為左側列（chip / row / between-rows / new-row）
  if (id === 'n') {
    return { rows: nextRows, rightItems: nextRight };
  }

  let workingRight = nextRight;
  let normalizedPayload = payload;
  if (payload.from === 'right') {
    const srcIdx = typeof payload.rightIdx === 'number' ? payload.rightIdx : workingRight.indexOf(id);
    if (srcIdx >= 0 && srcIdx < workingRight.length) {
      workingRight.splice(srcIdx, 1);
    }
    normalizedPayload = { from: 'drawer', id };
  } else if (payload.from === 'drawer') {
    workingRight = workingRight.filter(x => x !== id);
  }

  const updatedRows = moveBlockInRows(nextRows, normalizedPayload, dropTarget);
  return { rows: updatedRows, rightItems: workingRight };
}

/**
 * 判斷 MCP 工具回傳之 structuredContent 是否為完整的儀表板快照（排除 save-panel / save-both 僅含 layout 之儲存回應）。
 * @param {unknown} payload
 * @returns {boolean}
 */
export function isDashboardSnapshot(payload) {
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    payload.layout &&
    payload.registry &&
    Array.isArray(payload.registry.metrics) &&
    payload.renderedItems
  );
}
