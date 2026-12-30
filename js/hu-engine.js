/**
 * 台灣正宗 16 張麻將 — 胡牌判定、聽牌偵測、正宗台灣算台引擎
 */

(function (global) {
  const Tiles = typeof module !== 'undefined' ? require('./tiles.js') : global.MahjongTiles;
  const { SUITS, ALL_PLAYABLE_CODES, WIND_NAMES, DRAGON_NAMES } = Tiles;

  /**
   * 將牌組轉換為 code -> count 的表
   */
  function countByCode(tiles) {
    const counts = {};
    for (const t of tiles) {
      const code = typeof t === 'string' ? t : t.code;
      counts[code] = (counts[code] || 0) + 1;
    }
    return counts;
  }

  /**
   * 拆解手牌成標準面子 (順子/刻子) + 1 對將眼
   * 回傳所有合法的拆解方案: [{ eye: code, melds: [{ type: 'chow'|'pong', tiles: [c1,c2,c3] }] }]
   */
  function decomposeStandardHand(handTiles, expectedMeldCount) {
    const counts = countByCode(handTiles);
    const results = [];
    const distinctCodes = Object.keys(counts).sort();

    function extractMelds(remCounts, meldsAcc) {
      if (meldsAcc.length === expectedMeldCount) {
        // 檢查是否全部清空
        for (const k in remCounts) {
          if (remCounts[k] > 0) return;
        }
        results.push({ eye: currentEye, melds: [...meldsAcc] });
        return;
      }

      // 找第一個 count > 0 的牌 (依 suit + value 排序)
      let firstCode = null;
      for (const c of ALL_PLAYABLE_CODES) {
        if (remCounts[c] > 0) {
          firstCode = c;
          break;
        }
      }
      if (!firstCode) return;

      // 嘗試刻子
      if (remCounts[firstCode] >= 3) {
        remCounts[firstCode] -= 3;
        meldsAcc.push({ type: 'pong', tiles: [firstCode, firstCode, firstCode], concealed: true });
        extractMelds(remCounts, meldsAcc);
        meldsAcc.pop();
        remCounts[firstCode] += 3;
      }

      // 嘗試順子 (僅萬筒條)
      const [suit, valStr] = firstCode.split('_');
      const val = parseInt(valStr, 10);
      if ((suit === SUITS.WAN || suit === SUITS.TONG || suit === SUITS.TIAO) && val <= 7) {
        const c2 = `${suit}_${val + 1}`;
        const c3 = `${suit}_${val + 2}`;
        if (remCounts[c2] > 0 && remCounts[c3] > 0) {
          remCounts[firstCode]--;
          remCounts[c2]--;
          remCounts[c3]--;
          meldsAcc.push({ type: 'chow', tiles: [firstCode, c2, c3], concealed: true });
          extractMelds(remCounts, meldsAcc);
          meldsAcc.pop();
          remCounts[firstCode]++;
          remCounts[c2]++;
          remCounts[c3]++;
        }
      }
    }

    let currentEye = null;
    for (const code of distinctCodes) {
      if (counts[code] >= 2) {
        currentEye = code;
        counts[code] -= 2;
        extractMelds(counts, []);
        counts[code] += 2;
      }
    }

    return results;
  }

  /**
   * 檢查嚦咕嚦咕 (台灣特殊牌型: 門清 17 張，7 個對子 + 1 個刻子，共 8 對其中 1 對變刻)
   */
  function isLiguLigu(handTiles, exposedMelds) {
    if (exposedMelds.length > 0 || handTiles.length !== 17) return false;
    const counts = countByCode(handTiles);
    let pairs = 0;
    let triples = 0;
    for (const code in counts) {
      const c = counts[code];
      if (c === 2) pairs++;
      else if (c === 3) triples++;
      else if (c === 4) pairs += 2; // 四張可視為兩對
      else return false;
    }
    return triples === 1 && pairs === 7;
  }

  /**
   * 檢查是否胡牌
   * handTiles: 手上未亮出的牌 (含剛摸到或別人打出的第 17 張)
   * exposedMelds: 已吃/碰/明槓/暗槓的面子陣列
   */
  function canWin(handTiles, exposedMelds = []) {
    const neededMelds = 5 - exposedMelds.length;
    if (handTiles.length !== neededMelds * 3 + 2) return false;

    if (isLiguLigu(handTiles, exposedMelds)) return true;

    const decompositions = decomposeStandardHand(handTiles, neededMelds);
    return decompositions.length > 0;
  }

  /**
   * 計算聽牌列表 (手牌為 16 - exposed*3 張時，測試加入哪張牌能胡)
   */
  function getWaitingTiles(handTiles, exposedMelds = []) {
    const waits = [];
    for (const code of ALL_PLAYABLE_CODES) {
      const testHand = [...handTiles, code];
      if (canWin(testHand, exposedMelds)) {
        waits.push(code);
      }
    }
    return waits;
  }

  /**
   * 判斷是否獨聽 (邊張、嵌張、單釣將)
   */
  function isSingleWait(handWithoutWinTile, exposedMelds, winningCode) {
    const waits = getWaitingTiles(handWithoutWinTile, exposedMelds);
    return waits.length === 1 && waits[0] === winningCode;
  }

  /**
   * 台灣正宗 16 張麻將算台系統
   * ctx: {
   *   handTiles: Tile[] (含胡的那張牌),
   *   exposedMelds: [{ type: 'chow'|'pong'|'kong_exposed'|'kong_concealed'|'kong_added', tiles: Tile[] }],
   *   flowers: Tile[],
   *   winningTile: Tile,
   *   isSelfDraw: boolean (自摸),
   *   isDealer: boolean (是否莊家),
   *   dealerStreak: number (連莊數: 0=首莊, 1=連一拉一, 2=連二拉二...),
   *   seatWind: number (1=東, 2=南, 3=西, 4=北 — 門風),
   *   roundWind: number (1=東, 2=南, 3=西, 4=北 — 圈風),
   *   isKongBloom: boolean (槓上開花),
   *   isRobbingKong: boolean (搶槓胡),
   *   isLastTile: boolean (海底撈月/河底撈魚),
   *   isHeavenly: boolean (天胡),
   *   isEarthly: boolean (地胡),
   *   isHumanly: boolean (人胡),
   *   loserIsDealer: boolean (放槍者是莊家，非自摸時莊家放槍也要算莊家台與連莊台)
   * }
   */
  function calculateTai(ctx) {
    const {
      handTiles,
      exposedMelds = [],
      flowers = [],
      winningTile,
      isSelfDraw = false,
      isDealer = false,
      dealerStreak = 0,
      seatWind = 1,
      roundWind = 1,
      isKongBloom = false,
      isRobbingKong = false,
      isLastTile = false,
      isHeavenly = false,
      isEarthly = false,
      isHumanly = false,
      loserIsDealer = false
    } = ctx;

    const winningCode = typeof winningTile === 'string' ? winningTile : winningTile.code;
    const neededMelds = 5 - exposedMelds.length;
    const decompositions = decomposeStandardHand(handTiles, neededMelds);
    const ligu = isLiguLigu(handTiles, exposedMelds);

    // 計算除胡牌拆解外的共用台數
    const baseItems = [];

    // 1. 莊家 / 連莊拉莊
    if (isDealer || loserIsDealer) {
      baseItems.push({ name: '莊家', tai: 1 });
      if (dealerStreak > 0) {
        baseItems.push({ name: `連${dealerStreak}拉${dealerStreak}`, tai: dealerStreak * 2 });
      }
    }

    // 2. 門清 / 自摸 / 門清一摸三
    const hasOpenMeld = exposedMelds.some(m => m.type !== 'kong_concealed');
    const isMenQing = !hasOpenMeld;

    if (isMenQing && isSelfDraw) {
      baseItems.push({ name: '門清一摸三', tai: 3 });
    } else {
      if (isMenQing) baseItems.push({ name: '門清', tai: 1 });
      if (isSelfDraw) baseItems.push({ name: '自摸', tai: 1 });
    }

    // 3. 天胡 / 地胡 / 人胡
    if (isHeavenly) baseItems.push({ name: '天胡', tai: 16 });
    else if (isEarthly) baseItems.push({ name: '地胡', tai: 16 });
    else if (isHumanly) baseItems.push({ name: '人胡', tai: 16 });

    // 4. 槓上開花 / 搶槓 / 海底撈月
    if (isKongBloom) baseItems.push({ name: '槓上開花', tai: 1 });
    if (isRobbingKong) baseItems.push({ name: '搶槓', tai: 1 });
    if (isLastTile) {
      baseItems.push({ name: isSelfDraw ? '海底撈月' : '河底撈魚', tai: 1 });
    }

    // 5. 花牌台數 (春1夏2秋3冬4, 梅5蘭6竹7菊8; 門風 1=東→1&5, 2=南→2&6, 3=西→3&7, 4=北→4&8)
    const flowerVals = flowers.map(f => f.value);
    const seasons = flowerVals.filter(v => v >= 1 && v <= 4);
    const plants = flowerVals.filter(v => v >= 5 && v <= 8);
    if (flowerVals.length === 8) {
      baseItems.push({ name: '八仙過海', tai: 8 });
    } else {
      if (seasons.length === 4) baseItems.push({ name: '花槓(春夏秋冬)', tai: 2 });
      if (plants.length === 4) baseItems.push({ name: '花槓(梅蘭竹菊)', tai: 2 });
      // 正花
      let zhengHua = 0;
      if (seasons.length < 4 && flowerVals.includes(seatWind)) zhengHua++;
      if (plants.length < 4 && flowerVals.includes(seatWind + 4)) zhengHua++;
      if (zhengHua > 0) {
        baseItems.push({ name: zhengHua === 2 ? '雙正花' : '正花', tai: zhengHua });
      }
    }

    // 6. 全求人 (四副以上全部吃碰明槓，手中剩一張單釣別人放槍)
    if (!isSelfDraw && handTiles.length === 2 && exposedMelds.every(m => m.type !== 'kong_concealed')) {
      baseItems.push({ name: '全求人', tai: 2 });
    }

    // 計算移除胡牌張後是否獨聽
    const handMinusOne = [];
    let removed = false;
    for (const t of handTiles) {
      const c = typeof t === 'string' ? t : t.code;
      if (!removed && c === winningCode) {
        removed = true;
      } else {
        handMinusOne.push(c);
      }
    }
    const singleWait = isSingleWait(handMinusOne, exposedMelds, winningCode);

    // 針對每種合法拆解計算最高台數
    let bestResult = null;

    // 處理嚦咕嚦咕
    if (ligu) {
      const items = [...baseItems, { name: '嚦咕嚦咕', tai: 8 }];
      const totalTai = items.reduce((s, x) => s + x.tai, 0);
      bestResult = { totalTai, items };
    }

    for (const dec of decompositions) {
      const items = [...baseItems];

      // 整理全部 5 組面子 (含亮出與暗牌)
      const allMelds = [
        ...exposedMelds.map(m => ({
          type: m.type === 'chow' ? 'chow' : 'pong',
          isKong: m.type.startsWith('kong'),
          concealed: m.type === 'kong_concealed',
          tiles: m.tiles.map(t => (typeof t === 'string' ? t : t.code))
        })),
        ...dec.melds.map(m => ({
          type: m.type,
          isKong: false,
          concealed: true,
          tiles: m.tiles
        }))
      ];

      // 若為別人放槍胡，且胡的那張牌組成刻子，該刻子不算暗刻
      if (!isSelfDraw) {
        const pongWithWin = allMelds.find(m => m.type === 'pong' && m.concealed && !m.isKong && m.tiles[0] === winningCode);
        if (pongWithWin) {
          pongWithWin.concealed = false;
        }
      }

      // 收集所有牌的 suit
      const allCodes = [dec.eye, dec.eye];
      for (const m of allMelds) {
        allCodes.push(...m.tiles);
      }
      const suitsSet = new Set(allCodes.map(c => c.split('_')[0]));
      const numSuits = [...suitsSet].filter(s => s === SUITS.WAN || s === SUITS.TONG || s === SUITS.TIAO);
      const hasHonors = suitsSet.has(SUITS.WIND) || suitsSet.has(SUITS.DRAGON);

      // 花色牌型：字一色 / 清一色 / 混一色
      if (numSuits.length === 0 && hasHonors) {
        items.push({ name: '字一色', tai: 8 });
      } else if (numSuits.length === 1 && !hasHonors) {
        items.push({ name: '清一色', tai: 8 });
      } else if (numSuits.length === 1 && hasHonors) {
        items.push({ name: '混一色', tai: 4 });
      }

      // 碰碰胡 (5組全刻/槓)
      const allPongs = allMelds.every(m => m.type === 'pong');
      if (allPongs) {
        items.push({ name: '碰碰胡', tai: 4 });
      }

      // 暗刻數 (三暗刻/四暗刻/五暗刻)
      const concealedPongs = allMelds.filter(m => m.type === 'pong' && m.concealed).length;
      if (concealedPongs === 5) items.push({ name: '五暗刻', tai: 8 });
      else if (concealedPongs === 4) items.push({ name: '四暗刻', tai: 5 });
      else if (concealedPongs === 3) items.push({ name: '三暗刻', tai: 2 });

      // 三元牌 (大三元 / 小三元 / 單獨中發白)
      const dragonPongs = allMelds.filter(m => m.type === 'pong' && m.tiles[0].startsWith('dragon_'));
      const eyeIsDragon = dec.eye.startsWith('dragon_');
      if (dragonPongs.length === 3) {
        items.push({ name: '大三元', tai: 8 });
      } else if (dragonPongs.length === 2 && eyeIsDragon) {
        items.push({ name: '小三元', tai: 4 });
      } else {
        for (const dp of dragonPongs) {
          const val = parseInt(dp.tiles[0].split('_')[1], 10);
          items.push({ name: `${DRAGON_NAMES[val]}刻`, tai: 1 });
        }
      }

      // 四喜 / 圈風 / 門風
      const windPongs = allMelds.filter(m => m.type === 'pong' && m.tiles[0].startsWith('wind_'));
      const eyeIsWind = dec.eye.startsWith('wind_');
      if (windPongs.length === 4) {
        items.push({ name: '大四喜', tai: 16 });
      } else if (windPongs.length === 3 && eyeIsWind) {
        items.push({ name: '小四喜', tai: 8 });
      } else {
        for (const wp of windPongs) {
          const val = parseInt(wp.tiles[0].split('_')[1], 10);
          if (val === roundWind) items.push({ name: `圈風(${WIND_NAMES[val - 1]})`, tai: 1 });
          if (val === seatWind) items.push({ name: `門風(${WIND_NAMES[val - 1]})`, tai: 1 });
        }
      }

      // 平胡 (台灣標準：全順子、無字牌、無花牌、非自摸、非獨聽)
      const allChows = allMelds.every(m => m.type === 'chow');
      if (allChows && !hasHonors && flowers.length === 0 && !isSelfDraw && !singleWait) {
        items.push({ name: '平胡', tai: 2 });
      }

      // 獨聽 (邊張/嵌張/單釣) — 全求人已含單釣不重複計算
      const hasQuanQiuRen = items.some(i => i.name === '全求人');
      if (singleWait && !hasQuanQiuRen) {
        items.push({ name: '獨聽', tai: 1 });
      }

      // 屁胡 (0台時顯示屁胡)
      const totalTai = items.reduce((s, x) => s + x.tai, 0);
      if (!bestResult || totalTai > bestResult.totalTai) {
        bestResult = {
          totalTai,
          items: items.length > 0 ? items : [{ name: '屁胡 (無台)', tai: 0 }]
        };
      }
    }

    return bestResult || { totalTai: 0, items: [{ name: '屁胡 (無台)', tai: 0 }] };
  }

  const api = {
    countByCode,
    decomposeStandardHand,
    isLiguLigu,
    canWin,
    getWaitingTiles,
    calculateTai
  };

  if (typeof window !== 'undefined') global.MahjongHuEngine = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
