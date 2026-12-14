import { normalizeLabelStyle } from '../core/normalize.mjs';
import { ADJACENT_PAIRS, ALL_STANDARD_METRIC_IDS } from './registry.mjs';

const STANDARD_METRICS = new Set(ALL_STANDARD_METRIC_IDS);

/**
 * 正規化單一右側欄：只保留標準指標與內部的空列佔位，左欄優先去重。
 * @param {unknown} items
 * @param {Iterable<string>} [leftItems=[]]
 * @returns {string[]}
 */
export function normalizeRightItems(items, leftItems = []) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  if (typeof leftItems?.[Symbol.iterator] === 'function') {
    for (const item of leftItems) {
      if (typeof item === 'string') seen.add(item.trim().toLowerCase());
    }
  }

  const normalized = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const id = item.trim().toLowerCase();
    if (id === 'n' || id === 'newline') {
      normalized.push('n');
    } else if (STANDARD_METRICS.has(id) && !seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }
  while (normalized.at(-1) === 'n') normalized.pop();
  return normalized;
}

/**
 * 計算單一指標的有效顯示樣式（支援嚴格 CLI R27 語意或寬鬆預設退讓）。
 * @param {string} item
 * @param {object|undefined|null} itemStyles
 * @param {string} [defaultStyle='text']
 * @param {boolean} [strictR27=true]
 * @returns {'text'|'emoji'|'nf'}
 */
export function resolveItemEffectiveStyle(item, itemStyles, defaultStyle = 'text', strictR27 = true) {
  if (itemStyles && typeof itemStyles === 'object' && !Array.isArray(itemStyles)) {
    if (itemStyles[item]) {
      return normalizeLabelStyle(itemStyles[item]);
    }
    if (strictR27) {
      return 'text';
    }
  }
  return normalizeLabelStyle(defaultStyle || 'text');
}

/**
 * 將相鄰且樣式一致的「數值 + 長條圖」指標合併為單一複合群組；樣式衝突則拆分顯示。
 * 供 CLI（standard.mjs）與 Antigravity 2.0（drag-rows.js）共用。
 * @param {string[]} items
 * @param {object|undefined|null} [itemStyles]
 * @param {string} [defaultStyle='text']
 * @param {Array<{ val: string, bar: string, merged: string }>} [adjacentPairs=ADJACENT_PAIRS]
 * @param {{ strictR27?: boolean }} [options={}]
 * @returns {Array<{ key: string, ids: string[], style: 'text'|'emoji'|'nf', merged: boolean }>}
 */
export function groupAdjacentItems(
  items = [],
  itemStyles = undefined,
  defaultStyle = 'text',
  adjacentPairs = ADJACENT_PAIRS,
  options = {}
) {
  if (!Array.isArray(items)) return [];
  const pairs = Array.isArray(adjacentPairs) && adjacentPairs.length > 0 ? adjacentPairs : ADJACENT_PAIRS;
  const strictR27 = options?.strictR27 !== false;

  const groups = [];
  for (let i = 0; i < items.length; i++) {
    const cur = items[i];
    const next = items[i + 1];
    const curStyle = resolveItemEffectiveStyle(cur, itemStyles, defaultStyle, strictR27);

    if (next) {
      const match = pairs.find(p =>
        (cur === p.val && next === p.bar) || (cur === p.bar && next === p.val)
      );
      if (match) {
        const nextStyle = resolveItemEffectiveStyle(next, itemStyles, defaultStyle, strictR27);
        if (curStyle === nextStyle) {
          groups.push({
            key: match.merged,
            ids: [cur, next],
            style: curStyle,
            merged: true
          });
          i++;
          continue;
        }
      }
    }

    groups.push({
      key: cur,
      ids: [cur],
      style: curStyle,
      merged: false
    });
  }
  return groups;
}

/**
 * 產生人類可讀之排序語法（英文識別碼版與序號版）。
 * 供 MCP 後端（cli-settings-bridge.mjs）與 Antigravity 2.0 前端（main.js）共用。
 * @param {string[]} [items=[]]
 * @param {Record<string, string>} [itemStyles={}]
 * @param {string} [labelStyle='text']
 * @param {string[]} [metricIds=ALL_STANDARD_METRIC_IDS]
 * @param {string[]} [rightItems=[]]
 * @returns {{ idExpression: string, numericExpression: string }}
 */
export function formatOrderExpressions(
  items = [],
  itemStyles = {},
  labelStyle = 'text',
  metricIds = ALL_STANDARD_METRIC_IDS,
  rightItems = []
) {
  const ids = Array.isArray(metricIds) && metricIds.length > 0 ? metricIds : ALL_STANDARD_METRIC_IDS;
  const indexMap = new Map(ids.map((id, idx) => [id, idx + 1]));

  const formatSection = (list) => {
    const idParts = [];
    const numParts = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (item === 'n' || item === 'newline') {
        idParts.push('n');
        numParts.push('n');
        continue;
      }
      const effective = normalizeLabelStyle((itemStyles && itemStyles[item]) ? itemStyles[item] : labelStyle);
      const prefixId = effective === 'emoji' ? `e:${item}` : (effective === 'nf' ? `nf:${item}` : item);
      idParts.push(prefixId);
      const num = indexMap.get(item);
      if (num) {
        numParts.push(effective === 'emoji' ? `e${num}` : (effective === 'nf' ? `nf${num}` : String(num)));
      }
    }
    return {
      idStr: idParts.join(', '),
      numStr: numParts.join(', ')
    };
  };

  const left = formatSection(items);
  const rightList = normalizeRightItems(rightItems, items);
  if (rightList.length === 0) {
    return {
      idExpression: left.idStr,
      numericExpression: left.numStr
    };
  }

  const right = formatSection(rightList);
  const combine = (l, r) => {
    if (!r) return l;
    if (!l) return `r, ${r}`;
    return `${l}, r, ${r}`;
  };
  return {
    idExpression: combine(left.idStr, right.idStr),
    numericExpression: combine(left.numStr, right.numStr)
  };
}
