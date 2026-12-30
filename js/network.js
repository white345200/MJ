/**
 * 台灣正宗 16 張麻將 — PeerJS 無伺服器 4 人連線 + WebRTC 視訊/語音全網狀通話
 * 可直接部署至 GitHub Pages，免自架後端即可與好友開房語音視訊打牌！
 */

const ROOM_PREFIX = 'twmj16-';

class MahjongNetwork {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.peer = null;
    this.isHost = false;
    this.isSolo = false;
    this.roomCode = '';
    this.myPeerId = '';
    this.myName = '玩家';
    this.mySeat = 0;

    // Host 使用: seat -> DataConnection
    this.guestConns = new Map();
    // Guest 使用: 與 Host 的 DataConnection
    this.hostConn = null;

    // WebRTC 視訊/語音
    this.localStream = null;
    this.mediaCalls = new Map(); // remotePeerId -> MediaConnection
    this.remoteStreams = new Map(); // remotePeerId -> MediaStream
    this.micEnabled = true;
    this.camEnabled = true;
    this.knownPeers = new Map(); // peerId -> { seat, name }
    this.audioAnalyzers = new Map(); // peerId -> { analyser, data }
    this.speakingTimer = null;
  }

  generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  /**
   * 單機練習模式 (不連線 PeerJS，直接與 3 位電腦對戰)
   */
  startSolo(playerName) {
    this.destroy();
    this.isHost = true;
    this.isSolo = true;
    this.myName = playerName || '玩家';
    this.mySeat = 0;
    this.roomCode = 'SOLO';
    this.cb.onConnected?.({ isHost: true, isSolo: true, roomCode: 'SOLO', seat: 0 });
  }

  /**
   * 房主開房 (使用 PeerJS 公開雲端信令伺服器)
   */
  createRoom(playerName, customCode = '') {
    this.destroy();
    if (typeof Peer === 'undefined') {
      this.cb.onError?.('PeerJS 尚未載入，請確認網路連線或先使用單機練習模式。');
      return;
    }

    this.isHost = true;
    this.isSolo = false;
    this.myName = playerName || '房主';
    this.mySeat = 0;
    this.roomCode = (customCode || this.generateRoomCode()).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || this.generateRoomCode();
    const hostPeerId = ROOM_PREFIX + this.roomCode;

    this.cb.onStatus?.(`正在建立房間 ${this.roomCode}...`);
    this.peer = new Peer(hostPeerId, {
      debug: 1,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:stun2.l.google.com:19302' }
        ]
      }
    });

    this.peer.on('open', id => {
      this.myPeerId = id;
      this.knownPeers.set(id, { seat: 0, name: this.myName });
      this.cb.onConnected?.({ isHost: true, isSolo: false, roomCode: this.roomCode, seat: 0, peerId: id });
      this.startSpeakingMonitor();
    });

    this.peer.on('connection', conn => {
      this.setupHostDataConnection(conn);
    });

    this.peer.on('call', call => {
      this.handleIncomingCall(call);
    });

    this.peer.on('error', err => {
      console.error('PeerJS Host Error:', err);
      if (err.type === 'unavailable-id') {
        this.cb.onError?.(`房號 ${this.roomCode} 已被使用，請換一個房號或留空自動產生。`);
      } else {
        this.cb.onError?.(`連線錯誤：${err.message || err.type}`);
      }
    });
  }

  /**
   * 房客加入房間
   */
  joinRoom(playerName, roomCode) {
    this.destroy();
    if (typeof Peer === 'undefined') {
      this.cb.onError?.('PeerJS 尚未載入，請確認網路連線。');
      return;
    }

    const cleanCode = (roomCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!cleanCode) {
      this.cb.onError?.('請輸入有效的房號！');
      return;
    }

    this.isHost = false;
    this.isSolo = false;
    this.myName = playerName || '牌友';
    this.roomCode = cleanCode;
    const hostPeerId = ROOM_PREFIX + cleanCode;

    this.cb.onStatus?.(`正在連線至房間 ${cleanCode}...`);
    this.peer = new Peer(undefined, {
      debug: 1,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:stun2.l.google.com:19302' }
        ]
      }
    });

    this.peer.on('open', id => {
      this.myPeerId = id;
      const conn = this.peer.connect(hostPeerId, { reliable: true });
      this.hostConn = conn;

      conn.on('open', () => {
        conn.send({ type: 'join', name: this.myName, peerId: id });
      });

      conn.on('data', data => {
        this.handleGuestData(data);
      });

      conn.on('close', () => {
        this.cb.onError?.('與房主的連線已中斷。');
      });

      conn.on('error', err => {
        this.cb.onError?.(`連線失敗：${err.message || err}`);
      });

      this.startSpeakingMonitor();
    });

    this.peer.on('call', call => {
      this.handleIncomingCall(call);
    });

    this.peer.on('error', err => {
      console.error('PeerJS Guest Error:', err);
      if (err.type === 'peer-unavailable') {
        this.cb.onError?.(`找不到房間 ${cleanCode}，請確認房號是否正確或房主是否已開房。`);
      } else {
        this.cb.onError?.(`連線錯誤：${err.message || err.type}`);
      }
    });
  }

  /**
   * Host 處理新房客的 DataConnection
   */
  setupHostDataConnection(conn) {
    conn.on('data', msg => {
      if (msg.type === 'join') {
        const assignedSeat = this.cb.onGuestJoin?.({ name: msg.name, peerId: msg.peerId, conn });
        if (assignedSeat === -1 || assignedSeat === undefined) {
          conn.send({ type: 'join_rejected', reason: '房間已滿 (已有 4 位真人玩家)' });
          setTimeout(() => conn.close(), 300);
          return;
        }
        this.guestConns.set(assignedSeat, conn);
        this.knownPeers.set(msg.peerId, { seat: assignedSeat, name: msg.name });

        // 通知該房客座位資訊與目前所有真人 Peer 列表 (供 WebRTC 視訊/語音互連)
        conn.send({
          type: 'join_accepted',
          seat: assignedSeat,
          roomCode: this.roomCode,
          peers: this.serializeKnownPeers()
        });

        // 廣播最新 Peer 列表給其他房客
        this.broadcastPeersList();

        // 若房主已開啟麥克風/視訊，主動撥打給新房客
        if (this.localStream) {
          this.callPeer(msg.peerId);
        }
        return;
      }

      // 轉發遊戲操作與聊天給 Host 的處理器
      this.cb.onHostReceiveMessage?.(msg, conn);
    });

    conn.on('close', () => {
      let leftSeat = null;
      for (const [seat, c] of this.guestConns.entries()) {
        if (c === conn) {
          leftSeat = seat;
          break;
        }
      }
      if (leftSeat !== null) {
        this.guestConns.delete(leftSeat);
        // 清理該玩家的媒體連線
        for (const [pid, info] of this.knownPeers.entries()) {
          if (info.seat === leftSeat) {
            this.cleanupRemotePeer(pid);
            this.knownPeers.delete(pid);
            break;
          }
        }
        this.broadcastPeersList();
        this.cb.onGuestLeave?.(leftSeat);
      }
    });
  }

  /**
   * Guest 接收來自 Host 的訊息
   */
  handleGuestData(msg) {
    if (msg.type === 'join_rejected') {
      this.cb.onError?.(msg.reason || '無法加入房間');
      return;
    }

    if (msg.type === 'join_accepted') {
      this.mySeat = msg.seat;
      this.updateKnownPeers(msg.peers);
      this.cb.onConnected?.({ isHost: false, isSolo: false, roomCode: this.roomCode, seat: msg.seat, peerId: this.myPeerId });
      // 若已開啟本地串流，主動呼叫房間內其他玩家
      if (this.localStream) {
        this.callAllKnownPeers();
      }
      return;
    }

    if (msg.type === 'peers_list') {
      this.updateKnownPeers(msg.peers);
      if (this.localStream) {
        this.callAllKnownPeers();
      }
      return;
    }

    if (msg.type === 'state_sync') {
      this.cb.onStateSync?.(msg.state);
      return;
    }

    if (msg.type === 'event') {
      this.cb.onGameEvent?.(msg.event);
      return;
    }

    if (msg.type === 'chat') {
      this.cb.onChatMessage?.(msg);
      return;
    }
  }

  serializeKnownPeers() {
    return Array.from(this.knownPeers.entries()).map(([peerId, info]) => ({
      peerId,
      seat: info.seat,
      name: info.name
    }));
  }

  updateKnownPeers(peersArr = []) {
    const newIds = new Set(peersArr.map(p => p.peerId));
    for (const pid of this.knownPeers.keys()) {
      if (!newIds.has(pid)) this.cleanupRemotePeer(pid);
    }
    this.knownPeers.clear();
    for (const p of peersArr) {
      this.knownPeers.set(p.peerId, { seat: p.seat, name: p.name });
    }
    // 重新通知 UI 綁定已存在的視訊串流到正確座位
    for (const [pid, stream] of this.remoteStreams.entries()) {
      const info = this.knownPeers.get(pid);
      if (info) this.cb.onRemoteStream?.(info.seat, pid, stream);
    }
  }

  broadcastPeersList() {
    const payload = { type: 'peers_list', peers: this.serializeKnownPeers() };
    for (const conn of this.guestConns.values()) {
      if (conn.open) conn.send(payload);
    }
  }

  /**
   * Host 同步各座位專屬狀態給所有房客
   */
  sendStateToGuest(seat, state) {
    const conn = this.guestConns.get(seat);
    if (conn && conn.open) {
      conn.send({ type: 'state_sync', state });
    }
  }

  /**
   * Host 廣播事件 (如音效、吃碰槓胡語音) 給所有房客
   */
  broadcastEvent(event) {
    for (const conn of this.guestConns.values()) {
      if (conn.open) conn.send({ type: 'event', event });
    }
  }

  /**
   * 發送聊天訊息
   */
  sendChat(text) {
    const msg = { type: 'chat', seat: this.mySeat, name: this.myName, text, ts: Date.now() };
    if (this.isHost) {
      this.cb.onChatMessage?.(msg);
      for (const conn of this.guestConns.values()) {
        if (conn.open) conn.send(msg);
      }
    } else if (this.hostConn && this.hostConn.open) {
      this.hostConn.send(msg);
    }
  }

  /**
   * Guest 傳送遊戲動作給 Host
   */
  sendActionToHost(actionPayload) {
    if (!this.isHost && this.hostConn && this.hostConn.open) {
      this.hostConn.send({ type: 'action', seat: this.mySeat, ...actionPayload });
    }
  }

  // =========================================================================
  // WebRTC 視訊與語音通話 (Full-Mesh P2P MediaStream)
  // =========================================================================

  /**
   * 開啟鏡頭與麥克風 (若無鏡頭則自動降級為純語音)
   */
  async enableMedia({ video = true, audio = true } = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.cb.onError?.('此瀏覽器不支援視訊/語音 (請確認使用 HTTPS 或 localhost 開啟)。');
      return false;
    }

    try {
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: video ? { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 20 } } : false,
          audio: audio ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false
        });
      } catch (err) {
        // 若找不到攝影機，自動退回純語音模式
        if (video && audio) {
          stream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: { echoCancellation: true, noiseSuppression: true }
          });
          this.camEnabled = false;
          this.cb.onStatus?.('偵測不到攝影機，已自動切換為純語音通話模式。');
        } else {
          throw err;
        }
      }

      // 停止舊串流
      this.stopLocalMedia(false);
      this.localStream = stream;
      this.micEnabled = stream.getAudioTracks().some(t => t.enabled);
      this.camEnabled = stream.getVideoTracks().some(t => t.enabled);

      this.cb.onLocalStream?.(stream, { micEnabled: this.micEnabled, camEnabled: this.camEnabled });
      this.setupAudioAnalyzer('local', stream);

      // 主動與房間內所有其他玩家建立視訊/語音連線
      if (!this.isSolo && this.peer) {
        this.callAllKnownPeers(true);
      }
      return true;
    } catch (err) {
      console.error('getUserMedia failed:', err);
      this.cb.onError?.('無法取得麥克風或攝影機權限，請在瀏覽器網址列允許權限後重試。');
      return false;
    }
  }

  stopLocalMedia(notify = true) {
    if (this.localStream) {
      this.localStream.getTracks().forEach(t => t.stop());
      this.localStream = null;
    }
    this.audioAnalyzers.delete('local');
    if (notify) {
      this.cb.onLocalStream?.(null, { micEnabled: false, camEnabled: false });
    }
  }

  toggleMic() {
    if (!this.localStream) return false;
    const tracks = this.localStream.getAudioTracks();
    if (tracks.length === 0) return false;
    this.micEnabled = !this.micEnabled;
    tracks.forEach(t => (t.enabled = this.micEnabled));
    this.cb.onMediaToggle?.({ micEnabled: this.micEnabled, camEnabled: this.camEnabled });
    return this.micEnabled;
  }

  toggleCam() {
    if (!this.localStream) return false;
    const tracks = this.localStream.getVideoTracks();
    if (tracks.length === 0) {
      this.cb.onStatus?.('目前為純語音模式，沒有攝影機軌道可切換。');
      return false;
    }
    this.camEnabled = !this.camEnabled;
    tracks.forEach(t => (t.enabled = this.camEnabled));
    this.cb.onMediaToggle?.({ micEnabled: this.micEnabled, camEnabled: this.camEnabled });
    return this.camEnabled;
  }

  callAllKnownPeers(forceReconnect = false) {
    if (!this.peer || !this.localStream) return;
    for (const pid of this.knownPeers.keys()) {
      if (pid === this.myPeerId) continue;
      if (forceReconnect || !this.mediaCalls.has(pid)) {
        this.callPeer(pid);
      }
    }
  }

  callPeer(remotePeerId) {
    if (!this.peer || !this.localStream || remotePeerId === this.myPeerId) return;
    try {
      const existing = this.mediaCalls.get(remotePeerId);
      if (existing) existing.close();

      const call = this.peer.call(remotePeerId, this.localStream);
      if (!call) return;
      this.bindMediaCall(remotePeerId, call);
    } catch (err) {
      console.warn('callPeer failed:', err);
    }
  }

  handleIncomingCall(call) {
    // 即使自己尚未開鏡頭/麥克風，仍可接聽以收看/收聽對方畫面與聲音！
    if (this.localStream) {
      call.answer(this.localStream);
    } else {
      call.answer();
    }
    this.bindMediaCall(call.peer, call);
  }

  bindMediaCall(remotePeerId, call) {
    this.mediaCalls.set(remotePeerId, call);

    call.on('stream', remoteStream => {
      this.remoteStreams.set(remotePeerId, remoteStream);
      this.setupAudioAnalyzer(remotePeerId, remoteStream);
      const info = this.knownPeers.get(remotePeerId);
      if (info) {
        this.cb.onRemoteStream?.(info.seat, remotePeerId, remoteStream);
      }
    });

    call.on('close', () => {
      this.cleanupRemotePeer(remotePeerId);
    });

    call.on('error', err => {
      console.warn('MediaCall error:', err);
    });
  }

  cleanupRemotePeer(remotePeerId) {
    const call = this.mediaCalls.get(remotePeerId);
    if (call) {
      try { call.close(); } catch (_) {}
      this.mediaCalls.delete(remotePeerId);
    }
    const info = this.knownPeers.get(remotePeerId);
    this.remoteStreams.delete(remotePeerId);
    this.audioAnalyzers.delete(remotePeerId);
    if (info) {
      this.cb.onRemoteStreamRemoved?.(info.seat, remotePeerId);
    }
  }

  /**
   * 語音發聲偵測 (講話時頭像/視訊框會亮綠光)
   */
  setupAudioAnalyzer(key, stream) {
    try {
      if (!stream.getAudioTracks().length) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.audioCtx) this.audioCtx = new AudioCtx();
      const source = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.audioAnalyzers.set(key, { analyser, data: new Uint8Array(analyser.frequencyBinCount) });
    } catch (_) {}
  }

  startSpeakingMonitor() {
    if (this.speakingTimer) clearInterval(this.speakingTimer);
    this.speakingTimer = setInterval(() => {
      const speakingSeats = new Set();
      for (const [key, item] of this.audioAnalyzers.entries()) {
        item.analyser.getByteFrequencyData(item.data);
        let sum = 0;
        for (let i = 0; i < item.data.length; i++) sum += item.data[i];
        const avg = sum / item.data.length;
        if (avg > 18) {
          if (key === 'local') {
            if (this.micEnabled) speakingSeats.add(this.mySeat);
          } else {
            const info = this.knownPeers.get(key);
            if (info) speakingSeats.add(info.seat);
          }
        }
      }
      this.cb.onSpeakingUpdate?.(speakingSeats);
    }, 180);
  }

  destroy() {
    if (this.speakingTimer) { clearInterval(this.speakingTimer); this.speakingTimer = null; }
    this.stopLocalMedia(false);
    for (const call of this.mediaCalls.values()) {
      try { call.close(); } catch (_) {}
    }
    this.mediaCalls.clear();
    this.remoteStreams.clear();
    this.audioAnalyzers.clear();
    this.knownPeers.clear();
    for (const conn of this.guestConns.values()) {
      try { conn.close(); } catch (_) {}
    }
    this.guestConns.clear();
    if (this.hostConn) { try { this.hostConn.close(); } catch (_) {} this.hostConn = null; }
    if (this.peer) { try { this.peer.destroy(); } catch (_) {} this.peer = null; }
  }
}

window.MahjongNetwork = MahjongNetwork;
