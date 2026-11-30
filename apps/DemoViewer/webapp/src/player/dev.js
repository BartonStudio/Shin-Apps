// =============================================================================
// player/dev.js —— 开发调试入口（仅 dev 构建挂载）
//
// 控制台调用：
//   __playerDev.open()                打开 3D 视口（空场景，可操作相机）
//   __playerDev.loadMap('de_mirage')  加载地图（v1 分类管线 + CS2 环境）
//   __playerDev.loadCs2Map('de_nuke') 加载地图（CS2 完整渲染管线）
// 生产播放流程走 main.js → player/world.js；本文件只做调试包装。
// =============================================================================
import { openWorld, worldApi } from './world.js';
import { decode, encode } from '@msgpack/msgpack';
import { getClient } from '../iobject.js';
import { openPlaybackFeed } from '../playback-feed.js';

let useCs2Environment = true; // 原版默认：桌面 GPU 走 CS2 模式（环境接管）
let world = null;

export function installPlayerDev() {
  window.__playerDev = {
    open() {
      world ??= openWorld();
      return world.player;
    },

    /** v1 分类管线（collision GLB → worker 着色），环境优先 CS2 manifest */
    async loadMap(name = 'de_mirage') {
      world ??= openWorld();
      return world.load(name, { engine: 'v1', cs2Environment: useCs2Environment });
    },

    /** CS2 完整管线：几何 chunk + BCn 纹理 + 烘焙光照 + 探针 + 天空 + PVS + LUT */
    async loadCs2Map(name = 'de_mirage') {
      world ??= openWorld();
      const info = await world.load(name, { engine: 'cs2' });
      window.__cs2 = world.cs2; // 调试
      return info;
    },

    /** 调自由视角旋转灵敏度（1.0 = 原版默认） */
    setSensitivity(x = 1) {
      if (!world) return '视口未打开';
      world.player.camera.controls.rotateSpeed = x;
      return `rotateSpeed = ${x}`;
    },

    /** CS2 门/可动物体时间线（M2 demo 回放调用）：records = demo 物体轨迹 */
    cs2UpdateObjects(records, tick) {
      const cs2 = world?.cs2;
      if (!cs2) return 'CS2 地图未加载';
      cs2.updateObjects(records, tick);
      return `objects @tick ${tick}`;
    },

    /** CS2 环境开关（true = manifest 接管雾/天空/曝光；false = 分类表环境） */
    useCs2Env(v = true) {
      useCs2Environment = v;
      return `useCs2Environment = ${v}（下次 loadMap 生效）`;
    },

    /** 按指定 tick 拉一次快照（默认 30000，不经播放流） */
    async snapshot(tick = 30000) {
      const w = await getClient().root.getChildItem('World');
      return decode(await w.invoke('SnapshotAt', encode(Number(tick) >>> 0)));
    },

    /**
     * P1 数据流验证：打开 feed → seek 起点并播放 ms 毫秒 → 返回回调统计。
     * window.__feedSnaps 保留最近 3 帧快照供检查。
     */
    async feedTest(ms = 2000) {
      const d = window.__playerDev;
      const snaps = [];
      const { close, control } = await openPlaybackFeed((snap, state) => {
        snaps.push({ tick: snap.tick, n: snap.players.length, playing: state.playing });
        window.__feedSnaps = snaps.slice(-3);
      });
      try {
        control.seek(30000);
        control.play();
        await new Promise((r) => setTimeout(r, ms));
      } finally {
        control.pause();
        close();
      }
      const last = await d.snapshot();
      return JSON.stringify({
        callbacks: snaps.length,
        distinctTicks: new Set(snaps.map((s) => s.tick)).size,
        first: snaps[0],
        last,
        lastPlayer0: last.players[0]
          ? { name: last.players[0].name, pos: last.players[0].pos, alive: last.players[0].alive, weapon: last.players[0].weapon }
          : null,
      });
    },

    get instance() {
      return worldApi.player; // 永远指向 world.js 单例（main.js 与本模块共用）
    },
    get world() {
      return worldApi; // 与 main.js 的 world 引用同源
    },
  };
}
