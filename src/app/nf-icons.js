export const NF_SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * 對應 NERD_FONT_MAP 全部 35 個唯一 BMP PUA 碼點的內嵌 24×24 向量圖元定義，
 * 讓 Antigravity 2.0 WebView 在未安裝 Nerd Font 字型的系統上也能零相依渲染圖示。
 * @type {Record<string, Array<[string, Record<string, string|number>]>>}
 */
export const NF_ICON_SPECS = Object.freeze({
  // model-name (nf-fa-robot)
  '\uEE0D': [
    ['line', { x1: 12, y1: 3, x2: 12, y2: 7 }],
    ['circle', { cx: 12, cy: 2.5, r: 1, fill: 'currentColor', stroke: 'none' }],
    ['rect', { x: 4, y: 7, width: 16, height: 13, rx: 3 }],
    ['line', { x1: 2, y1: 12, x2: 4, y2: 12 }],
    ['line', { x1: 20, y1: 12, x2: 22, y2: 12 }],
    ['circle', { cx: 9, cy: 13, r: 1.3, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 15, cy: 13, r: 1.3, fill: 'currentColor', stroke: 'none' }],
    ['line', { x1: 9, y1: 17, x2: 15, y2: 17 }]
  ],
  // agent-profile (nf-fa-id_card)
  '\uF2C2': [
    ['rect', { x: 2, y: 5, width: 20, height: 14, rx: 2 }],
    ['circle', { cx: 8, cy: 10.5, r: 2 }],
    ['path', { d: 'M5.5 16c.6-1.5 1.8-2.2 2.5-2.2s1.9.7 2.5 2.2' }],
    ['line', { x1: 14, y1: 10, x2: 19, y2: 10 }],
    ['line', { x1: 14, y1: 14, x2: 18, y2: 14 }]
  ],
  // agent-state (nf-fa-bolt)
  '\uF0E7': [
    ['polygon', { points: '13 2 4 14 11 14 10 22 20 10 13 10 13 2', fill: 'currentColor', 'stroke-width': 1.5 }]
  ],
  // mode (nf-fa-gear)
  '\uF013': [
    ['circle', { cx: 12, cy: 12, r: 3 }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }]
  ],
  // active-model (nf-fa-magic)
  '\uF0D0': [
    ['path', { d: 'M3 21 15 9' }],
    ['path', { d: 'M15 4V2' }],
    ['path', { d: 'M15 16v-2' }],
    ['path', { d: 'M8 9h2' }],
    ['path', { d: 'M20 9h2' }],
    ['path', { d: 'M17.8 6.2 19 5' }],
    ['path', { d: 'M17.8 11.8 19 13' }],
    ['path', { d: 'M12.2 6.2 11 5' }]
  ],
  // quota / quota-bar (nf-fa-battery_full)
  '\uF240': [
    ['rect', { x: 2, y: 7, width: 17, height: 10, rx: 2 }],
    ['line', { x1: 22, y1: 10, x2: 22, y2: 14 }],
    ['rect', { x: 5, y: 10, width: 11, height: 4, rx: 0.5, fill: 'currentColor', stroke: 'none' }]
  ],
  // quota-reset-countdown (nf-fa-hourglass_half)
  '\uF252': [
    ['line', { x1: 5, y1: 2, x2: 19, y2: 2 }],
    ['line', { x1: 5, y1: 22, x2: 19, y2: 22 }],
    ['path', { d: 'M7 2v4.5a5 5 0 0 0 2.2 4.1L12 12l2.8-1.4A5 5 0 0 0 17 6.5V2' }],
    ['path', { d: 'M7 22v-4.5a5 5 0 0 1 2.2-4.1L12 12l2.8 1.4A5 5 0 0 1 17 17.5V22' }],
    ['polygon', { points: '9 20 15 20 12 16', fill: 'currentColor', stroke: 'none' }]
  ],
  // quota-reset-time (nf-fa-clock)
  '\uF017': [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['polyline', { points: '12 7 12 12 15.5 14' }]
  ],
  // quota-weekly / quota-weekly-bar (nf-fa-calendar)
  '\uF073': [
    ['rect', { x: 3, y: 4, width: 18, height: 18, rx: 2 }],
    ['line', { x1: 8, y1: 2, x2: 8, y2: 6 }],
    ['line', { x1: 16, y1: 2, x2: 16, y2: 6 }],
    ['line', { x1: 3, y1: 10, x2: 21, y2: 10 }]
  ],
  // quota-weekly-countdown (nf-fa-stopwatch)
  '\uF2F2': [
    ['line', { x1: 10, y1: 2, x2: 14, y2: 2 }],
    ['line', { x1: 19, y1: 6, x2: 21, y2: 8 }],
    ['circle', { cx: 12, cy: 14, r: 8 }],
    ['line', { x1: 12, y1: 14, x2: 15, y2: 11 }]
  ],
  // quota-weekly-reset-time (nf-fa-calendar_check)
  '\uF274': [
    ['rect', { x: 3, y: 4, width: 18, height: 18, rx: 2 }],
    ['line', { x1: 8, y1: 2, x2: 8, y2: 6 }],
    ['line', { x1: 16, y1: 2, x2: 16, y2: 6 }],
    ['line', { x1: 3, y1: 10, x2: 21, y2: 10 }],
    ['polyline', { points: '9 16 11 18 15.5 13.5' }]
  ],
  // plan-tier (nf-fa-gem)
  '\uF219': [
    ['polygon', { points: '6 3 18 3 22 9 12 21 2 9' }],
    ['line', { x1: 2, y1: 9, x2: 22, y2: 9 }],
    ['polyline', { points: '12 21 8 9 10 3' }],
    ['polyline', { points: '12 21 16 9 14 3' }]
  ],
  // account-email (nf-fa-envelope)
  '\uF0E0': [
    ['rect', { x: 2, y: 4, width: 20, height: 16, rx: 2 }],
    ['polyline', { points: '2 6 12 13 22 6' }]
  ],
  // context-used / context-used-bar (nf-fa-brain)
  '\uEE9C': [
    ['path', { d: 'M9.5 4a3.5 3.5 0 0 0-3.2 2.1A3.5 3.5 0 0 0 4 9.5a3.5 3.5 0 0 0 1 2.4A3.5 3.5 0 0 0 4 14.5 3.5 3.5 0 0 0 7.5 18H9a2.5 2.5 0 0 0 3 2V6.5A2.5 2.5 0 0 0 9.5 4z' }],
    ['path', { d: 'M14.5 4a3.5 3.5 0 0 1 3.2 2.1A3.5 3.5 0 0 1 20 9.5a3.5 3.5 0 0 1-1 2.4A3.5 3.5 0 0 1 20 14.5 3.5 3.5 0 0 1 16.5 18H15a2.5 2.5 0 0 1-3 2V6.5A2.5 2.5 0 0 1 14.5 4z' }],
    ['path', { d: 'M9 10.5c-1 0-1.8-.6-2-1.5' }],
    ['path', { d: 'M15 10.5c1 0 1.8-.6 2-1.5' }]
  ],
  // token-count / token-count-bar (nf-fa-coins)
  '\uEDE8': [
    ['circle', { cx: 8.5, cy: 8.5, r: 5.5 }],
    ['path', { d: 'M18.1 10.4A5.5 5.5 0 1 1 10.4 18.1' }],
    ['line', { x1: 8.5, y1: 6.5, x2: 8.5, y2: 10.5 }],
    ['path', { d: 'M15.5 13.5v3' }]
  ],
  // cache-hit / cache-hit-bar (nf-fa-bullseye)
  '\uF140': [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['circle', { cx: 12, cy: 12, r: 5 }],
    ['circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }]
  ],
  // cache-hit-total / cache-hit-total-bar (nf-fa-chart_bar)
  '\uF080': [
    ['polyline', { points: '3 3 3 21 21 21' }],
    ['rect', { x: 7, y: 13, width: 3, height: 5, fill: 'currentColor', stroke: 'none' }],
    ['rect', { x: 12, y: 9, width: 3, height: 9, fill: 'currentColor', stroke: 'none' }],
    ['rect', { x: 17, y: 5, width: 3, height: 13, fill: 'currentColor', stroke: 'none' }]
  ],
  // project-path (nf-fa-folder)
  '\uF07B': [
    ['path', { d: 'M3 7a2 2 0 0 1 2-2h4.6a2 2 0 0 1 1.6.8l1.2 1.6a2 2 0 0 0 1.6.8H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z' }]
  ],
  // project-full-path (nf-fa-map_marker)
  '\uF041': [
    ['path', { d: 'M12 21s7-6.2 7-11.5a7 7 0 1 0-14 0C5 14.8 12 21 12 21z' }],
    ['circle', { cx: 12, cy: 9.5, r: 2.5 }]
  ],
  // git-branch (nf-fa-code_branch)
  '\uF126': [
    ['circle', { cx: 6, cy: 6, r: 2.5 }],
    ['circle', { cx: 18, cy: 6, r: 2.5 }],
    ['circle', { cx: 6, cy: 18, r: 2.5 }],
    ['line', { x1: 6, y1: 8.5, x2: 6, y2: 15.5 }],
    ['path', { d: 'M18 8.5c0 4.5-6 4-12 6.5' }]
  ],
  // vcs-dirty (nf-cod-diff)
  '\uEAE1': [
    ['line', { x1: 12, y1: 4, x2: 12, y2: 12 }],
    ['line', { x1: 8, y1: 8, x2: 16, y2: 8 }],
    ['line', { x1: 8, y1: 18, x2: 16, y2: 18 }]
  ],
  // vcs-type (nf-fa-box_archive)
  '\uF187': [
    ['rect', { x: 2, y: 4, width: 20, height: 4, rx: 1 }],
    ['path', { d: 'M4 8v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8' }],
    ['line', { x1: 10, y1: 13, x2: 14, y2: 13 }]
  ],
  // memory-usage (nf-fa-memory)
  '\uEFC5': [
    ['rect', { x: 5, y: 6, width: 14, height: 12, rx: 2 }],
    ['rect', { x: 9, y: 10, width: 6, height: 4 }],
    ['line', { x1: 9, y1: 3, x2: 9, y2: 6 }],
    ['line', { x1: 15, y1: 3, x2: 15, y2: 6 }],
    ['line', { x1: 9, y1: 18, x2: 9, y2: 21 }],
    ['line', { x1: 15, y1: 18, x2: 15, y2: 21 }],
    ['line', { x1: 2, y1: 10, x2: 5, y2: 10 }],
    ['line', { x1: 2, y1: 14, x2: 5, y2: 14 }],
    ['line', { x1: 19, y1: 10, x2: 22, y2: 10 }],
    ['line', { x1: 19, y1: 14, x2: 22, y2: 14 }]
  ],
  // cli-version (nf-fa-rocket)
  '\uF135': [
    ['path', { d: 'M14.5 4.5C17 2.8 19.5 2.5 21 3c.5 1.5.2 4-1.5 6.5L13 16l-5-5 6.5-6.5z' }],
    ['path', { d: 'M9 12 4.5 12.5 3 15l4 1' }],
    ['path', { d: 'M12 15l-.5 4.5L9 21l-1-4' }],
    ['path', { d: 'M5.5 18.5c-1.5 1.5-2 2.5-2 2.5s1-.5 2.5-2' }],
    ['circle', { cx: 15.5, cy: 8.5, r: 1.3, fill: 'currentColor', stroke: 'none' }]
  ],
  // conversation-id (nf-fa-comment)
  '\uF075': [
    ['path', { d: 'M21 11.5a8.5 8.5 0 0 1-8.5 8.5 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 1 1 17 0z' }]
  ],
  // conversation-title (nf-fa-pen_to_square)
  '\uF044': [
    ['path', { d: 'M11 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-6' }],
    ['path', { d: 'M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z' }]
  ],
  // sandbox-status (nf-fa-shield)
  '\uF132': [
    ['path', { d: 'M12 2 4 5v6c0 5.3 3.4 9.8 8 11 4.6-1.2 8-5.7 8-11V5l-8-3z' }]
  ],
  // tool-confirmation (nf-fa-bell)
  '\uF0F3': [
    ['path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9' }],
    ['path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }]
  ],
  // pending-input (nf-fa-inbox)
  '\uF01C': [
    ['path', { d: 'M22 12h-6l-2 3h-4l-2-3H2' }],
    ['path', { d: 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }]
  ],
  // background-tasks (nf-fa-arrows_rotate)
  '\uF021': [
    ['path', { d: 'M21 12a9 9 0 0 0-15.5-6.3L3 8' }],
    ['polyline', { points: '3 3 3 8 8 8' }],
    ['path', { d: 'M3 12a9 9 0 0 0 15.5 6.3L21 16' }],
    ['polyline', { points: '16 16 21 16 21 21' }]
  ],
  // subagents (nf-fa-users)
  '\uF0C0': [
    ['circle', { cx: 9, cy: 7, r: 3.5 }],
    ['path', { d: 'M2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1' }],
    ['path', { d: 'M16 4.2a3.5 3.5 0 0 1 0 6.6' }],
    ['path', { d: 'M22 20v-1a5 5 0 0 0-3-4.6' }]
  ],
  // artifacts (nf-fa-file_lines)
  '\uF15C': [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
    ['line', { x1: 8, y1: 13, x2: 16, y2: 13 }],
    ['line', { x1: 8, y1: 17, x2: 16, y2: 17 }],
    ['line', { x1: 8, y1: 9, x2: 10, y2: 9 }]
  ],
  // plugin-version (nf-fa-puzzle_piece)
  '\uF12E': [
    ['path', { d: 'M19 11h-1V7a2 2 0 0 0-2-2h-3V4a2 2 0 1 0-4 0v1H6a2 2 0 0 0-2 2v3h1a2 2 0 1 1 0 4H4v3a2 2 0 0 0 2 2h3v-1a2 2 0 1 1 4 0v1h3a2 2 0 0 0 2-2v-3h1a2 2 0 1 0 0-4z' }]
  ],
  // plugin-update (nf-fa-circle_arrow_up)
  '\uF0AA': [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['polyline', { points: '8 12 12 8 16 12' }],
    ['line', { x1: 12, y1: 16, x2: 12, y2: 8 }]
  ],
  // app-version (nf-fa-laptop)
  '\uF109': [
    ['rect', { x: 4, y: 4, width: 16, height: 11, rx: 1.5 }],
    ['path', { d: 'M2 19h20' }]
  ]
});

/**
 * 依 Nerd Font BMP PUA 單一字元建立對應的內嵌 SVG 元素。
 * @param {string} glyph
 * @param {Document|null} [doc]
 * @returns {SVGSVGElement|null}
 */
export function createNfSvgElement(glyph, doc = typeof document !== 'undefined' ? document : null) {
  const primitives = NF_ICON_SPECS[glyph];
  if (!doc || !primitives) return null;

  const svg = doc.createElementNS(NF_SVG_NS, 'svg');
  svg.setAttribute('class', 'nf-glyph nf-svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '1em');
  svg.setAttribute('height', '1em');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  for (const [tag, attrs] of primitives) {
    const child = doc.createElementNS(NF_SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      child.setAttribute(k, String(v));
    }
    svg.appendChild(child);
  }
  return svg;
}
