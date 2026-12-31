/**
 * 台灣正宗 16 張麻將 — 權威遊戲引擎 (Host 執行，並同步狀態給所有玩家)
 */

(function (global) {
  const Tiles = typeof module !== 'undefined' ? require('./tiles.js') : global.MahjongTiles;
  const Hu = typeof module !== 'undefined' ? require('./hu-engine.js') : global.MahjongHuEngine;
  const { SUITS, WIND_NAMES, createFullDeck, sortTiles } = Tiles;

  const IRON_WALL_COUNT = 16; // 台灣麻將鐵八墩 (剩16張流局)

  class MahjongGameEngine {
    constructor(options = {}) {
      this.baseScore = options.baseScore ?? 100; // 底 (預設 100)
      this.taiScore = options.taiScore ?? 20;   // 每台 (預設 20)
      this.totalRounds = options.totalRounds ?? 4; // 一將 4 圈 (東/南/西/北)
      this.turnTimeLimit = options.turnTimeLimit ?? 15; // 出牌計時秒數 (0 = 不限時)
      this.onStateChange = options.onStateChange || (() => {});
      this.onEvent = options.onEvent || (() => {});

      this.players = [0, 1, 2, 3].map(seat => ({
        seat,
        name: seat === 0 ? '房主' : `電腦 ${seat}`,
        peerId: null,
        isBot: seat !== 0,
        score: 0,
        hand: [],
        melds: [],
        flowers: [],
        discards: [],
        justDrawnTile: null
      }));

      this.phase = 'lobby'; // lobby | playing | claim | round_end | game_end
      this.roundWind = 1;   // 1=東, 2=南, 3=西, 4=北
      this.dealerSeat = 0;  // 莊家座位 (0..3)
      this.dealerStreak = 0; // 連莊次數
      this.handNumber = 0;  // 第幾局
      this.wall = [];
      this.currentTurn = 0;
      this.lastDiscard = null; // { seat, tile }
      this.pendingClaims = {}; // { [seat]: { options: [...], response: null | action } }
      this.turnActionCount = 0; // 用於判斷天地人胡
      this.isAfterKongDraw = false;
      this.lastSettlement = null;
      this.history = []; // 歷史戰績紀錄
      this.botTimer = null;
      this.claimTimer = null;
      this.turnTimer = null;
      this.turnDeadline = null;
      this.matchStartTime = null;
      this.matchEndTime = null;
    }

    getMatchElapsedMs() {
      if (!this.matchStartTime) return 0;
      const end = this.matchEndTime || Date.now();
      return Math.max(0, end - this.matchStartTime);
    }

    configureRules({ baseScore, taiScore, totalRounds, turnTimeLimit }) {
      if (baseScore !== undefined) this.baseScore = Number(baseScore) || 100;
      if (taiScore !== undefined) this.taiScore = Number(taiScore) || 20;
      if (totalRounds !== undefined) this.totalRounds = Number(totalRounds) || 4;
      if (turnTimeLimit !== undefined) this.turnTimeLimit = Number(turnTimeLimit) || 0;
      this.emitState();
    }

    setSeatPlayer(seat, { name, peerId, isBot }) {
      const p = this.players[seat];
      if (!p) return;
      p.name = name || p.name;
      p.peerId = peerId ?? null;
      p.isBot = !!isBot;
      this.emitState();
    }

    /**
     * 開始新的一將 (重置分數與圈風)
     */
    startNewMatch() {
      this.roundWind = 1;
      this.dealerSeat = 0;
      this.dealerStreak = 0;
      this.handNumber = 0;
      this.history = [];
      this.matchStartTime = Date.now();
      this.matchEndTime = null;
      for (const p of this.players) {
        p.score = 0;
      }
      this.startRound();
    }

    /**
     * 開始新一局 (發牌 16 張 + 自動補花)
     */
    startRound() {
      this.clearTimers();
      this.handNumber++;
      this.phase = 'playing';
      this.lastDiscard = null;
      this.pendingClaims = {};
      this.turnActionCount = 0;
      this.isAfterKongDraw = false;
      this.lastSettlement = null;

      // 洗牌 (Fisher-Yates)
      const deck = createFullDeck();
      for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      this.wall = deck;

      // 清空各家牌面
      for (const p of this.players) {
        p.hand = [];
        p.melds = [];
        p.flowers = [];
        p.discards = [];
        p.justDrawnTile = null;
      }

      // 每家發 16 張，莊家多發第 17 張
      for (let i = 0; i < 16; i++) {
        for (let offset = 0; offset < 4; offset++) {
          const seat = (this.dealerSeat + offset) % 4;
          this.players[seat].hand.push(this.wall.shift());
        }
      }
      const dealerExtra = this.wall.shift();
      this.players[this.dealerSeat].hand.push(dealerExtra);
      this.players[this.dealerSeat].justDrawnTile = dealerExtra;

      // 開局自動補花 (從牌尾補牌)
      for (let offset = 0; offset < 4; offset++) {
        const seat = (this.dealerSeat + offset) % 4;
        this.replaceFlowersInHand(seat, true);
      }

      for (const p of this.players) {
        p.hand = sortTiles(p.hand);
      }

      this.currentTurn = this.dealerSeat;
      this.onEvent({ type: 'round_start', handNumber: this.handNumber, roundWind: this.roundWind, dealerSeat: this.dealerSeat, dealerStreak: this.dealerStreak });
      this.startTurnTimerIfNeeded();
      this.emitState();
      this.scheduleBotIfNeeded();
    }

    /**
     * 補花邏輯 (若手中含有花牌則移至花區並從牌尾補牌，直到沒有花牌)
     */
    replaceFlowersInHand(seat, isInitial = false) {
      const p = this.players[seat];
      let replacedAny = false;
      while (true) {
        const idx = p.hand.findIndex(t => t.isFlower);
        if (idx === -1) break;
        const [flower] = p.hand.splice(idx, 1);
        p.flowers.push(flower);
        replacedAny = true;
        if (this.wall.length > IRON_WALL_COUNT) {
          const newTile = this.wall.pop(); // 從牌尾補牌
          p.hand.push(newTile);
          p.justDrawnTile = newTile;
        }
      }
      if (replacedAny && !isInitial) {
        this.onEvent({ type: 'flower', seat, playerName: p.name });
      }
      return replacedAny;
    }

    /**
     * 取得某玩家的門風 (1=東, 2=南, 3=西, 4=北)，莊家永遠為東風(1)
     */
    getSeatWind(seat) {
      return ((seat - this.dealerSeat + 4) % 4) + 1;
    }

    /**
     * 摸牌 (正常從牌頭摸，槓牌/補花從牌尾摸)
     */
    drawTileForSeat(seat, fromBack = false) {
      if (this.wall.length <= IRON_WALL_COUNT) {
        this.handleDrawRound();
        return;
      }

      const p = this.players[seat];
      const tile = fromBack ? this.wall.pop() : this.wall.shift();
      p.hand.push(tile);
      p.justDrawnTile = tile;
      this.isAfterKongDraw = fromBack;

      // 摸到花牌自動補花
      if (tile.isFlower) {
        this.replaceFlowersInHand(seat, false);
        if (this.wall.length <= IRON_WALL_COUNT && p.hand.length % 3 !== 2) {
          this.handleDrawRound();
          return;
        }
      }

      p.hand = sortTiles(p.hand);
      this.currentTurn = seat;
      this.phase = 'playing';
      this.onEvent({ type: 'draw', seat });
      this.startTurnTimerIfNeeded();
      this.emitState();
      this.scheduleBotIfNeeded();
    }

    /**
     * 查詢當前輪到玩家可用的自摸/暗槓/加槓選項
     */
    getSelfActions(seat) {
      if (this.phase !== 'playing' || this.currentTurn !== seat) return [];
      const p = this.players[seat];
      const actions = [];

      // 1. 自摸胡牌
      if (p.hand.length % 3 === 2 && Hu.canWin(p.hand, p.melds)) {
        actions.push({ type: 'self_hu' });
      }

      // 2. 暗槓 (手中有 4 張同牌，且牌牆還夠補牌)
      if (this.wall.length > IRON_WALL_COUNT) {
        const counts = Hu.countByCode(p.hand);
        for (const code in counts) {
          if (counts[code] === 4) {
            actions.push({ type: 'kong_concealed', code });
          }
        }
        // 3. 加槓/補槓 (已碰的牌，手中有第 4 張)
        for (const m of p.melds) {
          if (m.type === 'pong') {
            const pongCode = m.tiles[0].code;
            if (p.hand.some(t => t.code === pongCode)) {
              actions.push({ type: 'kong_added', code: pongCode });
            }
          }
        }
      }

      return actions;
    }

    /**
     * 玩家打出一張牌
     */
    handleDiscard(seat, tileId) {
      if (this.phase !== 'playing' || this.currentTurn !== seat) return false;
      const p = this.players[seat];
      const idx = p.hand.findIndex(t => t.id === tileId);
      if (idx === -1) return false;

      this.clearTimers();
      const [tile] = p.hand.splice(idx, 1);
      p.justDrawnTile = null;
      p.hand = sortTiles(p.hand);
      p.discards.push(tile);
      this.lastDiscard = { seat, tile };
      this.turnActionCount++;
      this.isAfterKongDraw = false;

      this.onEvent({ type: 'discard', seat, tile });

      // 檢查其他三家是否可以 胡 / 碰 / 明槓 / 吃
      const claims = this.evaluateClaims(seat, tile);
      if (Object.keys(claims).length > 0) {
        this.phase = 'claim';
        this.pendingClaims = claims;
        this.startClaimTimerIfNeeded();
        this.emitState();
        this.scheduleClaimBots();
        return true;
      }

      // 無人要牌 -> 換下家摸牌
      const nextSeat = (seat + 1) % 4;
      this.drawTileForSeat(nextSeat, false);
      return true;
    }

    /**
     * 評估其他三家對打出的牌可執行的動作
     */
    evaluateClaims(discardSeat, tile) {
      const claims = {};
      const nextSeat = (discardSeat + 1) % 4;

      for (let offset = 1; offset <= 3; offset++) {
        const s = (discardSeat + offset) % 4;
        const p = this.players[s];
        const options = [];

        // 1. 胡牌 (放槍)
        if (Hu.canWin([...p.hand, tile], p.melds)) {
          options.push({ type: 'hu', priority: 3 });
        }

        // 2. 碰 / 明槓
        const sameTiles = p.hand.filter(t => t.code === tile.code);
        if (sameTiles.length >= 2) {
          options.push({ type: 'pong', priority: 2 });
        }
        if (sameTiles.length >= 3 && this.wall.length > IRON_WALL_COUNT) {
          options.push({ type: 'kong_exposed', priority: 2 });
        }

        // 3. 吃 (僅限下家，且僅萬/筒/條)
        if (s === nextSeat && (tile.suit === SUITS.WAN || tile.suit === SUITS.TONG || tile.suit === SUITS.TIAO)) {
          const chowCombos = this.getChowCombinations(p.hand, tile);
          if (chowCombos.length > 0) {
            options.push({ type: 'chow', priority: 1, combos: chowCombos });
          }
        }

        if (options.length > 0) {
          claims[s] = { options, response: null };
        }
      }

      return claims;
    }

    /**
     * 找出所有合法的吃牌組合 (每組為手牌中的兩張 Tile)
     */
    getChowCombinations(hand, tile) {
      const { suit, value } = tile;
      const findByVal = v => hand.find(t => t.suit === suit && t.value === v);
      const combos = [];

      // (v-2, v-1, v)
      if (value >= 3) {
        const t1 = findByVal(value - 2);
        const t2 = findByVal(value - 1);
        if (t1 && t2) combos.push([t1, t2]);
      }
      // (v-1, v, v+1)
      if (value >= 2 && value <= 8) {
        const t1 = findByVal(value - 1);
        const t2 = findByVal(value + 1);
        if (t1 && t2) combos.push([t1, t2]);
      }
      // (v, v+1, v+2)
      if (value <= 7) {
        const t1 = findByVal(value + 1);
        const t2 = findByVal(value + 2);
        if (t1 && t2) combos.push([t1, t2]);
      }
      return combos;
    }

    /**
     * 玩家回應吃/碰/槓/胡/過
     * action: { type: 'hu'|'pong'|'kong_exposed'|'chow'|'pass', comboIndex?: number }
     */
    handleClaimResponse(seat, action) {
      if (this.phase !== 'claim' || !this.pendingClaims[seat]) return false;
      if (this.pendingClaims[seat].response !== null) return false;

      this.pendingClaims[seat].response = action;
      this.resolveClaimsIfReady();
      return true;
    }

    /**
     * 依優先權結算吃碰槓胡 (胡 > 碰/槓 > 吃; 若有人胡則直接依逆時針截胡/或等所有能胡的人回應)
     */
    resolveClaimsIfReady() {
      const entries = Object.entries(this.pendingClaims);
      const allResponded = entries.every(([, c]) => c.response !== null);

      // 檢查是否還有更高優先權的人尚未回應
      const priorityOf = type => (type === 'hu' ? 3 : (type === 'pong' || type === 'kong_exposed') ? 2 : type === 'chow' ? 1 : 0);

      let highestChosen = 0;
      for (const [, c] of entries) {
        if (c.response && c.response.type !== 'pass') {
          highestChosen = Math.max(highestChosen, priorityOf(c.response.type));
        }
      }

      if (!allResponded) {
        // 如果有人選了胡，且其他未回應者不能胡，就不必等了
        const anyonePendingCanBeat = entries.some(([, c]) => {
          if (c.response !== null) return false;
          const maxPotential = Math.max(...c.options.map(o => o.priority));
          return maxPotential >= highestChosen && maxPotential > 0;
        });
        if (anyonePendingCanBeat) {
          this.emitState();
          return;
        }
      }

      this.clearTimers();

      // 找出最高優先權動作 (多人同胡則離放槍者逆時針最近者截胡 — 台灣標準規則)
      const discardSeat = this.lastDiscard.seat;
      let chosenSeat = null;
      let chosenAction = null;
      let bestPriority = 0;

      for (let offset = 1; offset <= 3; offset++) {
        const s = (discardSeat + offset) % 4;
        const claim = this.pendingClaims[s];
        if (!claim || !claim.response || claim.response.type === 'pass') continue;
        const p = priorityOf(claim.response.type);
        if (p > bestPriority) {
          bestPriority = p;
          chosenSeat = s;
          chosenAction = claim.response;
        }
      }

      this.pendingClaims = {};

      if (chosenSeat === null) {
        // 全部過牌 -> 下家摸牌
        const nextSeat = (discardSeat + 1) % 4;
        this.drawTileForSeat(nextSeat, false);
        return;
      }

      this.executeClaim(chosenSeat, chosenAction);
    }

    /**
     * 執行勝出的吃/碰/明槓/胡
     */
    executeClaim(seat, action) {
      const p = this.players[seat];
      const { seat: fromSeat, tile } = this.lastDiscard;

      if (action.type === 'hu') {
        this.finalizeWin({
          winnerSeat: seat,
          loserSeat: fromSeat,
          winningTile: tile,
          isSelfDraw: false,
          isRobbingKong: false
        });
        return;
      }

      // 從放槍者牌河移除該牌
      const fromPlayer = this.players[fromSeat];
      if (fromPlayer.discards.length > 0 && fromPlayer.discards[fromPlayer.discards.length - 1].id === tile.id) {
        fromPlayer.discards.pop();
      }
      this.lastDiscard = null;

      if (action.type === 'pong') {
        const removed = [];
        for (let i = p.hand.length - 1; i >= 0 && removed.length < 2; i--) {
          if (p.hand[i].code === tile.code) removed.push(p.hand.splice(i, 1)[0]);
        }
        p.melds.push({ type: 'pong', tiles: [removed[0], removed[1], tile], fromSeat });
        this.currentTurn = seat;
        this.phase = 'playing';
        this.onEvent({ type: 'pong', seat, playerName: p.name, tile });
        this.startTurnTimerIfNeeded();
        this.emitState();
        this.scheduleBotIfNeeded();
        return;
      }

      if (action.type === 'kong_exposed') {
        const removed = [];
        for (let i = p.hand.length - 1; i >= 0 && removed.length < 3; i--) {
          if (p.hand[i].code === tile.code) removed.push(p.hand.splice(i, 1)[0]);
        }
        p.melds.push({ type: 'kong_exposed', tiles: [...removed, tile], fromSeat });
        this.onEvent({ type: 'kong', seat, playerName: p.name, tile });
        // 槓完從牌尾補一張牌
        this.drawTileForSeat(seat, true);
        return;
      }

      if (action.type === 'chow') {
        const combos = this.getChowCombinations(p.hand, tile);
        const combo = combos[action.comboIndex || 0] || combos[0];
        if (!combo) {
          this.drawTileForSeat((fromSeat + 1) % 4, false);
          return;
        }
        for (const ct of combo) {
          const idx = p.hand.findIndex(t => t.id === ct.id);
          if (idx !== -1) p.hand.splice(idx, 1);
        }
        const meldTiles = sortTiles([combo[0], combo[1], tile]);
        p.melds.push({ type: 'chow', tiles: meldTiles, fromSeat });
        this.currentTurn = seat;
        this.phase = 'playing';
        this.onEvent({ type: 'chow', seat, playerName: p.name, tile });
        this.startTurnTimerIfNeeded();
        this.emitState();
        this.scheduleBotIfNeeded();
      }
    }

    /**
     * 執行自摸 / 暗槓 / 加槓
     */
    handleSelfAction(seat, action) {
      if (this.phase !== 'playing' || this.currentTurn !== seat) return false;
      const p = this.players[seat];

      if (action.type === 'self_hu') {
        if (!Hu.canWin(p.hand, p.melds)) return false;
        this.clearTimers();
        const winTile = p.justDrawnTile || p.hand[p.hand.length - 1];
        this.finalizeWin({
          winnerSeat: seat,
          loserSeat: null,
          winningTile: winTile,
          isSelfDraw: true,
          isRobbingKong: false
        });
        return true;
      }

      if (action.type === 'kong_concealed') {
        const matching = p.hand.filter(t => t.code === action.code);
        if (matching.length !== 4 || this.wall.length <= IRON_WALL_COUNT) return false;
        this.clearTimers();
        p.hand = p.hand.filter(t => t.code !== action.code);
        p.melds.push({ type: 'kong_concealed', tiles: matching, fromSeat: seat });
        this.onEvent({ type: 'kong', seat, playerName: p.name, concealed: true });
        this.drawTileForSeat(seat, true);
        return true;
      }

      if (action.type === 'kong_added') {
        const meld = p.melds.find(m => m.type === 'pong' && m.tiles[0].code === action.code);
        const tileIdx = p.hand.findIndex(t => t.code === action.code);
        if (!meld || tileIdx === -1 || this.wall.length <= IRON_WALL_COUNT) return false;
        this.clearTimers();
        const [addedTile] = p.hand.splice(tileIdx, 1);

        // 檢查是否有人搶槓胡
        for (let offset = 1; offset <= 3; offset++) {
          const s = (seat + offset) % 4;
          const other = this.players[s];
          if (Hu.canWin([...other.hand, addedTile], other.melds)) {
            this.finalizeWin({
              winnerSeat: s,
              loserSeat: seat,
              winningTile: addedTile,
              isSelfDraw: false,
              isRobbingKong: true
            });
            return true;
          }
        }

        meld.type = 'kong_added';
        meld.tiles.push(addedTile);
        this.onEvent({ type: 'kong', seat, playerName: p.name, added: true });
        this.drawTileForSeat(seat, true);
        return true;
      }

      return false;
    }

    /**
     * 結算胡牌與分數移轉
     */
    finalizeWin({ winnerSeat, loserSeat, winningTile, isSelfDraw, isRobbingKong }) {
      this.clearTimers();
      this.phase = 'round_end';

      const winner = this.players[winnerSeat];
      const finalHand = isSelfDraw ? [...winner.hand] : sortTiles([...winner.hand, winningTile]);
      const isWinnerDealer = winnerSeat === this.dealerSeat;
      const isLoserDealer = !isSelfDraw && loserSeat === this.dealerSeat;
      const isLastTile = this.wall.length <= IRON_WALL_COUNT;

      const isHeavenly = isSelfDraw && isWinnerDealer && this.turnActionCount === 0;
      const isEarthly = isSelfDraw && !isWinnerDealer && this.turnActionCount <= 3 && winner.discards.length === 0;
      const isHumanly = !isSelfDraw && !isWinnerDealer && this.turnActionCount <= 4 && winner.discards.length === 0;

      // 算台 (注意：非莊家自摸時，莊家要額外多付莊家台+連莊台；這裡分別計算)
      const baseCalc = Hu.calculateTai({
        handTiles: finalHand,
        exposedMelds: winner.melds,
        flowers: winner.flowers,
        winningTile,
        isSelfDraw,
        isDealer: isWinnerDealer,
        dealerStreak: this.dealerStreak,
        seatWind: this.getSeatWind(winnerSeat),
        roundWind: this.roundWind,
        isKongBloom: isSelfDraw && this.isAfterKongDraw,
        isRobbingKong,
        isLastTile,
        isHeavenly,
        isEarthly,
        isHumanly,
        loserIsDealer: isLoserDealer
      });

      const deltas = [0, 0, 0, 0];
      const dealerExtraTai = 1 + this.dealerStreak * 2;

      if (isSelfDraw) {
        for (let s = 0; s < 4; s++) {
          if (s === winnerSeat) continue;
          let taiForPayer = baseCalc.totalTai;
          // 閒家自摸時，莊家需多付莊家台 + 連莊台
          if (!isWinnerDealer && s === this.dealerSeat) {
            taiForPayer += dealerExtraTai;
          }
          const amount = this.baseScore + taiForPayer * this.taiScore;
          deltas[s] -= amount;
          deltas[winnerSeat] += amount;
        }
      } else {
        const amount = this.baseScore + baseCalc.totalTai * this.taiScore;
        deltas[loserSeat] -= amount;
        deltas[winnerSeat] += amount;
      }

      for (let s = 0; s < 4; s++) {
        this.players[s].score += deltas[s];
      }

      const settlement = {
        type: 'win',
        handNumber: this.handNumber,
        roundWind: this.roundWind,
        dealerSeat: this.dealerSeat,
        dealerStreak: this.dealerStreak,
        winnerSeat,
        winnerName: winner.name,
        loserSeat,
        loserName: loserSeat !== null ? this.players[loserSeat].name : null,
        isSelfDraw,
        isRobbingKong,
        winningTile,
        winningHand: finalHand,
        winningMelds: winner.melds,
        winningFlowers: winner.flowers,
        taiItems: baseCalc.items,
        totalTai: baseCalc.totalTai,
        baseScore: this.baseScore,
        taiScore: this.taiScore,
        deltas,
        totals: this.players.map(p => p.score)
      };

      this.lastSettlement = settlement;
      this.history.push(settlement);

      // 更新下一局莊家與圈風
      if (winnerSeat === this.dealerSeat) {
        this.dealerStreak++;
      } else {
        this.advanceDealer();
      }

      if (this.phase === 'game_end') {
        settlement.matchDurationMs = this.getMatchElapsedMs();
      }

      this.onEvent({ type: isSelfDraw ? 'self_hu' : 'hu', seat: winnerSeat, playerName: winner.name, settlement });
      this.emitState();
    }

    /**
     * 流局 (臭莊 — 剩餘 16 張鐵八墩，莊家連莊)
     */
    handleDrawRound() {
      this.clearTimers();
      this.phase = 'round_end';
      const settlement = {
        type: 'draw',
        handNumber: this.handNumber,
        roundWind: this.roundWind,
        dealerSeat: this.dealerSeat,
        dealerStreak: this.dealerStreak,
        deltas: [0, 0, 0, 0],
        totals: this.players.map(p => p.score)
      };
      this.lastSettlement = settlement;
      this.history.push(settlement);
      this.dealerStreak++; // 台灣麻將臭莊連莊
      this.onEvent({ type: 'draw_round' });
      this.emitState();
    }

    /**
     * 下莊輪轉 (東→南→西→北→換圈風)
     */
    advanceDealer() {
      this.dealerStreak = 0;
      const nextDealer = (this.dealerSeat + 1) % 4;
      this.dealerSeat = nextDealer;
      if (nextDealer === 0) {
        this.roundWind++;
        if (this.roundWind > this.totalRounds) {
          this.phase = 'game_end';
          this.matchEndTime = Date.now();
        }
      }
    }

    /**
     * AI 電腦思考與出牌
     */
    scheduleBotIfNeeded() {
      if (this.phase !== 'playing') return;
      const p = this.players[this.currentTurn];
      if (!p.isBot) return;

      this.botTimer = setTimeout(() => {
        if (this.phase !== 'playing' || this.currentTurn !== p.seat) return;
        const selfActions = this.getSelfActions(p.seat);
        // 優先自摸
        if (selfActions.some(a => a.type === 'self_hu')) {
          this.handleSelfAction(p.seat, { type: 'self_hu' });
          return;
        }
        // 其次暗槓或加槓
        const kong = selfActions.find(a => a.type === 'kong_concealed' || a.type === 'kong_added');
        if (kong) {
          this.handleSelfAction(p.seat, kong);
          return;
        }
        // 挑選最不孤張的牌以外的牌打出
        const discardTile = this.chooseBotDiscard(p.hand);
        if (discardTile) {
          this.handleDiscard(p.seat, discardTile.id);
        }
      }, 650);
    }

    /**
     * AI 電腦吃/碰/槓/胡決策
     */
    scheduleClaimBots() {
      if (this.phase !== 'claim') return;
      for (const [seatStr, claim] of Object.entries(this.pendingClaims)) {
        const seat = Number(seatStr);
        const p = this.players[seat];
        if (!p.isBot || claim.response !== null) continue;

        setTimeout(() => {
          if (this.phase !== 'claim' || !this.pendingClaims[seat] || this.pendingClaims[seat].response !== null) return;
          const opts = this.pendingClaims[seat].options;
          if (opts.some(o => o.type === 'hu')) {
            this.handleClaimResponse(seat, { type: 'hu' });
          } else if (opts.some(o => o.type === 'kong_exposed')) {
            this.handleClaimResponse(seat, { type: 'kong_exposed' });
          } else if (opts.some(o => o.type === 'pong')) {
            // 碰字牌或有 60% 機率碰數牌
            const tile = this.lastDiscard?.tile;
            const isHonor = tile && (tile.suit === SUITS.WIND || tile.suit === SUITS.DRAGON);
            if (isHonor || Math.random() < 0.65) {
              this.handleClaimResponse(seat, { type: 'pong' });
            } else {
              this.handleClaimResponse(seat, { type: 'pass' });
            }
          } else if (opts.some(o => o.type === 'chow')) {
            // 35% 機率吃牌 (避免過度破牌)
            if (Math.random() < 0.35) {
              this.handleClaimResponse(seat, { type: 'chow', comboIndex: 0 });
            } else {
              this.handleClaimResponse(seat, { type: 'pass' });
            }
          } else {
            this.handleClaimResponse(seat, { type: 'pass' });
          }
        }, 500 + Math.random() * 400);
      }
    }

    /**
     * 簡易 AI 選牌評估：優先打出孤張字牌或邊張
     */
    chooseBotDiscard(hand) {
      if (hand.length === 0) return null;
      const counts = Hu.countByCode(hand);
      let worstTile = hand[0];
      let lowestScore = Infinity;

      for (const tile of hand) {
        let score = 0;
        const c = counts[tile.code] || 0;
        if (c >= 3) score += 30;
        else if (c === 2) score += 14;

        if (tile.suit === SUITS.WAN || tile.suit === SUITS.TONG || tile.suit === SUITS.TIAO) {
          // 中張 (3~7) 價值高
          score += 5 - Math.abs(5 - tile.value);
          if (counts[`${tile.suit}_${tile.value - 1}`]) score += 9;
          if (counts[`${tile.suit}_${tile.value + 1}`]) score += 9;
          if (counts[`${tile.suit}_${tile.value - 2}`]) score += 4;
          if (counts[`${tile.suit}_${tile.value + 2}`]) score += 4;
        } else {
          // 單張字牌優先打出
          if (c === 1) score -= 8;
        }

        // 稍微加入隨機性避免死板
        score += Math.random() * 1.5;
        if (score < lowestScore) {
          lowestScore = score;
          worstTile = tile;
        }
      }
      return worstTile;
    }

    /**
     * 啟動真人玩家出牌倒數計時 (超時自動打出剛摸的牌或最後一張手牌)
     */
    startTurnTimerIfNeeded() {
      if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
      this.turnDeadline = null;
      if (this.phase !== 'playing' || !this.turnTimeLimit || this.turnTimeLimit <= 0) return;

      const p = this.players[this.currentTurn];
      if (!p || p.isBot) return;

      const seat = p.seat;
      const ms = this.turnTimeLimit * 1000;
      this.turnDeadline = Date.now() + ms;
      this.turnTimer = setTimeout(() => {
        if (this.phase !== 'playing' || this.currentTurn !== seat) return;
        const player = this.players[seat];
        const autoTile = player.justDrawnTile || player.hand[player.hand.length - 1];
        if (autoTile) {
          this.onEvent({ type: 'timeout_discard', seat, playerName: player.name });
          this.handleDiscard(seat, autoTile.id);
        }
      }, ms);
    }

    /**
     * 啟動吃/碰/槓/胡回應倒數計時 (超時自動「過」)
     */
    startClaimTimerIfNeeded() {
      if (this.claimTimer) { clearTimeout(this.claimTimer); this.claimTimer = null; }
      this.turnDeadline = null;
      if (this.phase !== 'claim' || !this.turnTimeLimit || this.turnTimeLimit <= 0) return;

      const hasHumanClaimer = Object.keys(this.pendingClaims).some(s => !this.players[Number(s)].isBot);
      if (!hasHumanClaimer) return;

      const claimSec = Math.min(this.turnTimeLimit, 12);
      const ms = claimSec * 1000;
      this.turnDeadline = Date.now() + ms;
      this.claimTimer = setTimeout(() => {
        if (this.phase !== 'claim') return;
        for (const [seatStr, claim] of Object.entries(this.pendingClaims)) {
          if (claim.response === null) {
            claim.response = { type: 'pass' };
          }
        }
        this.resolveClaimsIfReady();
      }, ms);
    }

    clearTimers() {
      if (this.botTimer) { clearTimeout(this.botTimer); this.botTimer = null; }
      if (this.claimTimer) { clearTimeout(this.claimTimer); this.claimTimer = null; }
      if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
      this.turnDeadline = null;
    }

    /**
     * 產生針對特定玩家視角的狀態快照 (隱藏其他玩家的手牌防止偷看)
     */
    getStateForSeat(viewerSeat) {
      const revealAll = this.phase === 'round_end' || this.phase === 'game_end';
      return {
        phase: this.phase,
        baseScore: this.baseScore,
        taiScore: this.taiScore,
        totalRounds: this.totalRounds,
        turnTimeLimit: this.turnTimeLimit,
        turnRemainingMs: this.turnDeadline ? Math.max(0, this.turnDeadline - Date.now()) : 0,
        matchElapsedMs: this.getMatchElapsedMs(),
        matchFinished: this.phase === 'game_end',
        roundWind: this.roundWind,
        roundWindName: WIND_NAMES[(this.roundWind - 1) % 4],
        dealerSeat: this.dealerSeat,
        dealerStreak: this.dealerStreak,
        handNumber: this.handNumber,
        wallRemaining: Math.max(0, this.wall.length - IRON_WALL_COUNT),
        wallTotalLeft: this.wall.length,
        currentTurn: this.currentTurn,
        lastDiscard: this.lastDiscard,
        mySeat: viewerSeat,
        selfActions: this.getSelfActions(viewerSeat),
        myClaim: this.pendingClaims[viewerSeat] ? {
          options: this.pendingClaims[viewerSeat].options,
          responded: this.pendingClaims[viewerSeat].response !== null
        } : null,
        waitingForClaim: this.phase === 'claim',
        lastSettlement: this.lastSettlement,
        history: this.history,
        players: this.players.map(p => ({
          seat: p.seat,
          name: p.name,
          peerId: p.peerId,
          isBot: p.isBot,
          score: p.score,
          seatWind: this.getSeatWind(p.seat),
          seatWindName: WIND_NAMES[this.getSeatWind(p.seat) - 1],
          handCount: p.hand.length,
          hand: (p.seat === viewerSeat || revealAll) ? p.hand : [],
          justDrawnTileId: p.seat === viewerSeat && p.justDrawnTile ? p.justDrawnTile.id : null,
          melds: p.melds,
          flowers: p.flowers,
          discards: p.discards
        }))
      };
    }

    emitState() {
      this.onStateChange(this);
    }
  }

  if (typeof window !== 'undefined') global.MahjongGameEngine = MahjongGameEngine;
  if (typeof module !== 'undefined') module.exports = MahjongGameEngine;
})(typeof window !== 'undefined' ? window : globalThis);
