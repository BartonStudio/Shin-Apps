// =============================================================================
// watch-hud.js —— 观看页动态 HUD + 控制条（P3）
//
// 三块职责，数据全部来自 playback-feed 的快照（每拍拉取，无需独立订阅）：
//   1. scorebar：比分（快照 score，按当前 tick 截算）、回合号与剩余时间
//      （快照 round：冻结期显示满 live 时长，live 阶段倒数）、地图名
//   2. killfeed：快照 recentKills（id 形式）+ 玩家映射还原名字，双方按队伍上色
//   3. controlbar：播放/暂停切换、倍速循环、进度条点击/拖拽 Seek、已播进度条
//
// Playback 命令走 IObject Invoke（Play/Pause/SetSpeed/Seek），与 P0 时钟同源。
// =============================================================================

const SPEED_STEPS = [1, 2, 4, 0.5];
const KILLFEED_ROWS = 5;

// 播放控制句柄由 main.js 经 setPlayback 注入（前端本地时钟，见 playback-feed.js）。
let control = null;
function setPlayback(ctrl) {
  control = ctrl;
}

function fmtClock(sec) {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const TEAM_COLOR = { 1: 'var(--ct)', 2: 'var(--t)' };

// 武器显示名（native WeaponName 目录还原）→ 图标文件名。
// 图标库：原 csdemo.tv 的 /icons/weapons/*.svg（已镜像到 webapp/public/icons/weapons/）。
// 映射表源自原版逆向（web/src/deobfuscated/06-world-props.deobf.js WEAPON_DISPLAY_TO_ICON），
// 刀类图标本地只有 5 个，统一 fallback 到 knife。
const WEAPON_ICON = {
  'AK-47': 'ak47', 'M4A4': 'm4a1', 'M4A1-S': 'm4a1_silencer', 'AWP': 'awp',
  'SSG 08': 'ssg08', 'FAMAS': 'famas', 'Galil AR': 'galilar', 'AUG': 'aug',
  'SG 553': 'sg556', 'MAC-10': 'mac10', 'MP9': 'mp9', 'MP7': 'mp7',
  'MP5-SD': 'mp5sd', 'PP-Bizon': 'bizon', 'P90': 'p90', 'UMP-45': 'ump45',
  'Desert Eagle': 'deagle', 'Glock-18': 'glock', 'USP-S': 'usp_silencer',
  'P2000': 'hkp2000', 'P250': 'p250', 'Five-SeveN': 'fiveseven',
  'Tec-9': 'tec9', 'CZ75-Auto': 'cz75a', 'Dual Berettas': 'elite',
  'R8 Revolver': 'revolver', 'M249': 'm249', 'Negev': 'negev', 'Nova': 'nova',
  'XM1014': 'xm1014', 'MAG-7': 'mag7', 'MAG7': 'mag7', 'Sawed-Off': 'sawedoff',
  'SCAR-20': 'scar20', 'SCAR20': 'scar20', 'G3SG1': 'g3sg1',
  'Zeus x27': 'taser', 'Taser': 'taser',
  'High Explosive Grenade': 'hegrenade', 'Flashbang': 'flashbang',
  'Smoke Grenade': 'smokegrenade', 'Molotov': 'molotov',
  'Incendiary Grenade': 'incgrenade', 'Decoy Grenade': 'decoy',
  'C4 Explosive': 'c4', 'Healthshot': 'healthshot',
};

// 本地图标库文件名集合（webapp/public/icons/weapons/，原 csdemo.tv 资源）
const ICON_FILES = new Set([
  'ak47', 'armor', 'armor_helmet', 'aug', 'awp', 'bizon', 'blind_kill', 'c4',
  'crosshair', 'cz75a', 'deagle', 'decoy', 'defuser', 'elite', 'famas',
  'fiveseven', 'flashbang', 'g3sg1', 'galilar', 'glock', 'headshot',
  'healthshot', 'hegrenade', 'hkp2000', 'incgrenade', 'knife', 'knife_bowie',
  'knife_gypsy_jackknife', 'knife_m9_bayonet', 'knife_t', 'm249', 'm4a1',
  'm4a1_silencer', 'mac10', 'mag7', 'molotov', 'mp5sd', 'mp7', 'mp9', 'negev',
  'noscope', 'nova', 'p250', 'p90', 'penetrate', 'revolver', 'sawedoff',
  'scar20', 'sg556', 'skull', 'smokegrenade', 'smoke_kill', 'ssg08', 'taser',
  'tec9', 'ump45', 'usp_silencer', 'xm1014',
]);

/**
 * 武器名 → 图标文件名（无匹配返回 null；刀统一用 knife.svg）。
 * 兼容两种输入：显示名（快照 players[].weapon，如 "AK-47"）与
 * 内部名（快照 recentKills[].weapon，如 "ak47"、"m4a1_txz03"——带皮肤后缀）。
 */
function weaponIcon(name) {
  if (!name) return null;
  const n = String(name);
  if (/Knife|Bayonet|Karambit|Daggers/i.test(n) || /^knife/.test(n)) return 'knife';
  if (WEAPON_ICON[n]) return WEAPON_ICON[n];
  const stripped = n.replace(/^weapon_/, '');
  if (ICON_FILES.has(stripped)) return stripped;
  const base = stripped.split('_')[0]; // 去皮肤后缀：m4a1_txz03 → m4a1
  if (WEAPON_ICON[base]) return WEAPON_ICON[base];
  return ICON_FILES.has(base) ? base : null;
}

/** 创建 HUD 控制器。update(snap, state) 由 playback-feed 每拍驱动。 */
export function createWatchHud() {
  const $ = (sel) => document.querySelector(sel);
  const els = {
    numT: $('.scorebar__num--t'),
    numCT: $('.scorebar__num--ct'),
    map: $('.scorebar__map'),
    timer: $('.scorebar__timer'),
    round: $('.scorebar__round'),
    killfeed: $('.killfeed'),
    rosterT: $('.watch-roster--t'),
    rosterCT: $('.watch-roster--ct'),
    timeline: $('.controlbar__timeline'),
    played: $('.controlbar__played'),
    prev: $('.controlbar__prev'),
    next: $('.controlbar__next'),
    play: $('.controlbar__play'),
    speed: $('.controlbar__speed'),
    pov: $('.controlbar__pov'),
    rounds: $('.controlbar__rounds'),
    crosshair: $('#crosshair'),
  };

  let speedIndex = 0;
  let scrubbing = false;    // 拖拽进度条期间暂停覆盖 played 宽度
  let lastMaxTick = 0;
  let lastPlaying = null;
  let lastTick = 0;
  let roundSpans = [];      // 每回合区间 [{index,startTick,endTick,liveStartTick}]（summary.roundSpans）
  let marksRendered = false;
  let rosterKey = '';       // 名册结构指纹（id/team/teamSlot），换边或人数变化才重建 DOM
  let rosterCards = new Map(); // id -> { card, nameEl, hpFill, armorFill }
  let pov = null;           // POV 控制器（main.js 经 setPov 注入；点击名册/控制条触发切视角）

  // ------------------------------------------------------------- 名册（左右面板）

  const CARD_HTML =
    '<span class="player-card__bar"></span>' +
    '<span class="player-card__name"></span>' +
    '<img class="player-card__weapon" alt="">' +
    '<span class="player-card__hp"><span class="player-card__hp-fill"></span></span>' +
    '<span class="player-card__armor"><span class="player-card__armor-fill"></span></span>' +
    '<span class="player-card__utils"></span>';

  // 道具槽顺序：HE / Flash / Smoke / Molotov / Decoy（对齐 native utilCounts[0..4]）
  const UTIL_ICONS = ['hegrenade', 'flashbang', 'smokegrenade', 'molotov', 'decoy'];

  /** 按手里道具数量渲染道具图标（有才有，无则留空）。 */
  function renderUtils(c, p) {
    const counts = p.utilCounts ?? [];
    let html = '';
    for (let i = 0; i < UTIL_ICONS.length; i++) {
      const n = counts[i] ?? 0;
      if (n <= 0) continue;
      html += `<img class="player-card__util" src="/icons/weapons/${UTIL_ICONS[i]}.svg" alt="" title="${n}">`;
    }
    if (c.utilsKey !== html) {
      c.utilsKey = html;
      c.utilsEl.innerHTML = html;
    }
  }

  function rebuildRoster(snap) {
    rosterCards = new Map();
    els.rosterT.innerHTML = '';
    els.rosterCT.innerHTML = '';
    const sideOf = (team) => (team === 2 ? 't' : team === 1 ? 'ct' : null); // Team 枚举：None=0 CT=1 T=2
    const players = [...snap.players].sort((a, b) =>
      (a.team - b.team) || (a.teamSlot - b.teamSlot)); // T 侧在前、各按 slot 升序
    for (const p of players) {
      const side = sideOf(p.team);
      if (!side) continue;
      const card = document.createElement('div');
      card.className = `player-card player-card--${side}`;
      card.innerHTML = CARD_HTML;
      (side === 't' ? els.rosterT : els.rosterCT).appendChild(card);
      // 点击玩家卡切视角（PRD F5）：第一人称跟随该玩家。pov 经 setPov 注入，
      // 闭包在点击时才解引用，晚于本次 rebuild 注入也安全。
      card.addEventListener('click', () => pov?.followPlayer(p.id));
      rosterCards.set(p.id, {
        card,
        nameEl: card.querySelector('.player-card__name'),
        weaponEl: card.querySelector('.player-card__weapon'),
        hpFill: card.querySelector('.player-card__hp-fill'),
        armorFill: card.querySelector('.player-card__armor-fill'),
        utilsEl: card.querySelector('.player-card__utils'),
        utilsKey: '',
      });
    }
  }

  function updateRoster(snap) {
    if (!snap.players || snap.players.length === 0) {
      if (rosterKey) { els.rosterT.innerHTML = ''; els.rosterCT.innerHTML = ''; rosterKey = ''; rosterCards = new Map(); }
      return;
    }
    // 换边（上下半场）/人数变化 → 重建；否则只刷新数值
    const key = snap.players.map((p) => `${p.id}:${p.team}:${p.teamSlot}`).join('|');
    if (key !== rosterKey) {
      rosterKey = key;
      rebuildRoster(snap);
    }
    const clamp01 = (v) => Math.max(0, Math.min(1, v / 100));
    for (const p of snap.players) {
      const c = rosterCards.get(p.id);
      if (!c) continue;
      c.nameEl.textContent = p.name || `PLAYER ${p.id}`;
      // hover 详情：id / 队伍槽位 / 武器 / 经济（道具数在 P4 实体层接入后补）
      c.nameEl.title = `id:${p.id} slot:${p.teamSlot} ${p.weapon || '—'} $${p.money ?? '?'}`;
      // 当前武器图标（本地武器 SVG 库）
      const icon = weaponIcon(p.weapon);
      if (icon) {
        c.weaponEl.src = `/icons/weapons/${icon}.svg`;
        c.weaponEl.title = p.weapon;
        c.weaponEl.style.display = '';
      } else {
        c.weaponEl.style.display = 'none';
      }
      const dead = !p.alive || p.health <= 0;
      c.card.classList.toggle('player-card--dead', dead);
      c.hpFill.style.transform = `scaleX(${dead ? 0 : clamp01(p.health)})`;
      c.armorFill.style.transform = `scaleX(${dead ? 0 : clamp01(p.armor)})`;
      renderUtils(c, p);
    }
  }

  // ---------------------------------------------------------------- HUD 更新

  function updateTimer(snap) {
    // 计时器下沉到 native：剩余秒数 + 模式由 SnapshotAt 直接给（timerSec/timerMode），
    // 前端只读不再算。bomb 模式红色高亮，其余按 freeze/live/over 正常显示。
    const isBomb = snap.timerMode === 'bomb';
    els.timer.classList.toggle('is-bomb', isBomb);
    els.timer.textContent = fmtClock(snap.timerSec ?? 0);
    const r = snap.round;
    els.round.textContent = r ? `ROUND ${r.index + 1}` : 'ROUND —';
  }

  function updateKillfeed(snap) {
    const nameOf = new Map(snap.players.map((p) => [p.id, p]));
    const rows = [];
    // recentKills 由 native RecentKills 返回「最新在前」（从 killEvents_ 逆序遍历），
    // 取前 KILLFEED_ROWS 条即为最近击杀，且首条最新、自然排在最上面。
    // 之前误用 slice(-N).reverse()：取的是「最旧 N 条」还把最新一条丢掉了。
    for (const k of snap.recentKills.slice(0, KILLFEED_ROWS)) {
      const killer = nameOf.get(k.killer);
      const victim = nameOf.get(k.victim);
      const wIcon = weaponIcon(k.weapon);
      const weapon = wIcon
        ? `<img class="killfeed__weapon" src="/icons/weapons/${wIcon}.svg" alt="${escapeHtml(k.weapon ?? '')}" title="${escapeHtml(k.weapon ?? '')}">`
        : `<span class="killfeed__weapon" title="${escapeHtml(k.weapon ?? '')}"></span>`;
      const hs = k.headshot ? '<span class="killfeed__headshot"></span>' : '';
      const kName = killer ? killer.name || `PLAYER${k.killer}` : `PLAYER${k.killer}`;
      const vName = victim ? victim.name || `PLAYER${k.victim}` : `PLAYER${k.victim}`;
      const kColor = killer ? TEAM_COLOR[killer.team] ?? '' : '';
      const vColor = victim ? TEAM_COLOR[victim.team] ?? '' : '';
      rows.push(
        `<div class="killfeed__row">` +
          `<span class="killfeed__attacker" style="${kColor ? `color:${kColor}` : ''}">${escapeHtml(kName)}</span>` +
          weapon + hs +
          `<span class="killfeed__victim" style="${vColor ? `color:${vColor}` : ''}">${escapeHtml(vName)}</span>` +
        `</div>`
      );
    }
    // 空 feed（本回合无人死亡）时留白，不显示旧占位
    els.killfeed.innerHTML = rows.join('');
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function updateProgress(snap) {
    lastMaxTick = snap.maxTick || lastMaxTick;
    if (!marksRendered && lastMaxTick) renderRoundMarks();
    if (scrubbing || !lastMaxTick) return;
    els.played.style.width = `${Math.min(100, (snap.tick / lastMaxTick) * 100)}%`;
  }

  function updatePlayIcon(state) {
    const playing = state ? state.playing : lastPlaying;
    if (playing === null || playing === undefined) return;
    lastPlaying = playing;
    els.play.textContent = playing ? '⏸' : '▶';
  }

  /** 刷新控制条视角按钮文案：FREE / POV NAME（第一人称）/ SPEC NAME（观战）。 */
  function updatePovLabel() {
    if (!pov) return;
    const mode = pov.camera.getMode().kind;
    const name = pov.followedName();
    if (mode === 'first') els.pov.textContent = `POV ${name ?? ''}`.trim();
    else if (mode === 'spectate') els.pov.textContent = `SPEC ${name ?? ''}`.trim();
    else els.pov.textContent = 'FREE';
  }

  /** 第一人称准星：仅 first 模式显示，其余隐藏。 */
  function updateFirstPersonView() {
    const show = !!pov && pov.camera.getMode().kind === 'first';
    els.crosshair.classList.toggle('is-visible', show);
  }

  /** feed 每拍调用 */
  function update(snap, state) {
    if (typeof snap.tick === 'number') lastTick = snap.tick;
    if (snap.score) {
      els.numT.textContent = snap.score.t;
      els.numCT.textContent = snap.score.ct;
    }
    updateTimer(snap);
    updateRoster(snap);
    updateKillfeed(snap);
    updateProgress(snap);
    updatePlayIcon(state);
    updateRoundNav();
    updatePovLabel();
    updateFirstPersonView();
  }

  // ------------------------------------------------------------- 控制条交互

  /** 进入观看界面即播放（本地时钟起表）。 */
  async function play() {
    control?.play();
  }

  async function togglePlay() {
    if (!control) return;
    const next = !control.getState().playing;
    if (next) control.play();
    else control.pause();
    updatePlayIcon({ playing: next });
  }

  async function cycleSpeed() {
    speedIndex = (speedIndex + 1) % SPEED_STEPS.length;
    const x = SPEED_STEPS[speedIndex];
    control?.setSpeed(x);
    els.speed.textContent = `${x}X`;
  }

  function seekToRatio(ratio) {
    if (!lastMaxTick) return;
    const tick = Math.max(0, Math.min(lastMaxTick, Math.round(ratio * lastMaxTick)));
    els.played.style.width = `${ratio * 100}%`;
    control?.seek(tick);
  }

  /** 渲染每个回合起始处的刻度点（startTick → 百分比位置）。 */
  function renderRoundMarks() {
    marksRendered = true;
    els.rounds.innerHTML = '';
    if (!lastMaxTick || !roundSpans.length) return;
    for (const r of roundSpans) {
      if (!Number.isFinite(r.startTick)) continue;
      const pct = Math.min(100, Math.max(0, (r.startTick / lastMaxTick) * 100));
      const dot = document.createElement('span');
      dot.className = 'controlbar__round-dot';
      dot.style.left = `${pct}%`;
      dot.title = `ROUND ${r.index + 1}`;
      els.rounds.appendChild(dot);
    }
  }

  /** 装载会话完成后由 main.js 传入每回合区间（summary.roundSpans）。 */
  function setRounds(spans) {
    roundSpans = Array.isArray(spans) ? spans : [];
    marksRendered = false;
    els.rounds.innerHTML = '';
    updateRoundNav();
  }

  /** 当前 tick 所在回合下标（最后一个 startTick <= tick）；无则 -1。 */
  function currentRoundIndex(tick) {
    let idx = -1;
    for (let i = 0; i < roundSpans.length; i++) {
      if (roundSpans[i].startTick <= tick) idx = i;
      else break;
    }
    return idx;
  }

  function seekToTick(tick) {
    if (!lastMaxTick) return;
    const t = Math.max(0, Math.min(lastMaxTick, tick));
    els.played.style.width = `${(t / lastMaxTick) * 100}%`;
    control?.seek(t);
  }

  function prevRound() {
    const idx = currentRoundIndex(lastTick);
    if (idx <= 0) return;   // 已在第一回合
    seekToTick(roundSpans[idx - 1].startTick);
  }

  function nextRound() {
    const idx = currentRoundIndex(lastTick);
    if (idx < 0 || idx >= roundSpans.length - 1) return;   // 已在最后一回合
    seekToTick(roundSpans[idx + 1].startTick);
  }

  /** 依据当前回合刷新上一/下一回合按钮的可用态（边界置灰）。 */
  function updateRoundNav() {
    const idx = currentRoundIndex(lastTick);
    const canPrev = roundSpans.length > 0 && idx > 0;
    const canNext = roundSpans.length > 0 && idx >= 0 && idx < roundSpans.length - 1;
    els.prev?.classList.toggle('is-disabled', !canPrev);
    els.next?.classList.toggle('is-disabled', !canNext);
  }

  function bindTimeline() {
    const ratioOf = (e) => {
      const rect = els.timeline.getBoundingClientRect();
      return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    };
    els.timeline.addEventListener('pointerdown', (e) => {
      scrubbing = true;
      try { els.timeline.setPointerCapture(e.pointerId); } catch { /* 合成事件无有效 pointerId */ }
      els.played.style.width = `${ratioOf(e) * 100}%`;
    });
    els.timeline.addEventListener('pointermove', (e) => {
      if (!scrubbing) return;
      els.played.style.width = `${ratioOf(e) * 100}%`;
    });
    const finish = (e) => {
      if (!scrubbing) return;
      scrubbing = false;
      seekToRatio(ratioOf(e));
    };
    els.timeline.addEventListener('pointerup', finish);
    els.timeline.addEventListener('pointercancel', finish);
  }

  function bindControls() {
    els.play.addEventListener('click', () => togglePlay().catch((err) => console.warn('[hud] play 失败:', err.message)));
    els.speed.addEventListener('click', () => cycleSpeed().catch((err) => console.warn('[hud] speed 失败:', err.message)));
    els.prev.addEventListener('click', () => { if (!els.prev.classList.contains('is-disabled')) prevRound(); });
    els.next.addEventListener('click', () => { if (!els.next.classList.contains('is-disabled')) nextRound(); });
    els.pov.addEventListener('click', () => {
      if (!pov) return;
      pov.cycleMode();
      updatePovLabel();
    });
    bindTimeline();
  }

  /** 地图名（进观看页时设置一次）：de_dust2 → DUST2 */
  function setMapName(mapName) {
    if (!mapName) return;
    els.map.textContent = mapName.replace(/^de_/i, '').toUpperCase();
  }

  return { update, bindControls, setMapName, setRounds, setPov: (p) => { pov = p; }, setPlayback, play };
}
