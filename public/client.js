// 惊魂七 - Deno 客户端（原生 WebSocket）
(function () {
  // ===== 原生 WebSocket 封装 =====
  let ws = null;

  function connectWebSocket() {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${location.host}`;
    ws = new WebSocket(url);

    ws.onopen = () => console.log("WebSocket 已连接");
    ws.onclose = () => { console.log("WebSocket 断开，3秒后重连..."); setTimeout(connectWebSocket, 3000); };
    ws.onerror = () => { /* 静默处理 */ };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        const handler = handlers[msg.type];
        if (handler) handler(msg);
      } catch (e) { console.error("消息解析错误:", e); }
    };
  }

  function emit(type, data = {}) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, ...data }));
    }
  }

  // ===== 游戏状态 =====
  const gameState = {
    playerId: null,
    playerName: null,
    roomCode: null,
    players: [],
    playerOrder: [],
    currentPlayerId: null,
    currentRound: 0,
    currentSubRound: 1,
    deckCount: 0,
    pendingCard: null,
  };

  // ===== DOM 元素 =====
  const screens = {
    login: document.getElementById("login-screen"),
    rules: document.getElementById("rules-screen"),
    lobby: document.getElementById("lobby-screen"),
    game: document.getElementById("game-screen"),
    end: document.getElementById("end-screen"),
  };

  function showScreen(name) {
    if (name !== "rules") screens[name]._prevScreen = name;
    Object.values(screens).forEach((s) => s.classList.add("hidden"));
    screens[name]?.classList.remove("hidden");
  }

  // ===== 事件绑定 =====
  document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("join-btn").addEventListener("click", joinRoom);
    document.getElementById("player-name").addEventListener("keypress", (e) => { if (e.key === "Enter") joinRoom(); });
    document.getElementById("room-code").addEventListener("keypress", (e) => { if (e.key === "Enter") joinRoom(); });
    document.getElementById("show-rules").addEventListener("click", () => { screens.rules._prevScreen = "login"; showScreen("rules"); });
    document.getElementById("rules-btn-lobby").addEventListener("click", () => { screens.rules._prevScreen = "lobby"; showScreen("rules"); });
    document.getElementById("rules-btn-game").addEventListener("click", () => { screens.rules._prevScreen = "game"; showScreen("rules"); });
    document.getElementById("close-rules").addEventListener("click", () => showScreen(screens.rules._prevScreen || "login"));
    document.getElementById("ready-btn").addEventListener("click", () => emit("toggle-ready"));
    document.getElementById("leave-room").addEventListener("click", leaveRoom);
    document.getElementById("copy-room").addEventListener("click", copyRoomCode);
    document.getElementById("draw-btn").addEventListener("click", drawCard);
    document.getElementById("stand-btn").addEventListener("click", stand);
    document.getElementById("modal-cancel").addEventListener("click", closeModal);
    document.getElementById("play-again").addEventListener("click", () => emit("restart-game"));
    document.getElementById("back-to-lobby").addEventListener("click", backToLobby);
  });

  // ===== 消息处理器 =====
  const handlers = {
    "error": (data) => showError(data.message),

    "join-success": (data) => {
      gameState.playerId = data.player.id;
      gameState.playerName = data.player.name;
      gameState.roomCode = data.roomCode;
      gameState.players = data.players;
      gameState.playerOrder = data.playerOrder;
      updateLobbyPlayers();
      document.getElementById("room-code-display").textContent = data.roomCode;
      showScreen("lobby");
      clearError();
    },

    "player-joined": (data) => {
      gameState.players = data.players;
      gameState.playerOrder = data.playerOrder;
      if (!screens.lobby.classList.contains("hidden")) updateLobbyPlayers();
      addLog(`${data.player.name} 加入了房间`);
    },

    "player-left": (data) => {
      gameState.players = data.players;
      gameState.playerOrder = data.playerOrder;
      if (!screens.lobby.classList.contains("hidden")) updateLobbyPlayers();
      addLog("玩家离开了房间");
    },

    "player-ready": (data) => {
      gameState.players = data.players;
      updateLobbyPlayers();
      if (data.players.every((p) => p.ready)) setStatus("所有玩家已准备，游戏即将开始...");
    },

    "game-start": (data) => {
      gameState.currentRound = data.round;
      gameState.currentSubRound = data.subRound || 1;
      gameState.deckCount = data.deckCount;
      gameState.players = data.players;
      gameState.playerOrder = data.playerOrder;
      gameState.currentPlayerId = data.currentPlayerId;
      showScreen("game");
      initGameUI();
      showNotification(`第 ${data.round} 回合开始！`);
    },

    "turn-update": (data) => {
      gameState.currentPlayerId = data.currentPlayerId;
      gameState.players = data.players;
      updateAllPlayersDisplay();
      updateTurnIndicator();
      updateMyStatus();
    },

    "deck-reshuffled": (data) => {
      gameState.deckCount = data.deckCount;
      updateDeckCount();
      showNotification(`🔄 牌堆已空，回收卡牌重新洗牌！剩余 ${data.deckCount} 张`);
    },

    "card-drawn": (data) => {
      gameState.deckCount = data.deckCount;
      gameState.currentPlayerId = data.nextPlayerId;
      gameState.currentSubRound = data.subRound;
      updateDeckCount();
      animateCard(data);
      if (data.sevenStreak) showNotification(`🎉 ${data.playerName} 7连翻！额外+15分！强制停牌！`);
      if (data.eliminated) showNotification(`💀 ${data.playerName} 抽到重复数字！被淘汰！`);
      if (data.shielded) showNotification(`🛡️ ${data.playerName} 使用护盾抵消了淘汰！`);
      if (data.subRoundEnd) showNotification(`📍 进入第 ${data.subRound} 轮`);
      updateAllPlayersDisplay();
      updateTurnIndicator();
      updateMyStatus();
      if (data.roundEnd) showNotification("所有玩家已淘汰，本回合结束！");
    },

    "player-stood": (data) => {
      addLog(`${data.playerName} 停牌，本轮得分: ${data.roundScore}`);
      gameState.currentPlayerId = data.nextPlayerId;
      gameState.currentSubRound = data.subRound;
      if (data.subRoundEnd) showNotification(`📍 进入第 ${data.subRound} 轮`);
      updateAllPlayersDisplay();
      updateTurnIndicator();
      updateMyStatus();
    },

    "function-card-used": (data) => {
      if (data.type2 === "freeze") {
        addLog(`${data.playerName} 冻住了 ${data.targetName}！`);
        showNotification(data.selfEliminated ? `💀 ${data.playerName} 冻住自己被淘汰！` : `❄️ ${data.targetName} 被冻住了！`);
      } else if (data.type2 === "draw3") {
        addLog(`${data.playerName} 让 ${data.targetName} 连翻3张！`);
        showNotification(`🎴 ${data.targetName} 被迫连翻3张！`);
        if (data.targetSevStreak) showNotification(`🎉 ${data.targetName} 连翻中完成7连翻！额外+15分！强制停牌！`);
        if (data.targetEliminated) showNotification(`💀 ${data.targetName} 连翻中抽到重复数字被淘汰！`);
      }
      updateAllPlayersDisplay();
    },

    "shield-transferred": (data) => {
      addLog(`${data.playerName || ""} 将护盾转交给了 ${data.targetName}！`);
      showNotification(`🛡️ ${data.targetName} 获得了护盾！`);
    },

    "choose-target": (data) => {
      gameState.pendingCard = { type: data.type2, card: data.card };
      showTargetModal(gameState.pendingCard);
    },

    "round-end": (data) => {
      showNotification(`第 ${data.round} 回合结束！`);
      showRoundSummary(data.results);
      data.results.forEach((r) => {
        const player = gameState.players.find((p) => p.id === r.id);
        if (player) player.score = r.score;
      });
      updateAllPlayersDisplay();
    },

    "new-round": (data) => {
      gameState.currentRound = data.round;
      gameState.currentSubRound = data.subRound || 1;
      gameState.deckCount = data.deckCount;
      gameState.players = data.players;
      gameState.playerOrder = data.playerOrder;
      gameState.currentPlayerId = data.currentPlayerId;
      initGameUI();
      showNotification(`第 ${data.round} 回合开始！`);
    },

    "game-end": (data) => {
      showScreen("end");
      document.getElementById("end-title").textContent = "🏆 游戏结束！";
      const winnerDisplay = document.getElementById("winner-display");
      if (data.winner) {
        winnerDisplay.innerHTML = `<div class="crown">👑</div><p>获胜者：<strong>${data.winner.name}</strong></p><p>得分：<strong>${data.winner.score}</strong></p>`;
        winnerDisplay.style.color = data.winner.id === gameState.playerId ? "#fbbf24" : "#f8fafc";
      }
      document.getElementById("final-scores").innerHTML = data.players.map((p) =>
        `<div class="score-row ${p.rank === 1 ? "winner" : ""}"><span>#${p.rank} ${p.name}</span><span>${p.score} 分</span></div>`
      ).join("");
    },

    "game-restart": (data) => {
      gameState.players = data.players;
      gameState.playerOrder = data.playerOrder;
      gameState.currentRound = 0;
      updateLobbyPlayers();
      showScreen("lobby");
      setStatus("游戏重新开始，等待玩家准备...");
    },

    "notification": (data) => showNotification(data.message),
  };

  // ===== 辅助函数 =====
  function joinRoom() {
    const playerName = document.getElementById("player-name").value.trim();
    const roomCode = document.getElementById("room-code").value.trim().toUpperCase();
    if (!playerName) { showError("请输入昵称"); return; }
    emit("join-room", { playerName, roomCode });
  }

  function showError(msg) { document.getElementById("error-msg").textContent = msg; }
  function clearError() { document.getElementById("error-msg").textContent = ""; }
  function setStatus(msg) { document.getElementById("lobby-status").textContent = msg; }

  function showNotification(msg) {
    const n = document.getElementById("notification");
    document.getElementById("notification-text").textContent = msg;
    n.classList.remove("hidden");
    setTimeout(() => n.classList.add("hidden"), 3000);
  }

  function addLog(msg, type = "normal") {
    const logEntries = document.getElementById("log-entries");
    const entry = document.createElement("div");
    entry.className = `log-entry ${type}`;
    entry.textContent = msg;
    logEntries.insertBefore(entry, logEntries.firstChild);
    while (logEntries.children.length > 20) logEntries.removeChild(logEntries.lastChild);
  }

  function updateLobbyPlayers() {
    const list = document.getElementById("players-in-room");
    list.innerHTML = gameState.players.map((p, idx) =>
      `<li><span>${p.name} ${p.id === gameState.playerId ? "(你)" : ""} ${getTurnOrder(idx)}</span><span class="${p.ready ? "ready-status" : "not-ready"}">${p.ready ? "\u2713 已准备" : "等待中..."}</span></li>`
    ).join("");
    updateReadyButton();
  }

  function getTurnOrder(idx) { return ["\u2460", "\u2461", "\u2462", "\u2463", "\u2464", "\u2465", "\u2466", "\u2467"][idx] || ""; }
  function updateReadyButton() {
    const btn = document.getElementById("ready-btn");
    const p = gameState.players.find((p) => p.id === gameState.playerId);
    if (p?.ready) { btn.textContent = "取消准备"; btn.classList.remove("primary"); btn.classList.add("secondary"); }
    else { btn.textContent = "准备"; btn.classList.remove("secondary"); btn.classList.add("primary"); }
  }

  function leaveRoom() { emit("leave-room"); showScreen("login"); }
  function copyRoomCode() { navigator.clipboard.writeText(gameState.roomCode); showNotification("房间号已复制！"); }
  function backToLobby() { emit("leave-room"); showScreen("login"); }

  function initGameUI() {
    document.getElementById("round-number").textContent = gameState.currentRound;
    document.getElementById("sub-round-number").textContent = gameState.currentSubRound;
    document.getElementById("deck-count").textContent = gameState.deckCount;
    document.getElementById("log-entries").innerHTML = "";
    updateAllPlayersDisplay();
    updateTurnIndicator();
    updateMyStatus();
    clearMyDrawnCards();
  }

  function updateDeckCount() { document.getElementById("deck-count").textContent = gameState.deckCount; }

  function updateTurnIndicator() {
    const currentPlayer = gameState.players.find((p) => p.id === gameState.currentPlayerId);
    const isMyTurn = gameState.currentPlayerId === gameState.playerId;
    const myPlayer = gameState.players.find((p) => p.id === gameState.playerId);
    const indicator = document.getElementById("turn-indicator");
    if (indicator) {
      indicator.innerHTML = `<div class="current-turn ${isMyTurn ? "my-turn" : ""}"><span class="turn-player">轮到: ${currentPlayer?.name || "-"}</span>${isMyTurn ? '<span class="turn-badge">你的回合！</span>' : ""}</div>`;
    }
    if (isMyTurn && myPlayer && !myPlayer.isStand && !myPlayer.isEliminated) {
      enableActions();
    } else {
      disableActions();
    }
  }

  function updateAllPlayersDisplay() {
    const container = document.getElementById("players-grid");
    if (!container) return;
    container.innerHTML = gameState.players.map((p, idx) => {
      const isCurrent = p.id === gameState.currentPlayerId;
      let statusIcon = "", statusText = "";
      if (p.isEliminated) { statusIcon = "\ud83d\udc80"; statusText = "淘汰"; }
      else if (p.isStand) { statusIcon = "\u2713"; statusText = "已停牌"; }
      else if (p.isFreezed) { statusIcon = "\u2744\ufe0f"; statusText = "被冻住"; }
      else if (isCurrent) { statusIcon = "\ud83c\udfb4"; statusText = "回合中"; }
      else { statusIcon = "\u23f3"; statusText = "等待中"; }
      return `
        <div class="player-card ${isCurrent ? "current" : ""} ${p.id === gameState.playerId ? "self" : ""}">
          <div class="player-header">
            <span class="player-name">${statusIcon} ${p.name} ${getTurnOrder(idx)}</span>
            ${p.hasShield ? '<span class="shield-badge" title="有护盾">\ud83d\udee1\ufe0f</span>' : ""}
          </div>
          <div class="player-scores">
            <span>总分: <strong>${p.score}</strong></span>
            <span>本轮: <strong>${p.roundScore}</strong></span>
          </div>
          <div class="player-status-text">${statusText}</div>
          <div class="player-cards">${p.drawnCards?.map((c) => `<span class="mini-card ${c.type}" title="${c.display}">${c.display}</span>`).join("") || ""}</div>
        </div>
      `;
    }).join("");
  }

  function updateMyStatus() {
    const myPlayer = gameState.players.find((p) => p.id === gameState.playerId);
    if (!myPlayer) return;
    document.getElementById("my-total-score").textContent = myPlayer.score;
    document.getElementById("my-round-score").textContent = myPlayer.roundScore;
    document.getElementById("bonus-cards").innerHTML = myPlayer.bonusCards?.map((b) =>
      `<span class="mini-card bonus">${formatBonus(b)}</span>`
    ).join("") || "";
    const shieldEl = document.getElementById("has-shield");
    if (myPlayer.hasShield) { shieldEl.textContent = "\ud83d\udee1\ufe0f 有护盾"; shieldEl.className = "shield-indicator active"; }
    else { shieldEl.textContent = "无护盾"; shieldEl.className = "shield-indicator inactive"; }
    updateMyDrawnCards(myPlayer.drawnCards || []);
    const statusText = document.getElementById("player-status-text");
    const isMyTurn = gameState.currentPlayerId === gameState.playerId;
    if (myPlayer.isEliminated) { statusText.textContent = "\ud83d\udc80 你已被淘汰"; statusText.className = "status-text status-eliminated"; }
    else if (myPlayer.isStand) { statusText.textContent = "\u2713 你已停牌"; statusText.className = "status-text status-stand"; }
    else if (myPlayer.isFreezed) { statusText.textContent = "\u2744\ufe0f 你被冻住了"; statusText.className = "status-text status-freezed"; }
    else if (isMyTurn) { statusText.textContent = "\ud83c\udfb4 你的回合！选择抽牌或停牌"; statusText.className = "status-text status-myturn"; }
    else { statusText.textContent = "\u23f3 等待其他玩家..."; statusText.className = "status-text status-waiting"; }
    const canAct = isMyTurn && !myPlayer.isStand && !myPlayer.isEliminated;
    document.getElementById("draw-btn").disabled = !canAct;
    document.getElementById("stand-btn").disabled = !canAct;
  }

  function updateMyDrawnCards(cards) {
    document.getElementById("my-drawn-cards").innerHTML = cards.map((c) =>
      `<div class="card ${c.type}">${c.display}</div>`
    ).join("");
  }

  function clearMyDrawnCards() { document.getElementById("my-drawn-cards").innerHTML = ""; }

  function animateCard(data) {
    if (data.playerId === gameState.playerId) {
      const container = document.getElementById("my-drawn-cards");
      const cardEl = document.createElement("div");
      cardEl.className = `card ${data.card.type}`;
      cardEl.textContent = data.card.display;
      container.appendChild(cardEl);
    }
  }

  function drawCard() {
    if (gameState.currentPlayerId !== gameState.playerId) { showNotification("还没轮到你！"); return; }
    emit("draw-card");
  }

  function stand() {
    if (gameState.currentPlayerId !== gameState.playerId) { showNotification("还没轮到你！"); return; }
    emit("stand");
  }

  function enableActions() { document.getElementById("draw-btn").disabled = false; document.getElementById("stand-btn").disabled = false; }
  function disableActions() { document.getElementById("draw-btn").disabled = true; document.getElementById("stand-btn").disabled = true; }

  function showTargetModal(data) {
    const modal = document.getElementById("target-modal");
    const options = document.getElementById("modal-options");
    const title = document.getElementById("modal-title");
    const cardNames = {
      "freeze": "\u2744\ufe0f 冻住你了 - 选择要冻住的玩家",
      "draw3": "\ud83c\udfb4 连翻三张 - 选择连翻目标",
      "shield": "\ud83d\udee1\ufe0f 护盾转移 - 选择转交对象",
    };
    title.textContent = cardNames[data.type] || "选择目标";

    const availablePlayers = gameState.players.filter((p) => {
      if (data.type === "freeze") {
        const otherActive = gameState.players.filter((op) => op.id !== gameState.playerId && !op.isStand && !op.isEliminated);
        if (p.id === gameState.playerId && otherActive.length > 0) return false;
        return !p.isStand && !p.isEliminated;
      }
      if (data.type === "draw3") return !p.isStand && !p.isEliminated;
      return p.id !== gameState.playerId;
    });

    options.innerHTML = availablePlayers.map((p) => {
      let extra = "";
      if (p.hasShield) extra = "\ud83d\udee1\ufe0f";
      if (p.isStand) extra = "\u2713";
      if (p.isEliminated) extra = "\ud83d\udc80";
      return `<button class="option-btn" data-id="${p.id}">${p.name} ${p.id === gameState.playerId ? "(自己)" : ""} ${extra}</button>`;
    }).join("");

    options.querySelectorAll(".option-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        emit("use-function-card", { targetId: btn.dataset.id, card: data.card });
        closeModal();
      });
    });

    modal.classList.remove("hidden");
  }

  function closeModal() { document.getElementById("target-modal").classList.add("hidden"); gameState.pendingCard = null; }

  function showRoundSummary(results) {
    showNotification(`结算: ${results.map((r) => r.eliminated ? `${r.name}: 淘汰` : `${r.name}: +${r.finalRoundScore || r.roundScore}`).join(" | ")}`);
  }

  function formatBonus(bonus) { return bonus === "x2" ? "\u00d72" : `+${bonus}`; }

  // ===== 启动 =====
  connectWebSocket();
})();
