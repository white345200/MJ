/**
 * 台灣正宗 16 張麻將 — 主介面控制器 (整合遊戲引擎、PeerJS 連線、WebRTC 視訊語音與音效)
 */

(() => {
  const Tiles = window.MahjongTiles;
  const Hu = window.MahjongHuEngine;
  const EngineClass = window.MahjongGameEngine;
  const NetworkClass = window.MahjongNetwork;
  const AudioClass = window.MahjongAudio;

  const audio = new AudioClass();
  let engine = null;      // 只有 Host 或單機模式持有權威引擎
  let net = null;
  let currentState = null; // 當前視角狀態 (Host 由 engine.getStateForSeat 產生，Guest 由 Host 同步)
  let selectedTileId = null;
  let calloutTimer = null;
  let lastShownSettlementHand = 0;
  let countdownInterval = null;
  let localTurnDeadline = null;
  let lastTickSec = null;
  let autoPlayOnTing = false;
  let autoPlayTimer = null;
  let matchTimerInterval = null;
  let matchAnchorTime = null;
  let matchFixedElapsedMs = null;

  // 記錄各座位的遠端/本地視訊串流 (避免重繪 DOM 時中斷視訊播放)
  const seatStreams = new Map(); // seat -> MediaStream
  let speakingSeats = new Set();

  // DOM 捷徑
  const $ = id => document.getElementById(id);

  // =========================================================================
  // 初始化與事件綁定
  // =========================================================================
  function init() {
    initNetwork();
    bindLobbyEvents();
    bindGameEvents();
    checkInviteUrl();
  }

  function checkInviteUrl() {
    const params = new URLSearchParams(window.location.search);
    const room = params.get('room');
    if (room) {
      $('input-join-room').value = room.toUpperCase();
      showToast(`已自動填入好友房號 ${room.toUpperCase()}，輸入暱稱即可加入！`);
    }
  }

  function initNetwork() {
    net = new NetworkClass({
      onStatus: msg => setLobbyStatus(msg, false),
      onError: msg => {
        setLobbyStatus(msg, true);
        showToast(msg);
      },
      onConnected: ({ isHost, isSolo, roomCode, seat }) => {
        setLobbyStatus('', false);
        $('wr-room-code').textContent = roomCode;
        $('hud-room-code').textContent = roomCode;

        if (isHost) {
          const [baseScore, taiScore] = $('select-stakes').value.split(',').map(Number);
          const totalRounds = Number($('select-rounds').value);
          const turnTimeLimit = Number($('select-turn-time').value);
          engine = new EngineClass({
            baseScore,
            taiScore,
            totalRounds,
            turnTimeLimit,
            onStateChange: eng => handleHostStateChange(eng),
            onEvent: ev => handleHostGameEvent(ev)
          });
          engine.setSeatPlayer(0, { name: net.myName, peerId: net.myPeerId || 'local', isBot: false });

          if (isSolo) {
            // 單機模式直接開局
            switchToGameScreen();
            engine.startNewMatch();
            return;
          }
        }

        // 線上模式顯示等待室
        $('waiting-room').classList.remove('hidden');
        $('btn-start-match').classList.toggle('hidden', !isHost);
        if (isHost) {
          renderWaitingRoom(engine.getStateForSeat(0));
        } else {
          showToast(`已加入房間 ${roomCode} (座位 ${Tiles.WIND_NAMES[seat]})，等待房主開局...`);
        }
      },
      onGuestJoin: ({ name, peerId }) => {
        if (!engine) return -1;
        // 找一個電腦空位分配給真人房客
        const botSeat = engine.players.find(p => p.isBot);
        if (!botSeat) return -1;
        engine.setSeatPlayer(botSeat.seat, { name, peerId, isBot: false });
        showToast(`👋 ${name} 加入了房間 (${Tiles.WIND_NAMES[botSeat.seat]}家)`);
        return botSeat.seat;
      },
      onGuestLeave: seat => {
        if (!engine) return;
        const oldName = engine.players[seat].name;
        engine.setSeatPlayer(seat, { name: `電腦 ${seat}`, peerId: null, isBot: true });
        showToast(`⚠️ ${oldName} 已離線，由電腦自動代打`);
        if (engine.phase === 'playing' || engine.phase === 'claim') {
          engine.scheduleBotIfNeeded();
          engine.scheduleClaimBots();
        }
      },
      onHostReceiveMessage: msg => {
        if (!engine) return;
        if (msg.type === 'chat') {
          appendChatMessage(msg);
          for (const conn of net.guestConns.values()) {
            if (conn.open) conn.send(msg);
          }
          return;
        }
        if (msg.type === 'action') {
          dispatchHostAction(msg.seat, msg);
        }
      },
      onStateSync: state => {
        currentState = state;
        if (state.phase === 'lobby') {
          renderWaitingRoom(state);
        } else {
          switchToGameScreen();
          renderTable(state);
        }
      },
      onGameEvent: ev => handleClientGameEvent(ev),
      onChatMessage: msg => appendChatMessage(msg),
      onLocalStream: (stream, { micEnabled, camEnabled }) => {
        if (stream) {
          seatStreams.set(net.mySeat, stream);
        } else {
          seatStreams.delete(net.mySeat);
        }
        updateAVButtons(!!stream, micEnabled, camEnabled);
        refreshAllVideoElements();
      },
      onMediaToggle: ({ micEnabled, camEnabled }) => {
        updateAVButtons(!!net.localStream, micEnabled, camEnabled);
      },
      onRemoteStream: (seat, _peerId, stream) => {
        seatStreams.set(seat, stream);
        refreshAllVideoElements();
      },
      onRemoteStreamRemoved: seat => {
        seatStreams.delete(seat);
        refreshAllVideoElements();
      },
      onSpeakingUpdate: seatsSet => {
        speakingSeats = seatsSet;
        updateSpeakingRings();
      }
    });
  }

  // =========================================================================
  // Host 權威狀態分發與動作執行
  // =========================================================================
  function handleHostStateChange(eng) {
    const hostState = eng.getStateForSeat(0);
    currentState = hostState;

    if (hostState.phase === 'lobby') {
      renderWaitingRoom(hostState);
    } else {
      switchToGameScreen();
      renderTable(hostState);
    }

    // 針對每位真人房客發送專屬視角 (隱藏他人手牌)
    if (!net.isSolo) {
      for (const seat of net.guestConns.keys()) {
        net.sendStateToGuest(seat, eng.getStateForSeat(seat));
      }
    }
  }

  function handleHostGameEvent(ev) {
    handleClientGameEvent(ev);
    if (!net.isSolo) {
      net.broadcastEvent(ev);
    }
  }

  function dispatchHostAction(seat, payload) {
    if (!engine) return;
    if (payload.action === 'discard') {
      engine.handleDiscard(seat, payload.tileId);
    } else if (payload.action === 'claim') {
      engine.handleClaimResponse(seat, payload.claimAction);
    } else if (payload.action === 'self_action') {
      engine.handleSelfAction(seat, payload.selfAction);
    } else if (payload.action === 'next_round' && seat === 0) {
      if (engine.phase === 'game_end') engine.startNewMatch();
      else engine.startRound();
    }
  }

  function sendPlayerAction(payload) {
    if (net.isHost) {
      dispatchHostAction(net.mySeat, payload);
    } else {
      net.sendActionToHost(payload);
    }
  }

  // =========================================================================
  // 音效、喊牌語音與視覺特效
  // =========================================================================
  function handleClientGameEvent(ev) {
    if (!ev) return;
    if (ev.type === 'draw') {
      audio.playDraw();
    } else if (ev.type === 'discard') {
      audio.playDiscard();
    } else if (ev.type === 'flower') {
      showCallout('補花！');
      audio.speak('補花');
    } else if (ev.type === 'chow') {
      showCallout('吃！');
      audio.playTileClack(850);
      audio.speak('吃');
    } else if (ev.type === 'pong') {
      showCallout('碰！');
      audio.playTileClack(950);
      audio.speak('碰');
    } else if (ev.type === 'kong') {
      showCallout(ev.concealed ? '暗槓！' : '槓！');
      audio.playTileClack(1100);
      audio.speak(ev.concealed ? '暗槓' : '槓');
    } else if (ev.type === 'self_hu') {
      showCallout('自摸！');
      audio.playWinFanfare();
      audio.speak('自摸');
    } else if (ev.type === 'hu') {
      showCallout('胡了！');
      audio.playWinFanfare();
      audio.speak('胡了');
    } else if (ev.type === 'draw_round') {
      showCallout('臭莊流局');
      audio.speak('流局');
    } else if (ev.type === 'timeout_discard') {
      showToast(`⏱ ${ev.playerName} 出牌超時，系統已自動出牌`);
    }
  }

  function showCallout(text) {
    const el = $('callout-banner');
    el.textContent = text;
    el.classList.remove('hidden');
    if (calloutTimer) clearTimeout(calloutTimer);
    calloutTimer = setTimeout(() => el.classList.add('hidden'), 1400);
  }

  // =========================================================================
  // 大廳與等待室事件
  // =========================================================================
  function bindLobbyEvents() {
    $('btn-create-room').addEventListener('click', () => {
      const name = $('input-nickname').value.trim() || '房主';
      const customCode = $('input-custom-room').value.trim();
      net.createRoom(name, customCode);
    });

    $('btn-join-room').addEventListener('click', () => {
      const name = $('input-nickname').value.trim() || '牌友';
      const code = $('input-join-room').value.trim();
      net.joinRoom(name, code);
    });

    $('btn-solo-play').addEventListener('click', () => {
      const name = $('input-nickname').value.trim() || '玩家';
      net.startSolo(name);
    });

    $('btn-copy-link').addEventListener('click', copyInviteLink);
    $('hud-room-pill').addEventListener('click', copyInviteLink);

    $('btn-wr-av').addEventListener('click', async () => {
      const ok = await net.enableMedia({ video: true, audio: true });
      if (ok) showToast('視訊與麥克風已就緒！開局後將自動與好友連線。');
    });

    $('btn-start-match').addEventListener('click', () => {
      if (engine && net.isHost) {
        switchToGameScreen();
        engine.startNewMatch();
      }
    });

    $('btn-leave-room').addEventListener('click', () => {
      net.destroy();
      engine = null;
      $('waiting-room').classList.add('hidden');
      setLobbyStatus('已離開房間。', false);
    });
  }

  function renderWaitingRoom(state) {
    const timerText = state.turnTimeLimit > 0 ? `${state.turnTimeLimit}秒計時` : '不限時';
    const stakesText = `${state.baseScore}底 / ${state.taiScore}台・${state.totalRounds === 1 ? '東風戰' : '正宗一將'}・${timerText}`;
    $('wr-rules-label').textContent = stakesText;
    $('wr-seats').innerHTML = state.players.map((p, idx) => `
      <div class="wr-seat-card ${p.isBot ? '' : 'human'}">
        <div class="wr-seat-wind">${Tiles.WIND_NAMES[idx]}家</div>
        <div class="wr-seat-name">${escapeHtml(p.name)}</div>
        <div class="wr-seat-tag">${p.isBot ? '🤖 電腦補位' : (idx === 0 ? '👑 房主' : '🟢 真人已連線')}</div>
      </div>
    `).join('');
  }

  function switchToGameScreen() {
    $('lobby-screen').classList.remove('active');
    $('game-screen').classList.add('active');
  }

  function copyInviteLink() {
    if (!net.roomCode || net.isSolo) {
      showToast('目前為單機模式，若要邀好友請開線上房間！');
      return;
    }
    const url = `${window.location.origin}${window.location.pathname}?room=${net.roomCode}`;
    navigator.clipboard?.writeText(url).then(() => {
      showToast(`已複製邀請連結！房號：${net.roomCode}`);
    }).catch(() => {
      prompt('請複製以下邀請連結給好友：', url);
    });
  }

  // =========================================================================
  // 牌桌事件綁定 (視訊/語音、音效、聊天、Modal)
  // =========================================================================
  function bindGameEvents() {
    $('btn-av-join').addEventListener('click', async () => {
      await net.enableMedia({ video: true, audio: true });
    });

    $('btn-toggle-mic').addEventListener('click', () => net.toggleMic());
    $('btn-toggle-cam').addEventListener('click', () => net.toggleCam());
    $('btn-auto-ting').addEventListener('click', () => toggleAutoPlayOnTing());

    $('btn-toggle-sound').addEventListener('click', () => {
      audio.sfxEnabled = !audio.sfxEnabled;
      audio.voiceEnabled = audio.sfxEnabled;
      $('btn-toggle-sound').innerHTML = audio.sfxEnabled
        ? '🔊<span class="btn-label"> 音效開</span>'
        : '🔇<span class="btn-label"> 靜音</span>';
    });

    $('btn-open-ledger').addEventListener('click', () => {
      renderLedgerModal();
      $('ledger-modal').classList.remove('hidden');
    });

    $('btn-open-rules').addEventListener('click', () => {
      $('rules-modal').classList.remove('hidden');
    });

    $('btn-toggle-chat').addEventListener('click', () => {
      $('chat-drawer').classList.toggle('hidden');
    });
    $('btn-close-chat').addEventListener('click', () => {
      $('chat-drawer').classList.add('hidden');
    });

    document.querySelectorAll('.chip').forEach(btn => {
      btn.addEventListener('click', () => {
        net.sendChat(btn.dataset.phrase);
      });
    });

    $('chat-form').addEventListener('submit', e => {
      e.preventDefault();
      const input = $('chat-input');
      const text = input.value.trim();
      if (!text) return;
      net.sendChat(text);
      input.value = '';
    });

    $('btn-settle-next').addEventListener('click', () => {
      $('settlement-modal').classList.add('hidden');
      sendPlayerAction({ action: 'next_round' });
    });
    $('btn-settle-close').addEventListener('click', () => {
      $('settlement-modal').classList.add('hidden');
    });

    $('btn-copy-ledger').addEventListener('click', copyLedgerText);

    document.querySelectorAll('.modal-close').forEach(btn => {
      btn.addEventListener('click', () => {
        $(btn.dataset.close).classList.add('hidden');
      });
    });

    $('btn-exit-game').addEventListener('click', () => {
      if (!confirm('確定要離開牌桌返回大廳嗎？')) return;
      if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
      if (matchTimerInterval) { clearInterval(matchTimerInterval); matchTimerInterval = null; }
      matchAnchorTime = null;
      matchFixedElapsedMs = null;
      clearAutoPlayTimer();
      autoPlayOnTing = false;
      updateAutoTingButton();
      net.destroy();
      engine = null;
      currentState = null;
      seatStreams.clear();
      $('game-screen').classList.remove('active');
      $('lobby-screen').classList.add('active');
      $('waiting-room').classList.add('hidden');
    });
  }

  function updateAVButtons(hasStream, micEnabled, camEnabled) {
    $('btn-av-join').classList.toggle('hidden', hasStream);
    $('btn-toggle-mic').classList.toggle('hidden', !hasStream);
    $('btn-toggle-cam').classList.toggle('hidden', !hasStream);

    const micBtn = $('btn-toggle-mic');
    micBtn.innerHTML = micEnabled
      ? '🎤<span class="btn-label"> 麥克風開</span>'
      : '🔇<span class="btn-label"> 麥克風關</span>';
    micBtn.classList.toggle('btn-active-on', micEnabled);
    micBtn.classList.toggle('btn-active-off', !micEnabled);

    const camBtn = $('btn-toggle-cam');
    camBtn.innerHTML = camEnabled
      ? '📷<span class="btn-label"> 鏡頭開</span>'
      : '🚫<span class="btn-label"> 鏡頭關</span>';
    camBtn.classList.toggle('btn-active-on', camEnabled);
    camBtn.classList.toggle('btn-active-off', !camEnabled);
  }

  // =========================================================================
  // 核心牌桌渲染
  // =========================================================================
  function renderTable(state) {
    const mySeat = state.mySeat;

    // 頂部 HUD
    const streakText = state.dealerStreak > 0 ? `・連${state.dealerStreak}拉${state.dealerStreak}` : '';
    $('hud-round-info').textContent = `${state.roundWindName}風圈 第${state.handNumber}局${streakText}`;
    $('hud-wall-count').textContent = state.wallRemaining;
    $('hud-stakes').textContent = `${state.baseScore} / ${state.taiScore}${state.turnTimeLimit > 0 ? ` · ${state.turnTimeLimit}s` : ''}`;
    $('compass-round').textContent = `${state.roundWindName}風`;
    $('compass-wall').textContent = state.wallRemaining;
    syncCountdownTimer(state);
    syncMatchTimer(state);

    // 相對座位對應: pos 0=自己(下), 1=下家(右), 2=對家(上), 3=上家(左)
    for (let pos = 0; pos < 4; pos++) {
      const seat = (mySeat + pos) % 4;
      const p = state.players[seat];
      const isTurn = state.phase === 'playing' && state.currentTurn === seat;

      // 羅盤方位字與亮燈
      const cw = $(`cw-${pos}`);
      if (cw) {
        cw.textContent = p.seatWindName;
        cw.classList.toggle('active', isTurn);
      }

      // 玩家卡片 (頭像/視訊、名字、分數、花牌)
      renderPlayerCard(pos, p, state, isTurn);

      // 亮出面子 (吃/碰/槓)
      renderMelds(pos, p.melds);

      // 牌河
      renderDiscardRiver(pos, p.discards, state.lastDiscard && state.lastDiscard.seat === seat ? state.lastDiscard.tile.id : null);

      // 手牌
      if (pos === 0) {
        renderMyHand(p, state);
      } else {
        renderOtherHand(pos, p, state.phase === 'round_end' || state.phase === 'game_end');
      }
    }

    // 吃碰槓胡操作列
    renderActionBar(state);

    // 聽牌提示
    renderTingHint(state);

    // 聽牌自動摸打排程
    scheduleAutoPlayIfTing(state);

    // 結算視窗
    if (state.phase === 'playing') {
      lastShownSettlementHand = 0;
    } else if ((state.phase === 'round_end' || state.phase === 'game_end') && state.lastSettlement) {
      if (lastShownSettlementHand !== state.lastSettlement.handNumber) {
        lastShownSettlementHand = state.lastSettlement.handNumber;
        renderSettlementModal(state);
        $('settlement-modal').classList.remove('hidden');
      }
    }
  }

  function renderPlayerCard(pos, p, state, isTurn) {
    const card = $(`card-pos-${pos}`);
    const isDealer = p.seat === state.dealerSeat;
    const isSpeaking = speakingSeats.has(p.seat);
    card.dataset.seat = p.seat;
    card.classList.toggle('active-turn', isTurn);
    card.classList.toggle('speaking', isSpeaking);

    // 只在尚未建立或座位變更時重建外殼，保留 <video> 元素不閃爍
    if (card.dataset.builtSeat !== String(p.seat)) {
      card.dataset.builtSeat = String(p.seat);
      card.innerHTML = `
        <div class="video-box">
          <video autoplay playsinline ${pos === 0 ? 'muted' : ''}></video>
          <div class="avatar-fallback">${p.isBot ? '🤖' : '👤'}</div>
          <span class="wind-tag"></span>
          <span class="dealer-tag hidden">莊</span>
          <span class="hand-count-tag"></span>
        </div>
        <div class="player-meta">
          <span class="player-name"></span>
          <span class="player-score"></span>
        </div>
        <div class="flower-strip"></div>
      `;
    }

    card.querySelector('.wind-tag').textContent = p.seatWindName;
    const dealerTag = card.querySelector('.dealer-tag');
    dealerTag.classList.toggle('hidden', !isDealer);
    dealerTag.textContent = state.dealerStreak > 0 ? `莊連${state.dealerStreak}` : '莊';

    const countTag = card.querySelector('.hand-count-tag');
    if (countTag) {
      countTag.textContent = pos === 0 ? '' : `${p.handCount}張`;
      countTag.classList.toggle('hidden', pos === 0);
    }

    card.querySelector('.player-name').textContent = p.name;
    const scoreEl = card.querySelector('.player-score');
    scoreEl.textContent = `${p.score >= 0 ? '+' : ''}${p.score}`;
    scoreEl.classList.toggle('neg', p.score < 0);

    const avatarEl = card.querySelector('.avatar-fallback');
    avatarEl.textContent = p.isBot ? '🤖' : '👤';

    // 花牌條
    card.querySelector('.flower-strip').innerHTML = p.flowers.map(f =>
      `<span class="flower-badge ${f.value > 4 ? 'plant' : ''}">${f.label}</span>`
    ).join('');

    // 綁定視訊串流
    bindVideoStreamToCard(card, p.seat);
  }

  function bindVideoStreamToCard(card, seat) {
    const video = card.querySelector('video');
    const avatar = card.querySelector('.avatar-fallback');
    if (!video) return;
    const stream = seatStreams.get(seat);
    if (stream) {
      if (video.srcObject !== stream) video.srcObject = stream;
      const hasLiveVideo = stream.getVideoTracks().some(t => t.enabled && t.readyState === 'live');
      video.classList.toggle('hidden', !hasLiveVideo);
      avatar.classList.toggle('hidden', hasLiveVideo);
    } else {
      if (video.srcObject) video.srcObject = null;
      video.classList.add('hidden');
      avatar.classList.remove('hidden');
    }
  }

  function refreshAllVideoElements() {
    for (let pos = 0; pos < 4; pos++) {
      const card = $(`card-pos-${pos}`);
      if (card && card.dataset.seat !== undefined) {
        bindVideoStreamToCard(card, Number(card.dataset.seat));
      }
    }
  }

  function updateSpeakingRings() {
    for (let pos = 0; pos < 4; pos++) {
      const card = $(`card-pos-${pos}`);
      if (card && card.dataset.seat !== undefined) {
        card.classList.toggle('speaking', speakingSeats.has(Number(card.dataset.seat)));
      }
    }
  }

  function renderMelds(pos, melds) {
    const container = $(`melds-pos-${pos}`);
    container.innerHTML = melds.map(m => {
      const tilesHtml = m.tiles.map((t, i) => {
        // 暗槓：中間兩張蓋牌，兩側亮牌或全蓋 (自己可看到最後一張提示)
        if (m.type === 'kong_concealed' && (i === 1 || i === 2)) {
          return `<div class="tile-back concealed-kong"></div>`;
        }
        return `<div class="tile tile-sm">${Tiles.renderTileFaceHTML(t)}</div>`;
      }).join('');
      return `<div class="meld-group">${tilesHtml}</div>`;
    }).join('');
  }

  function renderDiscardRiver(pos, discards, lastDiscardId) {
    const container = $(`river-pos-${pos}`);
    container.innerHTML = discards.map(t => `
      <div class="tile tile-discard ${t.id === lastDiscardId ? 'last-discard' : ''}" title="${t.label}">
        ${Tiles.renderTileFaceHTML(t)}
      </div>
    `).join('');
  }

  function syncCountdownTimer(state) {
    const timerEl = $('compass-timer');
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }

    if (!state || !state.turnRemainingMs || state.turnRemainingMs <= 0 || (state.phase !== 'playing' && state.phase !== 'claim')) {
      localTurnDeadline = null;
      lastTickSec = null;
      timerEl.classList.add('hidden');
      return;
    }

    localTurnDeadline = Date.now() + state.turnRemainingMs;
    lastTickSec = null;
    const isMyUrgentTurn = (state.phase === 'playing' && state.currentTurn === state.mySeat) ||
      (state.phase === 'claim' && state.myClaim && !state.myClaim.responded);

    const updateTimerUI = () => {
      const remMs = Math.max(0, localTurnDeadline - Date.now());
      const sec = Math.ceil(remMs / 1000);
      timerEl.textContent = `⏱ ${sec}s`;
      timerEl.classList.remove('hidden', 'warn', 'urgent');
      if (sec <= 3) {
        timerEl.classList.add('urgent');
        if (isMyUrgentTurn && sec > 0 && lastTickSec !== sec) {
          audio.playTick();
        }
      } else if (sec <= 5) {
        timerEl.classList.add('warn');
      }
      lastTickSec = sec;
      if (remMs <= 0 && countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
      }
    };

    updateTimerUI();
    countdownInterval = setInterval(updateTimerUI, 200);
  }

  function formatDurationClock(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatDurationChinese(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h} 小時 ${m} 分 ${s} 秒`;
    if (m > 0) return `${m} 分 ${s} 秒`;
    return `${s} 秒`;
  }

  function getCurrentMatchElapsedMs() {
    if (matchFixedElapsedMs !== null) return matchFixedElapsedMs;
    if (matchAnchorTime !== null) return Math.max(0, Date.now() - matchAnchorTime);
    return currentState?.matchElapsedMs || 0;
  }

  function syncMatchTimer(state) {
    const el = $('hud-match-time');
    if (!el || !state) return;

    if (state.matchFinished || state.phase === 'game_end') {
      matchFixedElapsedMs = state.lastSettlement?.matchDurationMs ?? state.matchElapsedMs ?? getCurrentMatchElapsedMs();
      matchAnchorTime = null;
      if (matchTimerInterval) {
        clearInterval(matchTimerInterval);
        matchTimerInterval = null;
      }
      el.textContent = `🏁 ${formatDurationClock(matchFixedElapsedMs)}`;
      return;
    }

    matchFixedElapsedMs = null;
    matchAnchorTime = Date.now() - (state.matchElapsedMs || 0);
    el.textContent = `⏱ ${formatDurationClock(getCurrentMatchElapsedMs())}`;

    if (!matchTimerInterval) {
      matchTimerInterval = setInterval(() => {
        if (!currentState || currentState.phase === 'lobby' || currentState.phase === 'game_end') return;
        const tEl = $('hud-match-time');
        if (tEl) tEl.textContent = `⏱ ${formatDurationClock(getCurrentMatchElapsedMs())}`;
      }, 1000);
    }
  }

  function renderOtherHand(pos, p, reveal) {
    const container = $(`hand-pos-${pos}`);
    if (reveal && p.hand.length > 0) {
      container.innerHTML = p.hand.map(t => `<div class="tile tile-sm">${Tiles.renderTileFaceHTML(t)}</div>`).join('');
      return;
    }
    const cls = pos === 2 ? 'h' : 'v';
    const count = Math.min(p.handCount, 17);
    container.innerHTML = Array.from({ length: count }, () => `<div class="tile-back ${cls}"></div>`).join('');
  }

  function renderMyHand(p, state) {
    const container = $('hand-pos-0');
    const canDiscard = state.phase === 'playing' && state.currentTurn === p.seat && p.hand.length % 3 === 2;

    if (!p.hand.some(t => t.id === selectedTileId)) {
      selectedTileId = null;
    }

    // 將剛摸進的新牌獨立排在最右側，方便辨識（出牌後再自動理牌）
    const orderedHand = p.justDrawnTileId !== null
      ? [
          ...p.hand.filter(t => t.id !== p.justDrawnTileId),
          ...p.hand.filter(t => t.id === p.justDrawnTileId)
        ]
      : p.hand;

    container.innerHTML = orderedHand.map(t => {
      const isSelected = t.id === selectedTileId;
      const isJustDrawn = t.id === p.justDrawnTileId;
      return `
        <div class="tile tile-hand ${isSelected ? 'selected' : ''} ${isJustDrawn ? 'just-drawn' : ''}"
             data-tile-id="${t.id}" title="${t.label}${isJustDrawn ? ' (剛摸進)' : ''}${canDiscard ? ' (再點一次出牌)' : ''}">
          ${Tiles.renderTileFaceHTML(t)}
        </div>
      `;
    }).join('');

    container.querySelectorAll('.tile-hand').forEach(el => {
      el.addEventListener('click', () => {
        const tileId = Number(el.dataset.tileId);
        if (!canDiscard) {
          selectedTileId = selectedTileId === tileId ? null : tileId;
          renderMyHand(p, state);
          return;
        }
        // 點第一次選取 (並顯示聽牌預覽)，點第二次直接打出！
        if (selectedTileId === tileId) {
          selectedTileId = null;
          sendPlayerAction({ action: 'discard', tileId });
        } else {
          selectedTileId = tileId;
          audio.playTileClack(500);
          renderMyHand(p, state);
          renderTingHint(state);
        }
      });
    });
  }

  // =========================================================================
  // 吃 / 碰 / 槓 / 胡 / 自摸 操作按鈕
  // =========================================================================
  function renderActionBar(state) {
    const bar = $('action-bar');
    const picker = $('chow-picker');
    picker.classList.add('hidden');
    bar.innerHTML = '';

    const buttons = [];

    // 0. 局末若使用者關閉了結算視窗，提供快速重開結算或開始下一局按鈕
    if (state.phase === 'round_end' || state.phase === 'game_end') {
      buttons.push({
        label: '查看結算',
        cls: 'act-pong',
        onClick: () => {
          renderSettlementModal(state);
          $('settlement-modal').classList.remove('hidden');
        }
      });
      if (net.isHost) {
        buttons.push({
          label: state.phase === 'game_end' ? '新的一將' : '開始下一局',
          cls: 'act-hu',
          onClick: () => {
            $('settlement-modal').classList.add('hidden');
            sendPlayerAction({ action: 'next_round' });
          }
        });
      }
    }

    // 1. 輪到自己時的自摸 / 暗槓 / 加槓
    if (state.phase === 'playing' && state.selfActions && state.selfActions.length > 0) {
      for (const act of state.selfActions) {
        if (act.type === 'self_hu') {
          buttons.push({ label: '自摸胡！', cls: 'act-hu', onClick: () => sendPlayerAction({ action: 'self_action', selfAction: act }) });
        } else if (act.type === 'kong_concealed') {
          const t = Tiles.tileFromCode(act.code);
          buttons.push({ label: `暗槓 ${t.label}`, cls: 'act-kong', onClick: () => sendPlayerAction({ action: 'self_action', selfAction: act }) });
        } else if (act.type === 'kong_added') {
          const t = Tiles.tileFromCode(act.code);
          buttons.push({ label: `加槓 ${t.label}`, cls: 'act-kong', onClick: () => sendPlayerAction({ action: 'self_action', selfAction: act }) });
        }
      }
    }

    // 2. 別人打牌時的 吃 / 碰 / 明槓 / 胡 / 過
    if (state.phase === 'claim' && state.myClaim && !state.myClaim.responded) {
      const opts = state.myClaim.options;
      if (opts.some(o => o.type === 'hu')) {
        buttons.push({ label: '胡！', cls: 'act-hu', onClick: () => sendPlayerAction({ action: 'claim', claimAction: { type: 'hu' } }) });
      }
      if (opts.some(o => o.type === 'kong_exposed')) {
        buttons.push({ label: '槓', cls: 'act-kong', onClick: () => sendPlayerAction({ action: 'claim', claimAction: { type: 'kong_exposed' } }) });
      }
      if (opts.some(o => o.type === 'pong')) {
        buttons.push({ label: '碰', cls: 'act-pong', onClick: () => sendPlayerAction({ action: 'claim', claimAction: { type: 'pong' } }) });
      }
      const chowOpt = opts.find(o => o.type === 'chow');
      if (chowOpt) {
        buttons.push({
          label: '吃',
          cls: 'act-chow',
          onClick: () => {
            if (chowOpt.combos.length === 1) {
              sendPlayerAction({ action: 'claim', claimAction: { type: 'chow', comboIndex: 0 } });
            } else {
              showChowPicker(chowOpt.combos, state.lastDiscard.tile);
            }
          }
        });
      }
      buttons.push({ label: '過', cls: 'act-pass', onClick: () => sendPlayerAction({ action: 'claim', claimAction: { type: 'pass' } }) });
    }

    if (buttons.length === 0) {
      bar.classList.add('hidden');
      return;
    }

    for (const b of buttons) {
      const el = document.createElement('button');
      el.className = `btn-action ${b.cls}`;
      el.textContent = b.label;
      el.addEventListener('click', b.onClick);
      bar.appendChild(el);
    }
    bar.classList.remove('hidden');
  }

  function showChowPicker(combos, discardTile) {
    const picker = $('chow-picker');
    picker.innerHTML = combos.map((combo, idx) => {
      const sorted = Tiles.sortTiles([combo[0], combo[1], discardTile]);
      return `
        <div class="chow-option" data-idx="${idx}">
          ${sorted.map(t => `<div class="tile tile-sm">${Tiles.renderTileFaceHTML(t)}</div>`).join('')}
        </div>
      `;
    }).join('');
    picker.querySelectorAll('.chow-option').forEach(el => {
      el.addEventListener('click', () => {
        picker.classList.add('hidden');
        sendPlayerAction({ action: 'claim', claimAction: { type: 'chow', comboIndex: Number(el.dataset.idx) } });
      });
    });
    picker.classList.remove('hidden');
  }

  // =========================================================================
  // 聽牌小幫手 (計算聽哪些牌 + 剩餘張數)
  // =========================================================================
  function renderTingHint(state) {
    const bar = $('ting-bar');
    if (state.phase !== 'playing' && state.phase !== 'claim') {
      bar.classList.add('hidden');
      return;
    }
    const me = state.players[state.mySeat];
    let evalHand = me.hand;
    let label = '聽牌中：';

    // 若輪到自己 (17張)：優先檢查選中的牌，否則檢查不打剛摸那張是否已處於聽牌狀態
    if (me.hand.length % 3 === 2) {
      if (selectedTileId) {
        evalHand = me.hand.filter(t => t.id !== selectedTileId);
        label = '打這張可聽：';
      } else if (me.justDrawnTileId !== null) {
        evalHand = me.hand.filter(t => t.id !== me.justDrawnTileId);
        label = '聽牌中：';
      } else {
        bar.classList.add('hidden');
        return;
      }
    }

    if (evalHand.length % 3 !== 1) {
      bar.classList.add('hidden');
      return;
    }

    const waits = Hu.getWaitingTiles(evalHand, me.melds);
    if (waits.length === 0) {
      bar.classList.add('hidden');
      return;
    }

    // 計算各張聽牌的場上可見剩餘張數
    const visibleCounts = {};
    const addCount = code => { visibleCounts[code] = (visibleCounts[code] || 0) + 1; };
    for (const t of me.hand) addCount(t.code);
    for (const p of state.players) {
      for (const d of p.discards) addCount(d.code);
      for (const m of p.melds) {
        if (m.type !== 'kong_concealed' || p.seat === state.mySeat) {
          for (const t of m.tiles) addCount(t.code);
        }
      }
    }

    bar.classList.toggle('auto-active', autoPlayOnTing && label === '聽牌中：');
    bar.innerHTML = `
      <span class="ting-label">🔥 ${label}</span>
      <div class="ting-tiles">
        ${waits.slice(0, 9).map(code => {
          const tile = Tiles.tileFromCode(code);
          const rem = Math.max(0, 4 - (visibleCounts[code] || 0));
          return `
            <div class="ting-item">
              <div class="tile tile-sm">${Tiles.renderTileFaceHTML(tile)}</div>
              <span class="ting-rem">剩${rem}</span>
            </div>
          `;
        }).join('')}
      </div>
      <button type="button" class="btn-ting-auto ${autoPlayOnTing ? 'on' : ''}" id="btn-ting-inline-auto">
        ${autoPlayOnTing ? '⚡ 自動摸打中 (取消)' : '⚡ 開啟自動摸打'}
      </button>
    `;
    bar.querySelector('#btn-ting-inline-auto')?.addEventListener('click', () => toggleAutoPlayOnTing());
    bar.classList.remove('hidden');
  }

  function clearAutoPlayTimer() {
    if (autoPlayTimer) {
      clearTimeout(autoPlayTimer);
      autoPlayTimer = null;
    }
  }

  function updateAutoTingButton() {
    const btn = $('btn-auto-ting');
    if (!btn) return;
    btn.classList.toggle('btn-active-on', autoPlayOnTing);
    btn.innerHTML = autoPlayOnTing
      ? '⚡<span class="btn-label"> 自動摸打開</span>'
      : '⚡<span class="btn-label"> 聽牌自動打</span>';
  }

  function toggleAutoPlayOnTing(forceVal) {
    autoPlayOnTing = typeof forceVal === 'boolean' ? forceVal : !autoPlayOnTing;
    clearAutoPlayTimer();
    updateAutoTingButton();
    showToast(autoPlayOnTing
      ? '⚡ 已開啟「聽牌自動摸打」（自摸、胡牌、暗槓/加槓會自動暫停）'
      : '已關閉聽牌自動摸打');
    if (currentState) {
      renderTingHint(currentState);
      scheduleAutoPlayIfTing(currentState);
    }
  }

  /**
   * 聽牌後自動摸牌打牌邏輯：
   * - 輪到自己摸牌時：若已聽牌且沒有自摸/暗槓/加槓，短暫延遲後自動打出剛摸進的牌
   * - 別人打牌觸發回應時：若已聽牌且不能胡，自動「過」牌不打斷聽牌；若能胡則立刻停下來讓你按胡！
   */
  function scheduleAutoPlayIfTing(state) {
    clearAutoPlayTimer();
    if (!autoPlayOnTing || !state) return;
    if (state.phase !== 'playing' && state.phase !== 'claim') return;

    const me = state.players[state.mySeat];
    if (!me) return;

    // 1. 別人打牌時：若已聽牌
    if (state.phase === 'claim' && state.myClaim && !state.myClaim.responded) {
      if (me.hand.length % 3 !== 1) return;
      const waits = Hu.getWaitingTiles(me.hand, me.melds);
      if (waits.length === 0) return;

      const canHu = state.myClaim.options.some(o => o.type === 'hu');
      if (canHu) {
        showToast('🎉 可以胡牌了！已為你保留胡牌按鈕');
        return;
      }
      autoPlayTimer = setTimeout(() => {
        if (!autoPlayOnTing || !currentState || currentState.phase !== 'claim') return;
        sendPlayerAction({ action: 'claim', claimAction: { type: 'pass' } });
      }, 450);
      return;
    }

    // 2. 輪到自己出牌時：檢查摸牌前是否已聽牌
    if (state.phase === 'playing' && state.currentTurn === state.mySeat && me.hand.length % 3 === 2) {
      if (me.justDrawnTileId === null) return;
      const handBeforeDraw = me.hand.filter(t => t.id !== me.justDrawnTileId);
      const waits = Hu.getWaitingTiles(handBeforeDraw, me.melds);
      if (waits.length === 0) return;

      // 有自摸、暗槓或加槓時暫停讓玩家決定
      if (state.selfActions && state.selfActions.length > 0) {
        if (state.selfActions.some(a => a.type === 'self_hu')) {
          showToast('🎉 自摸胡牌了！快按「自摸胡！」');
        } else {
          showToast('⚡ 可暗槓/加槓，已暫停自動摸打');
        }
        return;
      }

      const discardId = me.justDrawnTileId;
      autoPlayTimer = setTimeout(() => {
        if (!autoPlayOnTing || !currentState || currentState.phase !== 'playing' || currentState.currentTurn !== currentState.mySeat) return;
        selectedTileId = null;
        sendPlayerAction({ action: 'discard', tileId: discardId });
      }, 650);
    }
  }

  // =========================================================================
  // 結算視窗與戰績總表
  // =========================================================================
  function renderSettlementModal(state) {
    const s = state.lastSettlement;
    const isGameEnd = state.phase === 'game_end';
    const nextBtn = $('btn-settle-next');
    nextBtn.classList.toggle('hidden', !net.isHost);
    nextBtn.textContent = isGameEnd ? '🏆 開始新的一將' : '🀄 開始下一局';

    if (s.type === 'draw') {
      $('settle-title').textContent = '🌊 臭莊流局';
      $('settle-subtitle').textContent = `${Tiles.WIND_NAMES[(s.roundWind - 1) % 4]}風圈 第${s.handNumber}局・鐵八墩流局，莊家連莊`;
      $('settle-body').innerHTML = `
        <p>本局剩餘 16 張鐵八墩無人胡牌，依台灣麻將規則流局臭莊，莊家繼續連莊！</p>
        ${buildScoreTableHTML(state.players, s.deltas, s.totals)}
      `;
      return;
    }

    const winType = s.isSelfDraw ? '自摸' : (s.isRobbingKong ? `搶槓 (${s.loserName})` : `放槍 (${s.loserName})`);
    const elapsedText = formatDurationChinese(s.matchDurationMs ?? getCurrentMatchElapsedMs());
    $('settle-title').textContent = isGameEnd
      ? `🏆 一將完賽！${s.winnerName} ${s.isSelfDraw ? '自摸胡牌' : '胡牌'}`
      : `🎉 ${s.winnerName} ${s.isSelfDraw ? '自摸胡牌！' : '胡牌！'}`;
    $('settle-subtitle').textContent = `${Tiles.WIND_NAMES[(s.roundWind - 1) % 4]}風圈 第${s.handNumber}局・${winType}・耗時 ${elapsedText}`;

    const gameEndBanner = isGameEnd
      ? `<div class="match-time-banner"><span>🏆 本場（${state.totalRounds === 1 ? '東風戰' : '正宗一將'}）已打完！共 ${state.history.length} 局</span><span>⏱ 總耗時：${elapsedText}</span></div>`
      : '';

    const meldsHtml = s.winningMelds.map(m =>
      `<div class="meld-group">${m.tiles.map(t => `<div class="tile tile-md">${Tiles.renderTileFaceHTML(t)}</div>`).join('')}</div>`
    ).join('');
    const handHtml = s.winningHand.map(t =>
      `<div class="tile tile-md ${t.id === s.winningTile.id ? 'selected' : ''}">${Tiles.renderTileFaceHTML(t)}</div>`
    ).join('');
    const flowerHtml = s.winningFlowers.length > 0
      ? `<div style="margin-left:8px;display:flex;gap:3px;">${s.winningFlowers.map(f => `<div class="tile tile-sm">${Tiles.renderTileFaceHTML(f)}</div>`).join('')}</div>`
      : '';

    const taiTagsHtml = s.taiItems.map(item =>
      `<span class="tai-tag">${item.name} +${item.tai}台</span>`
    ).join('');

    $('settle-body').innerHTML = `
      ${gameEndBanner}
      <div class="settle-hand-row">${meldsHtml} ${handHtml} ${flowerHtml}</div>
      <div class="tai-tags">${taiTagsHtml}</div>
      <div class="tai-total-banner">
        總計：<strong>${s.totalTai} 台</strong>（${s.baseScore}底 / ${s.taiScore}台，單家 ${s.baseScore + s.totalTai * s.taiScore} 分）
      </div>
      ${buildScoreTableHTML(state.players, s.deltas, s.totals)}
    `;
  }

  function buildScoreTableHTML(players, deltas, totals) {
    return `
      <table class="score-table">
        <thead>
          <tr><th>玩家</th><th>本局輸贏</th><th>累計總分</th></tr>
        </thead>
        <tbody>
          ${players.map((p, i) => {
            const d = deltas[i];
            const cls = d > 0 ? 'delta-pos' : (d < 0 ? 'delta-neg' : '');
            return `
              <tr>
                <td><strong>${escapeHtml(p.name)}</strong> (${p.seatWindName})</td>
                <td class="${cls}">${d > 0 ? '+' : ''}${d}</td>
                <td><strong>${totals[i] >= 0 ? '+' : ''}${totals[i]}</strong></td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    `;
  }

  function renderLedgerModal() {
    if (!currentState) return;
    const players = currentState.players;
    const history = currentState.history || [];
    const elapsedText = formatDurationChinese(getCurrentMatchElapsedMs());
    const statusText = currentState.phase === 'game_end' ? '已完賽總耗時' : '目前已進行';

    const timeBannerHtml = `
      <div class="match-time-banner">
        <span>${currentState.totalRounds === 1 ? '東風戰' : '正宗一將'}・共 ${history.length} 局</span>
        <span>⏱ ${statusText}：${elapsedText}</span>
      </div>
    `;

    const sorted = [...players].sort((a, b) => b.score - a.score);
    const rankHtml = `
      <table class="score-table">
        <thead><tr><th>名次</th><th>玩家</th><th>累計積分</th></tr></thead>
        <tbody>
          ${sorted.map((p, idx) => `
            <tr>
              <td>${['🥇', '🥈', '🥉', '4'][idx]}</td>
              <td><strong>${escapeHtml(p.name)}</strong></td>
              <td class="${p.score >= 0 ? 'delta-pos' : 'delta-neg'}">${p.score >= 0 ? '+' : ''}${p.score}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;

    const historyHtml = history.length === 0
      ? '<p class="muted">目前尚無已結算的牌局。</p>'
      : `
        <h4 style="color:var(--gold-soft);margin-top:6px;">逐局紀錄 (${history.length} 局)</h4>
        <table class="score-table">
          <thead><tr><th>局數</th><th>結果</th><th>台數</th><th>收支摘要</th></tr></thead>
          <tbody>
            ${history.map(h => {
              if (h.type === 'draw') {
                return `<tr><td>第${h.handNumber}局</td><td>臭莊流局</td><td>-</td><td>莊家連莊</td></tr>`;
              }
              const desc = h.isSelfDraw ? `${escapeHtml(h.winnerName)} 自摸` : `${escapeHtml(h.winnerName)} 胡 (${escapeHtml(h.loserName)}放槍)`;
              const winAmt = h.deltas[h.winnerSeat];
              return `<tr><td>第${h.handNumber}局</td><td>${desc}</td><td>${h.totalTai}台</td><td class="delta-pos">+${winAmt}</td></tr>`;
            }).join('')}
          </tbody>
        </table>
      `;

    $('ledger-body').innerHTML = timeBannerHtml + rankHtml + historyHtml;
  }

  function copyLedgerText() {
    if (!currentState) return;
    const elapsedText = formatDurationChinese(getCurrentMatchElapsedMs());
    const lines = [
      `🀄 台灣正宗 16 張麻將 — 戰績結算 (${currentState.baseScore}底/${currentState.taiScore}台)`,
      `共進行 ${currentState.history.length} 局｜⏱ 總耗時：${elapsedText}`,
      '--------------------',
      ...[...currentState.players]
        .sort((a, b) => b.score - a.score)
        .map((p, i) => `${i + 1}. ${p.name}：${p.score >= 0 ? '+' : ''}${p.score}`)
    ];
    navigator.clipboard?.writeText(lines.join('\n')).then(() => {
      showToast('已複製戰績文字，可直接貼到 LINE 群組！');
    });
  }

  // =========================================================================
  // 聊天與工具函式
  // =========================================================================
  function appendChatMessage(msg) {
    const box = $('chat-messages');
    const div = document.createElement('div');
    div.className = 'chat-msg';
    div.innerHTML = `<span class="sender">${escapeHtml(msg.name)}:</span><span>${escapeHtml(msg.text)}</span>`;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  function setLobbyStatus(msg, isError) {
    const el = $('lobby-status');
    if (!msg) {
      el.classList.add('hidden');
      return;
    }
    el.textContent = msg;
    el.classList.toggle('error', !!isError);
    el.classList.remove('hidden');
  }

  function showToast(msg) {
    const container = $('toast-container');
    const div = document.createElement('div');
    div.className = 'toast';
    div.textContent = msg;
    container.appendChild(div);
    setTimeout(() => div.remove(), 3200);
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  document.addEventListener('DOMContentLoaded', init);
})();
