// =============================================================================
// pov-controller.js —— POV 视角控制器（PRD F5 / progress.md P4b）
//
// 职责：把 playback-feed 的 snapshot（玩家对象数组）适配成 camera-controller
// 期望的「按 slot 索引的并列数组」sample，并在节拍回调里喂给相机；
// 对外提供 follow / spectate / free 切换与「观测目标阵亡自动切换」。
//
// 背景：player/camera-controller.js 已实现 first / spectate / free / cyclePlayer
// 五种模式（原版 csdemo.tv 的 zf 类逐行移植），但两端一直没接起来：
//   - player/index.js 帧循环原来喂 null，first/spectate 一跑就空指针；
//   - snapshot.players 是对象数组 {id,team,teamSlot,pos,view,duck,...}，
//     相机要的是 x[]/y[]/z[]/yaw[]/pitch[]/duck[]/zoom[] 并列数组。
// 本模块补齐这层适配，并维护稳定的 slot↔playerId 映射供 UI 点击切视角。
// =============================================================================

/**
 * @param {{player: {camera: import('./player/camera-controller.js').CameraController}}} world
 * @returns POV 控制器
 */
export function createPovController(world) {
  const camera = world.player.camera;

  let slotOfId = new Map();   // playerId -> slot（0..n-1）
  let idOfSlot = new Map();   // slot -> playerId
  let players = [];           // 排序后的玩家快照（供 UI 列出存活选手 / 还原名字）
  let alive = new Set();      // 存活玩家 id 集合（阵亡自动切换判断）

  /**
   * 把 snapshot.players 转成相机期望的并列数组 sample，并重建 slot 映射。
   * slot 稳定分配：team 升序（1=CT 2=T）→ teamSlot 升序 → id 升序，
   * 与 watch-hud 名册的分组顺序一致，UI 点击与相机槽位一一对应。
   */
  function buildSample(snap) {
    const list = [...(snap.players || [])].sort((a, b) =>
      (a.team - b.team) || (a.teamSlot - b.teamSlot) || (a.id - b.id));
    players = list;
    const n = list.length;

    const x = new Float32Array(n);
    const y = new Float32Array(n);
    const z = new Float32Array(n);
    const yaw = new Float32Array(n);
    const pitch = new Float32Array(n);
    const duck = new Float32Array(n);
    const zoom = new Uint8Array(n);  // 快照暂无开镜档位，默认 0（无镜，FOV 90）

    slotOfId.clear();
    idOfSlot.clear();
    alive.clear();

    list.forEach((p, i) => {
      const pos = p.pos || [0, 0, 0];
      const view = p.view || [0, 0];   // [pitch, yaw]
      x[i] = pos[0];
      y[i] = pos[1];
      z[i] = pos[2];
      pitch[i] = view[0] ?? 0;
      yaw[i] = view[1] ?? 0;
      duck[i] = p.duck ?? 0;
      zoom[i] = 0;
      slotOfId.set(p.id, i);
      idOfSlot.set(i, p.id);
      if (p.alive) alive.add(p.id);
    });

    camera.numPlayers = n;
    return { x, y, z, yaw, pitch, duck, zoom };
  }

  /** 存活玩家过滤：cyclePlayer 的 accept 回调（参数是 slot）。 */
  const acceptAlive = (slot) => alive.has(idOfSlot.get(slot));

  /**
   * 节拍回调（main.js 的 feed 里调用）：构建 sample → 喂相机 →
   * 若当前观测目标已阵亡，自动切到下一个存活玩家（先同阵营再敌方，
   * 由 cyclePlayer 顺序遍历保证；无存活则保持原视角）。
   */
  function feed(snap) {
    const sample = buildSample(snap);

    const followed = camera.getFollowedSlot();
    if (followed >= 0) {
      const id = idOfSlot.get(followed);
      if (id != null && !alive.has(id)) {
        camera.cyclePlayer(1, acceptAlive);
      }
    }

    camera.latestSample = sample;
    return sample;
  }

  /** 第一人称跟随指定玩家；不存在返回 false。 */
  function followPlayer(id) {
    const s = slotOfId.get(id);
    if (s == null) return false;
    camera.follow(s);
    return true;
  }

  /** 第三人称观战指定玩家；不存在返回 false。 */
  function spectatePlayer(id) {
    const s = slotOfId.get(id);
    if (s == null) return false;
    camera.spectate(s);
    return true;
  }

  function setFree() {
    camera.setFree();
  }

  /** 循环：FREE → FIRST（第一个存活）→ SPECTATE（同一人）→ FREE。返回新模式 kind。 */
  function cycleMode() {
    const kind = camera.getMode().kind;
    if (kind === 'free') {
      camera.cyclePlayer(1, acceptAlive);
    } else if (kind === 'first') {
      camera.spectate(camera.getFollowedSlot());
    } else {
      camera.setFree();
    }
    return camera.getMode().kind;
  }

  /** 当前跟随玩家名（free 返回 null）。 */
  function followedName() {
    const s = camera.getFollowedSlot();
    if (s < 0) return null;
    const id = idOfSlot.get(s);
    const p = players.find((p) => p.id === id);
    return p ? (p.name || `PLAYER ${id}`) : null;
  }

  /**
   * 当前「第一人称视角占用」的玩家 id：仅 first 模式返回该玩家 id，
   * 其余模式返回 null。entity-renderer 用它隐藏自己的模型，
   * 避免相机贴在模型内壁上整屏被挡（spectate 第三人称要看到模型，不隐藏）。
   */
  function followedId() {
    const mode = camera.getMode();
    if (mode.kind !== 'first') return null;
    return idOfSlot.get(mode.slot) ?? null;
  }

  return {
    feed,
    followPlayer,
    spectatePlayer,
    setFree,
    cycleMode,
    followedName,
    followedId,
    listPlayers: () => players,
    isAlive: (id) => alive.has(id),
    get camera() { return camera; },
  };
}
