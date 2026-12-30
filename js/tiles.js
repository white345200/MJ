/**
 * 台灣正宗 16 張麻將 — 牌組定義與視覺渲染 (144 張)
 */

const SUITS = {
  WAN: 'wan',       // 萬子 1-9
  TONG: 'tong',     // 筒子 1-9
  TIAO: 'tiao',     // 條子 1-9
  WIND: 'wind',     // 風牌 東南西北
  DRAGON: 'dragon', // 三元牌 中發白
  FLOWER: 'flower'  // 花牌 春夏秋冬梅蘭竹菊
};

const WIND_NAMES = ['東', '南', '西', '北'];
const NUM_ZH = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const DRAGON_NAMES = ['', '中', '發', '白'];
const FLOWER_NAMES = ['', '春', '夏', '秋', '冬', '梅', '蘭', '竹', '菊'];

/**
 * 產生標準 144 張台灣麻將牌
 * 每張牌結構: { id: number (0..143), code: string (e.g. 'wan_1'), suit, value, sortKey, isFlower, label }
 */
function createFullDeck() {
  const deck = [];
  let id = 0;

  // 萬、筒、條 各 1~9 x 4張 (108張)
  const numberedSuits = [
    { suit: SUITS.WAN, base: 100, suffix: '萬' },
    { suit: SUITS.TONG, base: 200, suffix: '筒' },
    { suit: SUITS.TIAO, base: 300, suffix: '條' }
  ];

  for (const s of numberedSuits) {
    for (let v = 1; v <= 9; v++) {
      for (let copy = 0; copy < 4; copy++) {
        deck.push({
          id: id++,
          code: `${s.suit}_${v}`,
          suit: s.suit,
          value: v,
          sortKey: s.base + v,
          isFlower: false,
          label: `${NUM_ZH[v]}${s.suffix}`
        });
      }
    }
  }

  // 風牌 東(1)南(2)西(3)北(4) x 4張 (16張)
  for (let v = 1; v <= 4; v++) {
    for (let copy = 0; copy < 4; copy++) {
      deck.push({
        id: id++,
        code: `wind_${v}`,
        suit: SUITS.WIND,
        value: v,
        sortKey: 400 + v,
        isFlower: false,
        label: WIND_NAMES[v - 1]
      });
    }
  }

  // 三元牌 中(1)發(2)白(3) x 4張 (12張)
  for (let v = 1; v <= 3; v++) {
    for (let copy = 0; copy < 4; copy++) {
      deck.push({
        id: id++,
        code: `dragon_${v}`,
        suit: SUITS.DRAGON,
        value: v,
        sortKey: 500 + v,
        isFlower: false,
        label: DRAGON_NAMES[v]
      });
    }
  }

  // 花牌 春(1)夏(2)秋(3)冬(4) 梅(5)蘭(6)竹(7)菊(8) x 1張 (8張)
  for (let v = 1; v <= 8; v++) {
    deck.push({
      id: id++,
      code: `flower_${v}`,
      suit: SUITS.FLOWER,
      value: v,
      sortKey: 600 + v,
      isFlower: true,
      label: FLOWER_NAMES[v]
    });
  }

  return deck;
}

/**
 * 透過 code 建立單張牌描述 (用於聽牌提示或結算顯示)
 */
function tileFromCode(code) {
  const [suit, valStr] = code.split('_');
  const value = parseInt(valStr, 10);
  let sortKey = 0;
  let label = '';
  if (suit === SUITS.WAN) { sortKey = 100 + value; label = `${NUM_ZH[value]}萬`; }
  else if (suit === SUITS.TONG) { sortKey = 200 + value; label = `${NUM_ZH[value]}筒`; }
  else if (suit === SUITS.TIAO) { sortKey = 300 + value; label = `${NUM_ZH[value]}條`; }
  else if (suit === SUITS.WIND) { sortKey = 400 + value; label = WIND_NAMES[value - 1]; }
  else if (suit === SUITS.DRAGON) { sortKey = 500 + value; label = DRAGON_NAMES[value]; }
  else if (suit === SUITS.FLOWER) { sortKey = 600 + value; label = FLOWER_NAMES[value]; }

  return {
    id: -1,
    code,
    suit,
    value,
    sortKey,
    isFlower: suit === SUITS.FLOWER,
    label
  };
}

function sortTiles(tiles) {
  return [...tiles].sort((a, b) => a.sortKey - b.sortKey || a.id - b.id);
}

/**
 * 取得牌面 HTML (精細繪製台灣麻將牌面，不依賴系統 emoji 字型)
 */
function renderTileFaceHTML(tile) {
  if (!tile) return '';
  const { suit, value } = tile;

  if (suit === SUITS.WAN) {
    return `
      <div class="tile-face tile-wan">
        <span class="wan-num">${NUM_ZH[value]}</span>
        <span class="wan-char">萬</span>
      </div>`;
  }

  if (suit === SUITS.TONG) {
    return `<div class="tile-face tile-tong">${renderTongSVG(value)}</div>`;
  }

  if (suit === SUITS.TIAO) {
    return `<div class="tile-face tile-tiao">${renderTiaoSVG(value)}</div>`;
  }

  if (suit === SUITS.WIND) {
    return `
      <div class="tile-face tile-wind">
        <span class="honor-char wind-char">${WIND_NAMES[value - 1]}</span>
      </div>`;
  }

  if (suit === SUITS.DRAGON) {
    if (value === 1) {
      return `<div class="tile-face tile-dragon"><span class="honor-char dragon-zhong">中</span></div>`;
    }
    if (value === 2) {
      return `<div class="tile-face tile-dragon"><span class="honor-char dragon-fa">發</span></div>`;
    }
    return `
      <div class="tile-face tile-dragon">
        <div class="dragon-bai-frame"></div>
      </div>`;
  }

  if (suit === SUITS.FLOWER) {
    const isSeason = value <= 4;
    const flowerNum = isSeason ? value : value - 4;
    const cls = isSeason ? 'flower-season' : 'flower-plant';
    return `
      <div class="tile-face tile-flower ${cls}">
        <span class="flower-num">${flowerNum}</span>
        <span class="flower-char">${FLOWER_NAMES[value]}</span>
      </div>`;
  }

  return `<div class="tile-face">${tile.label || ''}</div>`;
}

/**
 * 繪製筒子 SVG (1~9筒)
 */
function renderTongSVG(v) {
  const layouts = {
    1: [[20, 28, 12, '#c0392b', true]],
    2: [[20, 15, 7, '#1b4f72'], [20, 41, 7, '#1e8449']],
    3: [[11, 13, 6, '#1b4f72'], [20, 28, 6, '#c0392b'], [29, 43, 6, '#1e8449']],
    4: [[12, 16, 6.2, '#1b4f72'], [28, 16, 6.2, '#1e8449'], [12, 40, 6.2, '#1e8449'], [28, 40, 6.2, '#1b4f72']],
    5: [[11, 14, 5.5, '#1b4f72'], [29, 14, 5.5, '#1e8449'], [20, 28, 5.5, '#c0392b'], [11, 42, 5.5, '#1e8449'], [29, 42, 5.5, '#1b4f72']],
    6: [[12, 12, 5.4, '#1e8449'], [28, 12, 5.4, '#1e8449'], [12, 29, 5.4, '#c0392b'], [28, 29, 5.4, '#c0392b'], [12, 43, 5.4, '#c0392b'], [28, 43, 5.4, '#c0392b']],
    7: [[10, 11, 4.8, '#1e8449'], [20, 15, 4.8, '#1e8449'], [30, 19, 4.8, '#1e8449'], [12, 32, 4.8, '#c0392b'], [28, 32, 4.8, '#c0392b'], [12, 45, 4.8, '#c0392b'], [28, 45, 4.8, '#c0392b']],
    8: [[12, 10, 4.8, '#1b4f72'], [28, 10, 4.8, '#1b4f72'], [12, 22, 4.8, '#1b4f72'], [28, 22, 4.8, '#1b4f72'], [12, 34, 4.8, '#1b4f72'], [28, 34, 4.8, '#1b4f72'], [12, 46, 4.8, '#1b4f72'], [28, 46, 4.8, '#1b4f72']],
    9: [
      [9, 12, 4.7, '#1b4f72'], [20, 12, 4.7, '#1b4f72'], [31, 12, 4.7, '#1b4f72'],
      [9, 28, 4.7, '#c0392b'], [20, 28, 4.7, '#c0392b'], [31, 28, 4.7, '#c0392b'],
      [9, 44, 4.7, '#1e8449'], [20, 44, 4.7, '#1e8449'], [31, 44, 4.7, '#1e8449']
    ]
  };
  const circles = (layouts[v] || []).map(([cx, cy, r, color, big]) => {
    if (big) {
      return `
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#1e8449" stroke-width="2.6"/>
        <circle cx="${cx}" cy="${cy}" r="${r - 4}" fill="${color}" stroke="#f7dc6f" stroke-width="1.2"/>
        <circle cx="${cx}" cy="${cy}" r="3" fill="#fff"/>`;
    }
    return `
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>
      <circle cx="${cx}" cy="${cy}" r="${Math.max(1.5, r * 0.42)}" fill="none" stroke="#fff" stroke-width="1.1"/>`;
  }).join('');

  return `<svg viewBox="0 0 40 56" class="tile-svg">${circles}</svg>`;
}

/**
 * 繪製條子 SVG (1~9條)
 */
function renderTiaoSVG(v) {
  if (v === 1) {
    // 么雞 (簡潔精緻雀鳥圖騰)
    return `
      <svg viewBox="0 0 40 56" class="tile-svg">
        <ellipse cx="20" cy="31" rx="8" ry="12" fill="#1e8449"/>
        <circle cx="20" cy="17" r="5.5" fill="#1e8449"/>
        <polygon points="24,15 31,17 24,19" fill="#c0392b"/>
        <circle cx="21.5" cy="16" r="1.2" fill="#fff"/>
        <path d="M13 36 L8 46 L16 42 Z" fill="#c0392b"/>
        <path d="M27 36 L32 46 L24 42 Z" fill="#1b4f72"/>
        <line x1="17" y1="43" x2="15" y2="50" stroke="#c0392b" stroke-width="1.8"/>
        <line x1="23" y1="43" x2="25" y2="50" stroke="#c0392b" stroke-width="1.8"/>
      </svg>`;
  }

  const stick = (x, y, h, color) => `
    <rect x="${x - 2.3}" y="${y}" width="4.6" height="${h}" rx="2" fill="${color}"/>
    <line x1="${x}" y1="${y + 2}" x2="${x}" y2="${y + h - 2}" stroke="#fff" stroke-width="0.9" opacity="0.7"/>`;

  if (v === 8) {
    // 傳統台灣麻將八條：上方 M 形 (|/\ |)、下方 W 形 (|\/|)
    const angledStick = (x1, y1, x2, y2, color) => `
      <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="4.4" stroke-linecap="round"/>
      <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#fff" stroke-width="0.9" stroke-linecap="round" opacity="0.72"/>`;
    return `
      <svg viewBox="0 0 40 56" class="tile-svg">
        ${stick(8.5, 6, 19, '#1e8449')}
        ${stick(31.5, 6, 19, '#1e8449')}
        ${angledStick(20, 8.5, 13.5, 22.5, '#1b4f72')}
        ${angledStick(20, 8.5, 26.5, 22.5, '#1b4f72')}
        ${stick(8.5, 31, 19, '#1e8449')}
        ${stick(31.5, 31, 19, '#1e8449')}
        ${angledStick(13.5, 33.5, 20, 47.5, '#1b4f72')}
        ${angledStick(26.5, 33.5, 20, 47.5, '#1b4f72')}
      </svg>`;
  }

  const layouts = {
    2: [[20, 9, 16, '#1b4f72'], [20, 31, 16, '#1e8449']],
    3: [[20, 8, 16, '#1b4f72'], [12, 31, 16, '#1e8449'], [28, 31, 16, '#1e8449']],
    4: [[12, 9, 16, '#1b4f72'], [28, 9, 16, '#1e8449'], [12, 31, 16, '#1e8449'], [28, 31, 16, '#1b4f72']],
    5: [[10, 9, 16, '#1e8449'], [30, 9, 16, '#1b4f72'], [20, 20, 16, '#c0392b'], [10, 31, 16, '#1b4f72'], [30, 31, 16, '#1e8449']],
    6: [[10, 9, 16, '#1e8449'], [20, 9, 16, '#1e8449'], [30, 9, 16, '#1e8449'], [10, 31, 16, '#1b4f72'], [20, 31, 16, '#1b4f72'], [30, 31, 16, '#1b4f72']],
    7: [[20, 6, 13, '#c0392b'], [10, 22, 13, '#1e8449'], [20, 22, 13, '#1b4f72'], [30, 22, 13, '#1e8449'], [10, 38, 13, '#1e8449'], [20, 38, 13, '#1b4f72'], [30, 38, 13, '#1e8449']],
    9: [
      [10, 6, 13, '#1e8449'], [20, 6, 13, '#c0392b'], [30, 6, 13, '#1b4f72'],
      [10, 21.5, 13, '#1e8449'], [20, 21.5, 13, '#c0392b'], [30, 21.5, 13, '#1b4f72'],
      [10, 37, 13, '#1e8449'], [20, 37, 13, '#c0392b'], [30, 37, 13, '#1b4f72']
    ]
  };

  const sticks = (layouts[v] || []).map(([x, y, h, c]) => stick(x, y, h, c)).join('');
  return `<svg viewBox="0 0 40 56" class="tile-svg">${sticks}</svg>`;
}

/**
 * 所有 34 種非花牌 code (用於聽牌窮舉)
 */
const ALL_PLAYABLE_CODES = (() => {
  const codes = [];
  for (const suit of [SUITS.WAN, SUITS.TONG, SUITS.TIAO]) {
    for (let v = 1; v <= 9; v++) codes.push(`${suit}_${v}`);
  }
  for (let v = 1; v <= 4; v++) codes.push(`wind_${v}`);
  for (let v = 1; v <= 3; v++) codes.push(`dragon_${v}`);
  return codes;
})();

if (typeof window !== 'undefined') {
  window.MahjongTiles = {
    SUITS,
    WIND_NAMES,
    NUM_ZH,
    DRAGON_NAMES,
    FLOWER_NAMES,
    ALL_PLAYABLE_CODES,
    createFullDeck,
    tileFromCode,
    sortTiles,
    renderTileFaceHTML
  };
}
if (typeof module !== 'undefined') {
  module.exports = {
    SUITS,
    WIND_NAMES,
    NUM_ZH,
    DRAGON_NAMES,
    FLOWER_NAMES,
    ALL_PLAYABLE_CODES,
    createFullDeck,
    tileFromCode,
    sortTiles,
    renderTileFaceHTML
  };
}
