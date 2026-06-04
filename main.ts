// 惊魂七 - Deno Deploy 服务器（KV 共享状态版）
// 解决 Deno Deploy 多 isolate 无法共享内存的问题
// 架构：房间注册在 KV → 房主 isolate 处理逻辑 → 其他 isolate 通过 KV relay 通信

// ============ 常量 ============
const CARD_TYPES = {
  NUMBER: "number",
  BONUS: "bonus",
  FREEZE: "freeze",
  DRAW3: "draw3",
  SHIELD: "shield",
} as const;

const WINNING_SCORE = 200;
const SEVEN_STREAK_BONUS = 15;
const SEVEN_STREAK_COUNT = 7;
const HEARTBEAT_TIMEOUT = 120_000; // 2分钟无心跳清理房间

// ============ 类型定义 ============
interface Card {
  type: string; value: number | string; display: string;
}
interface Player {
  id: string; name: string; score: number; ready: boolean;
  roundScore: number; drawnCards: Card[]; drawnNumbers: number[];
  consecutiveNumbers: number; bonusCards: (number | string)[];
  hasShield: boolean; isStand: boolean; isEliminated: boolean; isFreezed: boolean;
}
interface KvRoomEntry {
  playerIds: string[]; playerNames: string[]; state: string; created: number;
}
interface RelayMsg {
  type: string; data?: unknown; targetPlayer?: string; action?: string;
  playerId?: string; playerName?: string; playerIds?: string[]; playerNames?: string[];
  card?: unknown; _ts?: number;
}

// ============ 卡牌工具 ============
function createDeck(): Card[] {
  const deck: Card[] = [{ type: CARD_TYPES.NUMBER, value: 0, display: "0" }];
  for (let i = 1; i <= 12; i++) {
    for (let j = 0; j < i; j++) {
      deck.push({ type: CARD_TYPES.NUMBER, value: i, display: String(i) });
    }
  }
  const bonuses: Array<{ value: number | string; display: string }> = [
    { value: 2, display: "+2" }, { value: 4, display: "+4" }, { value: 6, display: "+6" },
    { value: 8, display: "+8" }, { value: 10, display: "+10" }, { value: "x2", display: "\u00d72" },
  ];
  bonuses.forEach((c) => deck.push({ type: CARD_TYPES.BONUS, value: c.value, display: c.display }));
  const funcs = [
    { type: CARD_TYPES.FREEZE, value: "freeze", display: "\u2744\ufe0f" },
    { type: CARD_TYPES.DRAW3, value: "draw3", display: "\ud83c\udfb4" },
    { type: CARD_TYPES.SHIELD, value: "shield", display: "\ud83d\udee1\ufe0f" },
  ];
  funcs.forEach((f) => { for (let i = 0; i < 3; i++) deck.push({ type: f.type, value: f.value, display: f.display }); });
  return deck;
}
function shuffleDeck<T>(deck: T[]): T[] {
  const arr = [...deck];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function generateRoomCode(): string {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

// ============ 游戏房间 ============
class GameRoom {
  code: string;
  players = new Map<string, Player>();
  playerOrder: string[] = [];
  deck: Card[] = [];
  discardPile: Card[] = [];
  round = 0; subRound = 0; state = "waiting";
  currentTurnIndex = 0; currentSubTurnIndex = 0;
  gameLog: { message: string; type: string; timestamp: number }[] = [];
  winner: Player | null = null;

  constructor(code: string) { this.code = code; }

  addPlayer(pid: string, name: string): Player {
    const p: Player = { id: pid, name, score: 0, ready: false, roundScore: 0,
      drawnCards: [], drawnNumbers: [], consecutiveNumbers: 0, bonusCards: [],
      hasShield: false, isStand: false, isEliminated: false, isFreezed: false };
    this.players.set(pid, p); this.playerOrder.push(pid); return p;
  }
  removePlayer(pid: string) {
    const i = this.playerOrder.indexOf(pid); if (i !== -1) this.playerOrder.splice(i, 1);
    this.players.delete(pid);
  }
  getPlayersArray(): Player[] { return [...this.players.values()]; }
  getActivePlayers(): Player[] { return this.playerOrder.map((id) => this.players.get(id)!).filter(Boolean); }
  allPlayersReady(): boolean {
    const a = this.getPlayersArray(); return a.length >= 3 && a.every((p) => p.ready);
  }
  isRoundEnd(): boolean { return this.getActivePlayers().every((p) => p.isStand || p.isEliminated); }
  getCurrentSubTurnPlayer(): { player: Player; index: number } | null {
    const active = this.getActivePlayers().filter((p) => !p.isStand && !p.isEliminated && !p.isFreezed);
    if (active.length === 0) return null;
    for (let i = 0; i < this.playerOrder.length; i++) {
      const idx = (this.currentSubTurnIndex + i) % this.playerOrder.length;
      const pp = this.players.get(this.playerOrder[idx]);
      if (pp && !pp.isStand && !pp.isEliminated && !pp.isFreezed) return { player: pp, index: idx };
    }
    return null;
  }
  addLog(m: string, t = "normal") {
    this.gameLog.push({ message: m, type: t, timestamp: Date.now() });
    if (this.gameLog.length > 100) this.gameLog.shift();
  }
  drawOneCard(): Card | null {
    let card = this.deck.pop() ?? null;
    if (!card && this.discardPile.length > 0) {
      this.deck = shuffleDeck(this.discardPile); this.discardPile = [];
      this.addLog(`牌堆已空，回收弃牌堆 ${this.deck.length} 张重新洗牌！`);
      card = this.deck.pop() ?? null;
    }
    return card;
  }
  startNewRound() {
    this.round++; this.subRound = 1; this.currentTurnIndex = 0; this.currentSubTurnIndex = 0;
    this.getPlayersArray().forEach((p) => { if (p.drawnCards.length > 0) this.discardPile.push(...p.drawnCards); });
    if (this.discardPile.length > 0) { this.deck = shuffleDeck([...this.deck, ...this.discardPile]); this.discardPile = []; }
    if (this.deck.length === 0) this.deck = shuffleDeck(createDeck());
    this.getPlayersArray().forEach((p) => {
      p.roundScore = 0; p.drawnCards = []; p.drawnNumbers = [];
      p.bonusCards = []; p.consecutiveNumbers = 0;
      p.isStand = false; p.isEliminated = false; p.isFreezed = false;
    });
    this.state = "playing"; this.addLog(`第 ${this.round} 回合开始！`);
    const cp = this.getCurrentSubTurnPlayer();
    return { deckCount: this.deck.length, currentPlayerId: cp?.player.id || null, subRound: this.subRound };
  }
  drawCard(playerId: string): Record<string, unknown> {
    const cur = this.getCurrentSubTurnPlayer();
    if (!cur || cur.player.id !== playerId) return { error: "不是你的回合" };
    const player = cur.player;
    const card = this.drawOneCard();
    if (!card) return { error: "牌堆已空" };
    player.drawnCards.push(card);
    const r: Record<string, unknown> = {
      card, playerId, playerName: player.name, deckCount: this.deck.length,
      roundScore: player.roundScore, sevenStreak: false, eliminated: false,
      shielded: false, subRoundEnd: false, roundEnd: false, nextPlayerId: null,
      subRound: this.subRound,
    };
    if (card.type === CARD_TYPES.NUMBER) {
      if (player.drawnNumbers.includes(card.value as number)) {
        if (player.hasShield) {
          player.hasShield = false; r.shielded = true;
          const idx = player.drawnCards.findIndex((c) => c.type === CARD_TYPES.NUMBER && c.value === card.value);
          if (idx !== -1) player.drawnCards.splice(idx, 1);
          this.addLog(`${player.name} 使用护盾抵消重复数字 ${card.value}！`);
        } else {
          player.isEliminated = true; player.roundScore = 0; r.eliminated = true;
          this.addLog(`${player.name} 抽到重复数字 ${card.value}，淘汰！`, "important");
        }
      } else {
        player.drawnNumbers.push(card.value as number);
        player.roundScore += card.value as number; r.roundScore = player.roundScore;
        player.consecutiveNumbers++;
        if (player.consecutiveNumbers >= SEVEN_STREAK_COUNT) {
          player.roundScore += SEVEN_STREAK_BONUS; r.roundScore = player.roundScore;
          r.sevenStreak = true; player.isStand = true;
          this.addLog(`${player.name} 完成7连翻，+${SEVEN_STREAK_BONUS}分，强制停牌！`);
        }
      }
    } else if (card.type === CARD_TYPES.BONUS) {
      player.bonusCards.push(card.value); player.consecutiveNumbers = 0;
      if (card.value === "x2") { player.roundScore *= 2; } else { player.roundScore += card.value as number; }
      r.roundScore = player.roundScore;
    } else if (card.type === CARD_TYPES.FREEZE) { r.freezeCard = true; player.consecutiveNumbers = 0; }
    else if (card.type === CARD_TYPES.DRAW3) { r.draw3Card = true; player.consecutiveNumbers = 0; }
    else if (card.type === CARD_TYPES.SHIELD) {
      player.consecutiveNumbers = 0;
      if (player.hasShield) { r.shieldTransfer = true; } else { player.hasShield = true; }
    }
    const needAction = r.freezeCard || r.draw3Card || r.shieldTransfer;
    let foundNext = false;
    if (!needAction) {
      for (let i = 0; i < this.playerOrder.length; i++) {
        const idx = (this.currentSubTurnIndex + 1 + i) % this.playerOrder.length;
        const p = this.players.get(this.playerOrder[idx]);
        if (p && !p.isStand && !p.isEliminated && !p.isFreezed) {
          r.nextPlayerId = p.id; this.currentSubTurnIndex = idx; foundNext = true; break;
        }
      }
    } else { foundNext = true; r.nextPlayerId = playerId; }
    if (!foundNext || this.isRoundEnd()) {
      r.subRoundEnd = true; this.subRound++; this.currentSubTurnIndex = 0;
      const active = this.getActivePlayers().filter((p) => !p.isStand && !p.isEliminated && !p.isFreezed);
      if (active.length > 0) { r.nextPlayerId = active[0].id; this.currentSubTurnIndex = this.playerOrder.indexOf(active[0].id); }
      if (this.isRoundEnd()) r.roundEnd = true;
      r.subRound = this.subRound;
    }
    return r;
  }
  stand(playerId: string): Record<string, unknown> {
    const cur = this.getCurrentSubTurnPlayer();
    if (!cur || cur.player.id !== playerId) return { error: "不是你的回合" };
    const player = cur.player;
    player.isStand = true;
    this.addLog(`${player.name} 停牌，本轮得分: ${player.roundScore}`);
    const r: Record<string, unknown> = { playerId, playerName: player.name, roundScore: player.roundScore, nextPlayerId: null, subRoundEnd: false, roundEnd: false, subRound: this.subRound };
    let foundNext = false;
    for (let i = 0; i < this.playerOrder.length; i++) {
      const idx = (this.currentSubTurnIndex + 1 + i) % this.playerOrder.length;
      const p = this.players.get(this.playerOrder[idx]);
      if (p && !p.isStand && !p.isEliminated && !p.isFreezed) {
        r.nextPlayerId = p.id; this.currentSubTurnIndex = idx; foundNext = true; break;
      }
    }
    if (!foundNext) {
      r.subRoundEnd = true; this.subRound++;
      const active = this.getActivePlayers().filter((p) => !p.isStand && !p.isEliminated && !p.isFreezed);
      if (active.length > 0) { r.nextPlayerId = active[0].id; this.currentSubTurnIndex = this.playerOrder.indexOf(active[0].id); }
      if (this.isRoundEnd()) r.roundEnd = true;
      r.subRound = this.subRound;
    }
    return r;
  }
  advanceSubTurn() {
    for (let i = 0; i < this.playerOrder.length; i++) {
      const idx = (this.currentSubTurnIndex + 1 + i) % this.playerOrder.length;
      const p = this.players.get(this.playerOrder[idx]);
      if (p && !p.isStand && !p.isEliminated && !p.isFreezed) { this.currentSubTurnIndex = idx; return; }
    }
    this.subRound++; this.currentSubTurnIndex = 0;
    const a = this.getActivePlayers().filter((p) => !p.isStand && !p.isEliminated && !p.isFreezed);
    if (a.length > 0) this.currentSubTurnIndex = this.playerOrder.indexOf(a[0].id);
  }
  useFreeze(playerId: string, targetId: string): Record<string, unknown> {
    const player = this.players.get(playerId)!;
    const target = this.players.get(targetId);
    if (!target) return { error: "目标不存在" };
    const activePlayers = this.getActivePlayers().filter((p) => !p.isStand && !p.isEliminated && p.id !== playerId);
    if (activePlayers.length === 0) {
      player.isEliminated = true; this.addLog(`${player.name} 冻住自己，淘汰！`);
      return { selfEliminated: true, playerId, nextPlayerId: null, roundEnd: true };
    }
    target.isFreezed = true; target.isStand = true;
    this.addLog(`${player.name} 冻住了 ${target.name}！`);
    return { playerId, playerName: player.name, targetId, targetName: target.name, nextPlayerId: null, roundEnd: this.isRoundEnd() };
  }
  useDraw3(playerId: string, targetId: string): Record<string, unknown> {
    const player = this.players.get(playerId)!;
    const target = this.players.get(targetId);
    if (!target) return { error: "目标不存在" };
    this.addLog(`${player.name} 让 ${target.name} 连翻3张！`);
    const draws: Card[] = [];
    for (let i = 0; i < 3; i++) {
      const card = this.drawOneCard(); if (!card) break;
      target.drawnCards.push(card); draws.push(card);
      if (card.type === CARD_TYPES.NUMBER) {
        if (target.drawnNumbers.includes(card.value as number)) {
          if (target.hasShield) {
            target.hasShield = false;
            const idx = target.drawnCards.findIndex((c) => c.type === CARD_TYPES.NUMBER && c.value === card.value);
            if (idx !== -1) target.drawnCards.splice(idx, 1);
          } else { target.isEliminated = true; target.roundScore = 0; }
          break;
        } else { target.drawnNumbers.push(card.value as number); target.roundScore += card.value as number; target.consecutiveNumbers++; }
      } else if (card.type === CARD_TYPES.BONUS) {
        target.consecutiveNumbers = 0; target.bonusCards.push(card.value);
        if (card.value === "x2") target.roundScore *= 2; else target.roundScore += card.value as number;
      } else if (card.type === CARD_TYPES.SHIELD) {
        target.consecutiveNumbers = 0; if (!target.hasShield) target.hasShield = true;
      } else { target.consecutiveNumbers = 0; }
    }
    if (!target.isEliminated && target.consecutiveNumbers >= SEVEN_STREAK_COUNT) {
      target.roundScore += SEVEN_STREAK_BONUS; target.isStand = true;
    }
    return { playerId, playerName: player.name, targetId, targetName: target.name,
      draws, targetRoundScore: target.roundScore, targetEliminated: target.isEliminated,
      targetSevStreak: !target.isEliminated && target.consecutiveNumbers >= SEVEN_STREAK_COUNT };
  }
  transferShield(playerId: string, targetId: string): Record<string, unknown> {
    const player = this.players.get(playerId)!;
    const target = this.players.get(targetId);
    if (!target) return { error: "目标不存在" };
    target.hasShield = true;
    this.addLog(`${player.name} 将护盾转交给了 ${target.name}！`);
    return { playerId, targetId, targetName: target.name };
  }
  settleRound() {
    this.state = "roundEnd";
    const results: Record<string, unknown>[] = [];
    this.getActivePlayers().forEach((p) => {
      if (p.isEliminated) {
        results.push({ id: p.id, name: p.name, score: p.score, roundScore: 0, finalRoundScore: 0, eliminated: true });
      } else {
        p.score += p.roundScore;
        results.push({ id: p.id, name: p.name, score: p.score, roundScore: p.roundScore, finalRoundScore: p.roundScore, bonusCards: [...p.bonusCards] });
        p.bonusCards = [];
        if (p.score >= WINNING_SCORE && !this.winner) this.winner = p;
      }
    });
    return results;
  }
  isGameEnd() { return this.winner !== null; }
  getTurnStateData() {
    const cp = this.getCurrentSubTurnPlayer();
    return {
      type: "turn-update",
      currentPlayerId: cp?.player.id || null,
      players: this.getActivePlayers().map((p) => ({
        id: p.id, name: p.name, score: p.score, roundScore: p.roundScore,
        isStand: p.isStand, isEliminated: p.isEliminated, isFreezed: p.isFreezed,
        hasShield: p.hasShield, bonusCards: p.bonusCards, drawnCards: p.drawnCards,
      })),
    };
  }
}

// ============ Deno KV ============
const kv = await Deno.openKv();
// KV key 设计:
//   ["rooms", code]              → KvRoomEntry   (房间注册表)
//   ["room_hb", code]            → number         (心跳时间戳)
//   ["relay", code, seq]         → RelayMsg       (跨 isolate 消息)
//   ["relay_seq", code]          → number         (当前消息序号)

// ============ 本地状态 ============
const localRooms = new Map<string, GameRoom>();                          // host isolate 的房间
const localSockets = new Map<WebSocket, { roomCode: string; playerId: string }>();
const socketRooms = new Map<string, Set<WebSocket>>();                   // roomCode → 本 isolate 的 WS
const playerSockets = new Map<string, WebSocket>();                      // playerId → WS (本 isolate)

function sendTo(ws: WebSocket, data: Record<string, unknown>) {
  try { ws.send(JSON.stringify(data)); } catch { /* ignore */ }
}
function broadcastLocal(roomCode: string, data: Record<string, unknown>) {
  const sockets = socketRooms.get(roomCode);
  if (!sockets) return;
  const msg = JSON.stringify(data);
  for (const ws of sockets) { try { ws.send(msg); } catch { /* ignore */ } }
}

// 跨 isolate 广播：发本地 + 存 KV relay 供其他 isolate 轮询
async function crossBroadcast(roomCode: string, data: Record<string, unknown>) {
  broadcastLocal(roomCode, data);
  try {
    const seqRes = await kv.get<number>(["relay_seq", roomCode]);
    const seq = (seqRes.value ?? 0) + 1;
    const res = await kv.atomic()
      .check(seqRes)
      .set(["relay_seq", roomCode], seq)
      .set(["relay", roomCode, padSeq(seq)], { ...data, _ts: Date.now() } as RelayMsg)
      .commit();
    if (!res.ok) {
      const retryRes = await kv.get<number>(["relay_seq", roomCode]);
      const retrySeq = (retryRes.value ?? 0) + 1;
      await kv.set(["relay_seq", roomCode], retrySeq);
      await kv.set(["relay", roomCode, padSeq(retrySeq)], { ...data, _ts: Date.now() } as RelayMsg);
    }
  } catch { /* KV 写入失败不影响游戏 */ }
}

// 发送私信给特定玩家（通过 relay，跨 isolate）
async function sendDirect(roomCode: string, targetPlayer: string, data: RelayMsg) {
  try {
    const seqRes = await kv.get<number>(["relay_seq", roomCode]);
    const seq = (seqRes.value ?? 0) + 1;
    const res = await kv.atomic()
      .check(seqRes)
      .set(["relay_seq", roomCode], seq)
      .set(["relay", roomCode, padSeq(seq)], { ...data, targetPlayer, _ts: Date.now() })
      .commit();
    if (!res.ok) {
      const retryRes = await kv.get<number>(["relay_seq", roomCode]);
      const retrySeq = (retryRes.value ?? 0) + 1;
      await kv.set(["relay_seq", roomCode], retrySeq);
      await kv.set(["relay", roomCode, padSeq(retrySeq)], { ...data, targetPlayer, _ts: Date.now() });
    }
  } catch { /* ignore */ }
}

// ============ 心跳管理 ============
const heartbeatTimers = new Map<string, number>();
async function startHeartbeat(code: string) {
  await kv.set(["room_hb", code], Date.now());
  const t = setInterval(async () => {
    try { await kv.set(["room_hb", code], Date.now()); } catch { /* ok */ }
  }, 10000);
  heartbeatTimers.set(code, t);
}
function stopHeartbeat(code: string) {
  const t = heartbeatTimers.get(code);
  if (t) { clearInterval(t); heartbeatTimers.delete(code); }
  kv.delete(["room_hb", code]).catch(() => {});
}

// ============ 序列号格式化（字典序需要零填充） ============
function padSeq(n: number): string { return n.toString().padStart(10, "0"); }
function unpadSeq(s: string): number { return parseInt(s, 10); }

// ============ relay 轮询 ============
const pollIntervals = new Map<string, number>();

function startRelayPoll(roomCode: string) {
  if (pollIntervals.has(roomCode)) return;
  let lastSeq = 0;
  const interval = setInterval(async () => {
    try {
      const iter = kv.list<RelayMsg>({ prefix: ["relay", roomCode] });
      for await (const entry of iter) {
        const seq = unpadSeq(entry.key[2] as string);
        if (seq <= lastSeq) continue;
        lastSeq = seq;
        const msg = entry.value;
        if (!msg || typeof msg.type !== "string") continue;

        // 私信：仅发给目标玩家
        if (msg.targetPlayer) {
          const targetWs = playerSockets.get(msg.targetPlayer);
          if (msg.type === "__choose_target" && targetWs) {
            sendTo(targetWs, {
              type: "choose-target",
              type2: msg.action,
              card: msg.card,
            });
          }
          continue;
        }

        // __host 消息：host 专用
        if (msg.type === "__host_join") {
          const room = localRooms.get(roomCode);
          if (room && msg.playerId && msg.playerName && !room.players.has(msg.playerId)) {
            const player = room.addPlayer(msg.playerId, msg.playerName);
            room.addLog(`${msg.playerName} 加入了房间`);
            crossBroadcast(roomCode, { type: "player-joined", player, players: room.getActivePlayers(), playerOrder: room.playerOrder });
          }
          continue;
        }
        if (msg.type === "__host_action") {
          handleHostAction(roomCode, msg);
          continue;
        }

        // 普通广播消息：转发给本地所有玩家
        const { _ts, targetPlayer, ...broadcast } = msg;
        broadcastLocal(roomCode, broadcast as unknown as Record<string, unknown>);
      }
    } catch { /* ignore poll errors */ }
  }, 200);
  pollIntervals.set(roomCode, interval);
}

function stopRelayPoll(code: string) {
  const t = pollIntervals.get(code); if (t) { clearInterval(t); pollIntervals.delete(code); }
}

// Host isolate: 处理从其他 isolate relay 过来的玩家操作
function handleHostAction(roomCode: string, msg: RelayMsg) {
  const room = localRooms.get(roomCode);
  if (!room) return;
  const action = msg.action || "";
  const actionData = msg.data as Record<string, unknown> | undefined;
  const aPid = msg.playerId || "";

  if (action === "toggle-ready") {
    const p = room.players.get(aPid); if (!p) return;
    p.ready = !p.ready;
    room.addLog(`${p.name} ${p.ready ? "准备" : "取消准备"}`);
    crossBroadcast(roomCode, { type: "player-ready", playerId: aPid, ready: p.ready, players: room.getActivePlayers() });
    if (room.allPlayersReady()) {
      setTimeout(() => {
        room.state = "playing"; const sd = room.startNewRound();
        crossBroadcast(roomCode, { type: "game-start", round: room.round, players: room.getActivePlayers(), playerOrder: room.playerOrder, currentPlayerId: sd.currentPlayerId, deckCount: sd.deckCount });
        kv.set(["rooms", roomCode], { playerIds: room.playerOrder, playerNames: room.getActivePlayers().map((x) => x.name), state: "playing", created: Date.now() }).catch(() => {});
      }, 1000);
    }
  } else if (action === "draw-card") {
    if (room.state !== "playing") return;
    const r = room.drawCard(aPid);
    if (r.error) return;
    crossBroadcast(roomCode, { type: "card-drawn", ...r } as Record<string, unknown>);
    crossBroadcast(roomCode, room.getTurnStateData());
    if (r.freezeCard || r.draw3Card || r.shieldTransfer) {
      const sn = room.players.get(aPid);
      const lc = sn?.drawnCards[sn.drawnCards.length - 1];
      const wt = r.freezeCard ? "freeze" : (r.draw3Card ? "draw3" : "shield");
      sendDirect(roomCode, aPid, { type: "__choose_target", action: wt, card: lc as unknown });
    }
    if (r.roundEnd) setTimeout(() => endRound(room), 1500);
  } else if (action === "stand") {
    if (room.state !== "playing") return;
    const r = room.stand(aPid);
    if (r.error) return;
    crossBroadcast(roomCode, { type: "player-stood", ...r } as Record<string, unknown>);
    crossBroadcast(roomCode, room.getTurnStateData());
    if (r.roundEnd) setTimeout(() => endRound(room), 1500);
  } else if (action === "use-function-card") {
    if (room.state !== "playing") return;
    const tid = actionData?.targetId as string;
    const card = actionData?.card as Record<string, unknown>;
    if (!tid || !card) return;
    let fr: Record<string, unknown> | undefined;
    if (card.type === CARD_TYPES.FREEZE) { fr = room.useFreeze(aPid, tid); crossBroadcast(roomCode, { type: "function-card-used", type2: "freeze", ...fr } as Record<string, unknown>); }
    else if (card.type === CARD_TYPES.DRAW3) { fr = room.useDraw3(aPid, tid); crossBroadcast(roomCode, { type: "function-card-used", type2: "draw3", ...fr } as Record<string, unknown>); }
    else if (card.type === CARD_TYPES.SHIELD) { fr = room.transferShield(aPid, tid); crossBroadcast(roomCode, { type: "shield-transferred", ...fr } as Record<string, unknown>); }
    if (fr && !fr.roundEnd && !fr.selfEliminated) room.advanceSubTurn();
    crossBroadcast(roomCode, room.getTurnStateData());
    if ((fr?.roundEnd || room.isRoundEnd())) setTimeout(() => endRound(room), 1500);
  } else if (action === "restart-game") {
    room.round = 0; room.winner = null; room.state = "waiting"; room.currentTurnIndex = 0; room.currentSubTurnIndex = 0; room.deck = []; room.discardPile = [];
    room.getActivePlayers().forEach((p) => { p.score = 0; p.ready = false; p.bonusCards = []; p.hasShield = false; p.roundScore = 0; p.drawnCards = []; p.drawnNumbers = []; p.consecutiveNumbers = 0; p.isStand = false; p.isEliminated = false; p.isFreezed = false; });
    room.gameLog = []; room.addLog("游戏重新开始，等待玩家准备...");
    kv.set(["rooms", roomCode], { playerIds: room.playerOrder, playerNames: room.getActivePlayers().map((x) => x.name), state: "waiting", created: Date.now() }).catch(() => {});
    crossBroadcast(roomCode, { type: "game-restart", players: room.getActivePlayers(), playerOrder: room.playerOrder });
  }
}

// ============ 回合结算 ============
function endRound(room: GameRoom) {
  const results = room.settleRound();
  crossBroadcast(room.code, { type: "round-end", round: room.round, results });
  if (room.isGameEnd()) {
    setTimeout(() => {
      room.state = "gameEnd";
      const sorted = [...room.getActivePlayers()].sort((a, b) => b.score - a.score);
      crossBroadcast(room.code, { type: "game-end", winner: room.winner, players: sorted.map((p, i) => ({ ...p, rank: i + 1 })), gameLog: room.gameLog });
    }, 2000);
  } else {
    setTimeout(() => {
      const sd = room.startNewRound();
      crossBroadcast(room.code, { type: "new-round", round: room.round, players: room.getActivePlayers(), playerOrder: room.playerOrder, currentPlayerId: sd.currentPlayerId, deckCount: sd.deckCount });
    }, 3000);
  }
}

// ============ WebSocket 处理 ============
function handleSocket(ws: WebSocket) {
  ws.onmessage = async (event) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data));
    } catch { return; }

    const type = msg.type as string;

    // ===== join-room =====
    if (type === "join-room") {
      const playerName = (msg.playerName as string)?.trim() || "Player";
      let roomCode = (msg.roomCode as string)?.trim().toUpperCase() || "";
      const playerId = `p_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

      if (!roomCode) {
        // === 创建新房间 ===
        roomCode = generateRoomCode();
        const existing = await kv.get(["rooms", roomCode]);
        if (existing.value) { sendTo(ws, { type: "error", message: "房间号冲突，请重试" }); return; }

        await kv.set(["rooms", roomCode], { playerIds: [playerId], playerNames: [playerName], state: "waiting", created: Date.now() });
        startHeartbeat(roomCode);
        startRelayPoll(roomCode);

        const room = new GameRoom(roomCode);
        room.addPlayer(playerId, playerName);
        room.addLog(`${playerName} 加入了房间`);
        localRooms.set(roomCode, room);

        const socks = new Set<WebSocket>(); socks.add(ws); socketRooms.set(roomCode, socks);
        localSockets.set(ws, { roomCode, playerId });
        playerSockets.set(playerId, ws);

        const player = room.players.get(playerId)!;
        sendTo(ws, { type: "join-success", roomCode, player, players: room.getActivePlayers(), playerOrder: room.playerOrder });
        crossBroadcast(roomCode, { type: "player-joined", player, players: room.getActivePlayers(), playerOrder: room.playerOrder });
        return;
      }

      // === 加入已有房间 ===
      const entry = await kv.get<KvRoomEntry>(["rooms", roomCode]);
      if (!entry.value) { sendTo(ws, { type: "error", message: "房间不存在" }); return; }
      if (entry.value.state === "playing") { sendTo(ws, { type: "error", message: "游戏已经开始" }); return; }
      if (entry.value.playerIds.length >= 8) { sendTo(ws, { type: "error", message: "房间已满" }); return; }

      // 检查心跳
      const hb = await kv.get<number>(["room_hb", roomCode]);
      if (!hb.value || Date.now() - hb.value > HEARTBEAT_TIMEOUT) {
        sendTo(ws, { type: "error", message: "房间已失效，请重新创建" }); return;
      }

      // 更新 KV 玩家列表
      const newIds = [...entry.value.playerIds, playerId];
      const newNames = [...entry.value.playerNames, playerName];
      await kv.set(["rooms", roomCode], { ...entry.value, playerIds: newIds, playerNames: newNames });

      // 注册本地 WS
      const socks = socketRooms.get(roomCode) || new Set<WebSocket>();
      socks.add(ws); socketRooms.set(roomCode, socks);
      localSockets.set(ws, { roomCode, playerId });
      playerSockets.set(playerId, ws);
      startRelayPoll(roomCode);

      // 检查是否在本 isolate 有 host
      const localRoom = localRooms.get(roomCode);
      if (localRoom) {
        // 本 isolate 是 host，直接处理
        const player = localRoom.addPlayer(playerId, playerName);
        localRoom.addLog(`${playerName} 加入了房间`);
        sendTo(ws, { type: "join-success", roomCode, player, players: localRoom.getActivePlayers(), playerOrder: localRoom.playerOrder });
        crossBroadcast(roomCode, { type: "player-joined", player, players: localRoom.getActivePlayers(), playerOrder: localRoom.playerOrder });
      } else {
        // 非 host isolate：发 join-success + 通知 host
        sendTo(ws, {
          type: "join-success", roomCode,
          player: { id: playerId, name: playerName, score: 0, ready: false },
          players: newIds.map((id, i) => ({ id, name: newNames[i], score: 0, ready: false })),
          playerOrder: newIds,
        });
        // 通知 host
        try {
          const seqRes = await kv.get<number>(["relay_seq", roomCode]);
          const seq = (seqRes.value ?? 0) + 1;
          await kv.atomic().check(seqRes)
            .set(["relay_seq", roomCode], seq)
            .set(["relay", roomCode, padSeq(seq)], { type: "__host_join", playerId, playerName, _ts: Date.now() })
            .commit();
        } catch { /* ok */ }
      }
      return;
    }

    // ===== 所有后续操作需要本地连接信息 =====
    const info = localSockets.get(ws);
    if (!info) return;
    const { roomCode, playerId } = info;

    // ===== leave-room =====
    if (type === "leave-room") { cleanupSocket(ws); return; }

    // ===== 转发到 host 或本地处理 =====
    const room = localRooms.get(roomCode);
    if (!room) {
      // 非 host：写入 relay 队列
      try {
        const seqRes = await kv.get<number>(["relay_seq", roomCode]);
        if (!seqRes.value) { sendTo(ws, { type: "error", message: "房间已失效" }); return; }
        const seq = seqRes.value + 1;
        await kv.atomic().check(seqRes)
          .set(["relay_seq", roomCode], seq)
          .set(["relay", roomCode, padSeq(seq)], { type: "__host_action", action: type, data: msg, playerId, _ts: Date.now() })
          .commit();
      } catch { sendTo(ws, { type: "error", message: "操作失败，请重试" }); }
      return;
    }

    // ===== Host isolate: 直接处理游戏操作 =====
    if (type === "toggle-ready") {
      const p = room.players.get(playerId); if (!p) return;
      p.ready = !p.ready;
      room.addLog(`${p.name} ${p.ready ? "准备" : "取消准备"}`);
      crossBroadcast(roomCode, { type: "player-ready", playerId, ready: p.ready, players: room.getActivePlayers() });
      if (room.allPlayersReady()) {
        setTimeout(() => {
          room.state = "playing"; const sd = room.startNewRound();
          crossBroadcast(roomCode, { type: "game-start", round: room.round, players: room.getActivePlayers(), playerOrder: room.playerOrder, currentPlayerId: sd.currentPlayerId, deckCount: sd.deckCount });
          kv.set(["rooms", roomCode], { playerIds: room.playerOrder, playerNames: room.getActivePlayers().map((x) => x.name), state: "playing", created: Date.now() }).catch(() => {});
        }, 1000);
      }
      return;
    }
    if (type === "draw-card") {
      if (room.state !== "playing") return;
      const r = room.drawCard(playerId);
      if (r.error) { sendTo(ws, { type: "notification", message: r.error }); return; }
      crossBroadcast(roomCode, { type: "card-drawn", ...r } as Record<string, unknown>);
      crossBroadcast(roomCode, room.getTurnStateData());
      if (r.freezeCard || r.draw3Card || r.shieldTransfer) {
        const sn = room.players.get(playerId);
        const lc = sn?.drawnCards[sn.drawnCards.length - 1];
        const wt = r.freezeCard ? "freeze" : (r.draw3Card ? "draw3" : "shield");
        sendTo(ws, { type: "choose-target", type2: wt, card: lc });
      }
      if (r.roundEnd) setTimeout(() => endRound(room), 1500);
      return;
    }
    if (type === "stand") {
      if (room.state !== "playing") return;
      const r = room.stand(playerId);
      if (r.error) { sendTo(ws, { type: "notification", message: r.error }); return; }
      crossBroadcast(roomCode, { type: "player-stood", ...r } as Record<string, unknown>);
      crossBroadcast(roomCode, room.getTurnStateData());
      if (r.roundEnd) setTimeout(() => endRound(room), 1500);
      return;
    }
    if (type === "use-function-card") {
      if (room.state !== "playing") return;
      const tid = msg.targetId as string;
      const card = msg.card as Record<string, unknown>;
      let fr: Record<string, unknown> | undefined;
      if (card.type === CARD_TYPES.FREEZE) { fr = room.useFreeze(playerId, tid); crossBroadcast(roomCode, { type: "function-card-used", type2: "freeze", ...fr } as Record<string, unknown>); }
      else if (card.type === CARD_TYPES.DRAW3) { fr = room.useDraw3(playerId, tid); crossBroadcast(roomCode, { type: "function-card-used", type2: "draw3", ...fr } as Record<string, unknown>); }
      else if (card.type === CARD_TYPES.SHIELD) { fr = room.transferShield(playerId, tid); crossBroadcast(roomCode, { type: "shield-transferred", ...fr } as Record<string, unknown>); }
      if (fr?.error) { sendTo(ws, { type: "notification", message: fr.error as string }); return; }
      if (fr && !fr.roundEnd && !fr.selfEliminated) room.advanceSubTurn();
      crossBroadcast(roomCode, room.getTurnStateData());
      if ((fr?.roundEnd || room.isRoundEnd())) setTimeout(() => endRound(room), 1500);
      return;
    }
    if (type === "restart-game") {
      room.round = 0; room.winner = null; room.state = "waiting"; room.currentTurnIndex = 0; room.currentSubTurnIndex = 0; room.deck = []; room.discardPile = [];
      room.getActivePlayers().forEach((p) => { p.score = 0; p.ready = false; p.bonusCards = []; p.hasShield = false; p.roundScore = 0; p.drawnCards = []; p.drawnNumbers = []; p.consecutiveNumbers = 0; p.isStand = false; p.isEliminated = false; p.isFreezed = false; });
      room.gameLog = []; room.addLog("游戏重新开始，等待玩家准备...");
      kv.set(["rooms", roomCode], { playerIds: room.playerOrder, playerNames: room.getActivePlayers().map((x) => x.name), state: "waiting", created: Date.now() }).catch(() => {});
      crossBroadcast(roomCode, { type: "game-restart", players: room.getActivePlayers(), playerOrder: room.playerOrder });
      return;
    }
  };

  ws.onclose = () => cleanupSocket(ws);
}

// ============ 连接清理 ============
function cleanupSocket(ws: WebSocket) {
  const info = localSockets.get(ws);
  if (!info) return;
  const { roomCode, playerId } = info;
  localSockets.delete(ws);
  playerSockets.delete(playerId);

  const socks = socketRooms.get(roomCode);
  if (socks) { socks.delete(ws); if (socks.size === 0) { socketRooms.delete(roomCode); stopRelayPoll(roomCode); } }

  const room = localRooms.get(roomCode);
  if (room) {
    const player = room.players.get(playerId);
    const pname = player?.name || "未知玩家";
    room.removePlayer(playerId);
    room.addLog(`${pname} 离开了房间`);
    crossBroadcast(roomCode, { type: "player-left", playerId, players: room.getActivePlayers(), playerOrder: room.playerOrder });
    kv.set(["rooms", roomCode], { playerIds: room.playerOrder, playerNames: room.getActivePlayers().map((x) => x.name), state: room.state, created: Date.now() }).catch(() => {});
    if (room.players.size === 0) {
      localRooms.delete(roomCode); socketRooms.delete(roomCode);
      stopHeartbeat(roomCode); stopRelayPoll(roomCode);
    }
  }
}

// ============ 静态文件服务 ============
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".ico": "image/x-icon",
  ".png": "image/png", ".svg": "image/svg+xml",
};
async function serveStatic(pathname: string): Promise<Response> {
  let fp = pathname === "/" ? "/index.html" : pathname;
  fp = fp.replace(/^\/+/, "");
  try {
    const data = await Deno.readFile(`./public/${fp}`);
    const ext = "." + (fp.split(".").pop() || "");
    return new Response(data, { headers: { "content-type": MIME[ext] || "application/octet-stream" } });
  } catch { return new Response("404", { status: 404 }); }
}

// ============ 定期清理过期房间 ============
async function cleanupStale() {
  const iter = kv.list<KvRoomEntry>({ prefix: ["rooms"] });
  const now = Date.now();
  for await (const entry of iter) {
    const code = entry.key[1] as string;
    const hb = await kv.get<number>(["room_hb", code]);
    if (!hb.value || now - hb.value > HEARTBEAT_TIMEOUT) {
      try { await kv.delete(["rooms", code]); await kv.delete(["room_hb", code]); await kv.delete(["relay_seq", code]); } catch { /* ok */ }
    }
  }
}
setInterval(cleanupStale, 300_000);

// ============ 主入口 ============
const PORT = parseInt(Deno.env.get("PORT") || "8000");
Deno.serve({ port: PORT }, (req) => {
  const upgrade = req.headers.get("upgrade");
  if (upgrade?.toLowerCase() === "websocket") {
    const { socket, response } = Deno.upgradeWebSocket(req);
    handleSocket(socket);
    return response;
  }
  return serveStatic(new URL(req.url).pathname);
});
console.log(`惊魂七 KV版 运行在端口 ${PORT}`);
