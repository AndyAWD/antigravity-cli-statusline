import { groupAdjacentItems } from '../metrics/layout-utils.mjs';
import { ADJACENT_PAIRS } from '../metrics/registry.mjs';
import { GRAY, RESET, getDisplayWidth, stripAnsi } from './ansi.mjs';
import { registerRenderer } from './index.mjs';

/**
 * 將相鄰且樣式一致的「數值 + 長條圖」指標自動合併為單一複合鍵（如 quota+bar）；
 * 若樣式衝突（如 text、emoji、nf 互異）則維持拆分顯示。
 * @param {string[]} items
 * @param {object|string} [itemStyles=undefined]
 * @param {string} [defaultStyle='text']
 * @returns {string[]}
 */
export function preprocessAdjacentItems(items, itemStyles = undefined, defaultStyle = 'text') {
  if (!Array.isArray(items)) return [];
  if (typeof itemStyles === 'string') {
    defaultStyle = itemStyles;
    itemStyles = undefined;
  }
  return groupAdjacentItems(items, itemStyles, defaultStyle, ADJACENT_PAIRS, { strictR27: true }).map(g => g.key);
}

function splitRightColumnFlow(rightItems, activeDict, itemStyles, defaultStyle) {
  const cells = [];
  const fullWidthLines = [];
  for (const item of preprocessAdjacentItems(rightItems || [], itemStyles, defaultStyle)) {
    if (item === 'n' || item === 'newline') {
      cells.push(null);
      continue;
    }
    const text = activeDict?.[item];
    if (!text) continue;
    if (text.includes('\n')) {
      fullWidthLines.push(...text.split(/\r?\n/).filter(Boolean));
    } else {
      cells.push(text);
    }
  }
  while (cells.length > 0 && cells.at(-1) === null) cells.pop();
  return { cells, fullWidthLines };
}

/**
 * 將右側指標轉成單欄儲存格（合併長條圖，'n' 表示跳列；多行區塊不佔右欄）。
 * @returns {Array<string|null>}
 */
export function buildRightColumnCells(rightItems, activeDict, itemStyles = undefined, defaultStyle = 'text') {
  return splitRightColumnFlow(rightItems, activeDict, itemStyles, defaultStyle).cells;
}

const RIGHT_COLUMN_DIVIDER = `${GRAY}│${RESET} `;
const textWidth = (text) => getDisplayWidth(stripAnsi(text));

function measureRightColumn(rightCells, divider = RIGHT_COLUMN_DIVIDER) {
  const dividerWidth = textWidth(divider);
  return rightCells.reduce((width, cell) => (
    cell ? Math.max(width, dividerWidth + textWidth(cell)) : width
  ), 0);
}

/**
 * 左側折行只用可與右欄配對的邏輯列索引；空白分隔列和多行區塊不佔索引。
 * @returns {Array<{ text: string, fullWidth: boolean, isSpacer?: boolean }>}
 */
function buildLeftFlowEntries(footerItems, activeDict, baseWidth, itemStyles, defaultStyle, rightColumn) {
  const entries = [];
  let currentLine = '';
  let logicalRowIdx = 0;
  let rowSkippedEmpty = false;

  const flushLine = () => {
    if (!currentLine) return;
    entries.push({ text: currentLine, fullWidth: false });
    // 無法並排的超長單一指標也不消耗右格，留給下一個能容納該右格的左列。
    if (!rightColumn?.cells[logicalRowIdx] || textWidth(currentLine) <= rightColumn.leftFitWidth) {
      logicalRowIdx++;
    }
    currentLine = '';
  };

  for (const item of preprocessAdjacentItems(footerItems || [], itemStyles, defaultStyle)) {
    if (item === 'n' || item === 'newline') {
      if (currentLine) {
        flushLine();
      } else if (!rowSkippedEmpty) {
        entries.push({ text: ' ', fullWidth: false, isSpacer: true });
      }
      rowSkippedEmpty = false;
      continue;
    }

    const text = activeDict?.[item];
    if (!text) {
      rowSkippedEmpty = true;
      continue;
    }
    rowSkippedEmpty = false;

    if (text.includes('\n')) {
      flushLine();
      for (const blockLine of text.split(/\r?\n/)) {
        if (blockLine) entries.push({ text: blockLine, fullWidth: true });
      }
      continue;
    }

    const toAdd = currentLine ? ` ${RIGHT_COLUMN_DIVIDER}${text}` : text;
    const wrapWidth = rightColumn?.cells[logicalRowIdx] ? rightColumn.leftWrapWidth : baseWidth;
    if (currentLine && textWidth(currentLine) + textWidth(toAdd) > wrapWidth) {
      flushLine();
      currentLine = text;
    } else {
      currentLine += toAdd;
    }
  }
  flushLine();

  while (entries.length > 0 && stripAnsi(entries[0].text).trim() === '') entries.shift();
  while (entries.length > 0 && stripAnsi(entries.at(-1).text).trim() === '') entries.pop();

  return entries;
}

/**
 * 右欄各列共用最大欄寬，灰色竪線和指標固定在同一位置。
 * @param {Array<{ text: string, fullWidth: boolean, isSpacer?: boolean }>} leftEntries
 * @param {Array<string|null>} rightCells
 * @param {number} canvasWidth
 * @param {string} [divider]
 * @returns {string[]}
 */
export function composeSideBySideLines(leftEntries, rightCells, canvasWidth, divider = RIGHT_COLUMN_DIVIDER) {
  const rightBlockWidth = measureRightColumn(rightCells, divider);
  if (rightBlockWidth === 0) return leftEntries.map(e => e.text);

  const composed = [];
  let rightIdx = 0;

  for (const entry of leftEntries) {
    if (rightIdx >= rightCells.length || entry.fullWidth || entry.isSpacer) {
      composed.push(entry.text);
      continue;
    }
    const cell = rightCells[rightIdx];
    if (cell === null) {
      composed.push(entry.text);
      rightIdx++;
      continue;
    }

    const leftStr = stripAnsi(entry.text).trim() ? entry.text : '';
    const leftW = textWidth(leftStr);
    const minGap = leftStr ? 1 : 0;
    const spaces = canvasWidth - rightBlockWidth - leftW;

    if (spaces >= minGap) {
      composed.push(`${leftStr}${' '.repeat(spaces)}${divider}${cell}`);
      rightIdx++;
    } else {
      composed.push(entry.text);
    }
  }

  while (rightIdx < rightCells.length) {
    const cell = rightCells[rightIdx++];
    if (cell === null) continue;
    if (rightBlockWidth <= canvasWidth) {
      composed.push(`${' '.repeat(canvasWidth - rightBlockWidth)}${divider}${cell}`);
    } else {
      composed.push(cell);
    }
  }

  return composed;
}

function wrapCellsInline(cells, wrapWidth) {
  const out = [];
  let cur = '';
  for (const cell of cells) {
    if (typeof cell !== 'string' || !cell) continue;
    const toAdd = cur === '' ? cell : ` ${GRAY}│${RESET} ${cell}`;
    if (cur !== '' && getDisplayWidth(stripAnsi(cur)) + getDisplayWidth(stripAnsi(toAdd)) > wrapWidth) {
      out.push(cur);
      cur = cell;
    } else {
      cur += toAdd;
    }
  }
  if (cur !== '') out.push(cur);
  return out;
}

const MIN_LEFT_WRAP_FOR_SIDE_BY_SIDE = 28;

/**
 * 依終端寬度與換行設定將指標字典組裝並輸出至標準輸出（支援單一右側垂直欄固定竪線對齊；空白或無效設定時安全退回 ? for shortcuts 列）。
 * @param {string[]} footerItems
 * @param {Record<string, string>} activeDict
 * @param {number} termWidth
 * @param {string} [fallbackModel]
 * @param {object} [itemStyles=undefined]
 * @param {string} [defaultStyle='text']
 * @param {string[]} [extraLines=[]]
 * @param {string[]} [rightItems=[]]
 * @param {number} [rightEdgeWidth=undefined]
 * @returns {string[]}
 */
export function renderStatusLine(
  footerItems,
  activeDict,
  termWidth,
  fallbackModel,
  itemStyles = undefined,
  defaultStyle = 'text',
  extraLines = [],
  rightItems = [],
  rightEdgeWidth = undefined
) {
  const baseWidth = termWidth || 80;
  const { cells: rightCells, fullWidthLines } = splitRightColumnFlow(rightItems, activeDict, itemStyles, defaultStyle);
  const canvasWidth = Number.isFinite(rightEdgeWidth) && rightEdgeWidth > 0 ? Math.floor(rightEdgeWidth) : baseWidth;
  const rightBlockWidth = measureRightColumn(rightCells);
  const leftWrapWidth = Math.min(baseWidth, canvasWidth - rightBlockWidth - 2);
  const canPairWithLeft = rightBlockWidth > 0 &&
    leftWrapWidth >= MIN_LEFT_WRAP_FOR_SIDE_BY_SIDE &&
    rightBlockWidth <= Math.floor(canvasWidth * 0.55);
  const rightColumn = canPairWithLeft
    ? { cells: rightCells, leftWrapWidth, leftFitWidth: canvasWidth - rightBlockWidth - 1 }
    : null;

  const leftEntries = buildLeftFlowEntries(footerItems, activeDict, baseWidth, itemStyles, defaultStyle, rightColumn);
  const useRightColumn = Boolean(
    rightColumn ||
    (leftEntries.length === 0 && rightBlockWidth > 0 && rightBlockWidth <= canvasWidth)
  );
  const lines = useRightColumn
    ? composeSideBySideLines(leftEntries, rightCells, canvasWidth)
    : [...leftEntries.map(e => e.text), ...wrapCellsInline(rightCells, baseWidth)];
  lines.push(...fullWidthLines);

  // 防禦：若渲染結果為空或全部為空白行（例如 footerItems 為空、僅有換行、或所有指標皆無內容），回退輸出退讓模式，絕不回傳空陣列或空白行
  let usedFallback = false;
  if (lines.length === 0 || lines.every(l => stripAnsi(l).trim() === '')) {
    usedFallback = true;
    lines.length = 0;
    const leftText = '? for shortcuts';
    const rawModel = activeDict?.['model-name'] ? stripAnsi(activeDict['model-name']).replace(/^(?:🤖\s*|[\uE000-\uF8FF]\s*|[^:]+:\s*)/, '') : '';
    const rightText = fallbackModel || rawModel || 'Gemini 3.5 Flash (High)';
    const width = termWidth || 80;
    const spacesCount = Math.max(1, width - getDisplayWidth(leftText) - getDisplayWidth(rightText) - 1);
    const fallbackLine = `${leftText}${' '.repeat(spacesCount)}${rightText}`;
    lines.push(fallbackLine);
  }

  if (!usedFallback && Array.isArray(extraLines) && extraLines.length > 0) {
    for (const extra of extraLines) {
      if (typeof extra === 'string' && extra.length > 0) {
        lines.push(extra);
      }
    }
  }

  console.log(lines.join('\n'));
  return lines;
}

/**
 * 標準版狀態列渲染器（支援物件上下文參數或舊版位置參數呼叫）。
 * @param {object|string[]} [ctx={}]
 * @returns {string[]}
 */
export function standardRenderer(ctx = {}, ...rest) {
  if (Array.isArray(ctx)) {
    return renderStatusLine(ctx, ...rest);
  }
  const {
    footerItems = [],
    rightItems = [],
    activeDict = {},
    termWidth,
    rightEdgeWidth,
    fallbackModel,
    itemStyles,
    defaultStyle = 'text',
    extraLines = []
  } = ctx || {};
  return renderStatusLine(
    footerItems,
    activeDict,
    termWidth,
    fallbackModel,
    itemStyles,
    defaultStyle,
    extraLines,
    rightItems,
    rightEdgeWidth
  );
}

registerRenderer('standard', standardRenderer);
