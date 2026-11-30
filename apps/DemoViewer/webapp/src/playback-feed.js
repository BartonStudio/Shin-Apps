// =============================================================================
// playback-feed.js —— 播放数据流（前端本地时钟驱动）
//
// 数据流（本地时钟版）：
//   游标权威在前端：本地维护 currentTick / playing / speed，每帧 RAF 按
//   锚点 + performance.now() 推进 tick（时钟对齐，与 native 原 AdvanceAt 同款），
//   并按当前 tick 向 native 拉全量世界快照：
//     World Invoke("SnapshotAt", msgpack(tick)) → 该 tick 全量快照 → onUpdate
//   为减少 IO，另走批量预取：
//     World Invoke("Snapshots", msgpack({startTick, count})) → 连续帧数组 → 本地缓存；
//   播放时优先查缓存，未命中才拉单帧。seek 清空缓存。
//
//   native 退化为「tick → 快照」的纯只读数据源，不再推游标节拍。
//   倍速 / 暂停 / seek 全部收敛为「改本地变量」，零 round-trip（除拉帧）。
//
// 背压：单帧拉取与旧版 state 节拍同一套「单飞 + 最新值覆盖」；批量预取
//   独立串行（prefetching 标志），两者最多各一个在途，避免重复请求风暴。
//
// 用法：
//   const feed = await openPlaybackFeed((snap, state) => { render(snap); }, { maxTick });
//   feed.control.play() / pause() / seek(tick) / setSpeed(x) / getState()
//   feed.close();
// =============================================================================

import { decode, encode } from '@msgpack/msgpack';
import { getClient } from './iobject.js';

const TICKRATE = 64;   // 与 demo 解析一致（解析器当前固定 64）

// 批量预取：一次拉 1 秒（64 帧）。缓存消耗到阈值时补下一批，
// 缓存未命中（seek / 首帧 / 预取失败）才走单帧 SnapshotAt。
const PREFETCH_COUNT = 64;
const PREFETCH_THRESHOLD = 16;

/**
 * 打开播放数据流（前端本地时钟）。
 *
 * @param {(snap: object, state: object) => void} onUpdate
 *   snap = World SnapshotAt(tick) 载荷：
 *     { tick, maxTick, round, score, players:[…], entities:[…], recentKills:[…] }
 *   state = 本地构造的播放状态：{ playing, speed, currentTick }
 * @param {{ maxTick?: number }} [options] maxTick 由 loadDemoSession 的 meta 提供，
 *   供进度条 / seek 提前 clamp；缺失时用第一帧 snapshot.maxTick 兜底。
 * @returns {Promise<{ close(): void, control: object }>}
 */
export async function openPlaybackFeed(onUpdate, options = {}) {
  const client = getClient();
  if (!client) throw Error('IObject 未连接');
  const world = await client.root.getChildItem('World');

  // ---- 本地播放时钟（游标权威在前端）----
  let currentTick = 0;
  let maxTick = options.maxTick || 0;
  let playing = false;
  let speed = 1;
  let anchorTick = 0;
  let anchorTime = performance.now();

  // 拉取背压：单飞 + 最新值覆盖
  let pulling = false;
  let pendingTick = null;
  let lastTick = -1;   // 最近一次已请求的 tick（去重，避免重复拉同帧）

  // 批量预取：本地快照缓存（tick → snap），只保留连续区间内未消费的帧。
  const snapCache = new Map();
  let prefetching = false;

  const clamp = (t) => Math.max(0, Math.min(maxTick || t, t));

  function reanchor() {
    anchorTick = currentTick;
    anchorTime = performance.now();
  }

  // [diag] 卡滞检测状态：stallSince = 本轮停滞起始帧；lastGapWarn 节流 gap 日志
  let stallSince = 0;
  let lastGapWarn = 0;
  let lastFrameNow = 0;

  /** 按真实时钟把游标拨到「此刻应在的位置」（锚点 + performance.now，时钟对齐）。 */
  function advanceAt(now) {
    if (!playing) return;
    // [diag] 真实帧间隔（修正：之前误用锚点年龄，播放久了恒 >200ms 全是误报）
    const frameGap = lastFrameNow ? now - lastFrameNow : 0;
    lastFrameNow = now;
    if (frameGap > 200 && now - lastGapWarn > 1000) {
      lastGapWarn = now;
      console.warn('[feed][diag] RAF 帧间隔过大', Math.round(frameGap) + 'ms');
    }
    const dtSec = (now - anchorTime) / 1000;
    const target = anchorTick + dtSec * TICKRATE * speed;
    if (target <= currentTick) {
      // [diag] 正常情况这里只短暂成立（还没走到下一个 tick）。持续 >500ms =
      // 锚点轨迹追不上 currentTick（数学上不应发生）→ 打印完整状态 + 自愈。
      if (!stallSince) {
        stallSince = now;
      } else if (now - stallSince > 500) {
        stallSince = 0;
        console.error('[feed][diag] 锚点停滞（target 追不上 currentTick），状态:', {
          currentTick: Math.round(currentTick * 10) / 10,
          anchorTick,
          anchorTarget: Math.round(target * 10) / 10,
          lagTicks: Math.round((currentTick - target) * 10) / 10,
          anchorAgeMs: Math.round(dtSec * 1000),
          speed, maxTick, pulling, lastTick,
        });
        reanchor();   // 自愈：锚点重置到当前 currentTick，轨迹恢复推进
      }
      return;
    }
    stallSince = 0;
    if (maxTick > 0 && target >= maxTick) {
      currentTick = maxTick;
      playing = false;                       // 播完自动停
      return;
    }
    currentTick = target;
  }

  /** 交付一帧给渲染层，并在缓存见底时异步补一批。 */
  function deliver(snap, t) {
    if (!maxTick && snap.maxTick) maxTick = snap.maxTick;
    onUpdate(snap, { playing, speed, currentTick: t });
    if (snapCache.size <= PREFETCH_THRESHOLD && !prefetching) {
      prefetch(Math.floor(t) + 1);           // 不 await：预取在后台，不阻塞本帧渲染
    }
  }

  /** 批量预取连续帧进缓存（独立串行，失败静默回退单帧）。 */
  async function prefetch(startTick) {
    if (prefetching) return;
    // clamp 到 maxTick，避免预取尾段超出录像范围（超范围帧数据是空的，纯浪费）。
    const count = maxTick > 0
      ? Math.min(PREFETCH_COUNT, Math.max(0, maxTick - startTick + 1))
      : PREFETCH_COUNT;
    if (count === 0) return;
    prefetching = true;
    try {
      const bytes = await world.invoke('Snapshots', encode({
        startTick: startTick >>> 0,
        count,
      }));
      if (!bytes || !bytes.length) return;
      const snaps = decode(bytes);
      if (!Array.isArray(snaps)) return;
      for (const s of snaps) {
        if (s && Number.isFinite(s.tick)) snapCache.set(s.tick, s);
      }
    } catch (err) {
      // 批量接口不可用（旧 native）或参数异常：静默回退单帧拉取，不影响播放。
      console.warn('[feed] 批量预取失败，回退单帧 SnapshotAt:', err?.message ?? err);
    } finally {
      prefetching = false;
    }
  }

  /** 拉一帧快照并回调；优先走缓存，未命中走单飞 SnapshotAt。 */
  async function pull(tick) {
    const cached = snapCache.get(tick);
    if (cached) {
      snapCache.delete(tick);                // 消费掉，播过的帧不再留
      deliver(cached, tick);
      return;
    }

    pendingTick = tick;
    if (pulling) return;                     // 已有在途拉取：本次合并，等它结束续拉
    pulling = true;
    try {
      while (pendingTick != null) {
        const t = pendingTick;
        pendingTick = null;
        const hit = snapCache.get(t);        // 在途期间预取可能已补齐该帧
        if (hit) {
          snapCache.delete(t);
          deliver(hit, t);
          continue;
        }
        // [diag] 请求 + 解码 + onUpdate 三段分点计时，定位到底哪段慢/超时。
        const t0 = performance.now();
        const bytes = await world.invoke('SnapshotAt', encode(t >>> 0));
        const t1 = performance.now();
        if (t1 - t0 > 100) console.warn('[feed][diag] SnapshotAt 请求慢', { tick: t, ms: Math.round(t1 - t0) });
        // [diag] 空载荷显式检测：decode 空输入会抛难懂的 length 错误，先拦下
        if (!bytes || !bytes.length) {
          console.error('[feed][diag] SnapshotAt 返回空载荷', { tick: t, bytesLen: bytes?.length });
          continue;                          // 续拉 pendingTick（frame 下一帧也会重试）
        }
        const snap = decode(bytes);
        const t2 = performance.now();
        if (t2 - t1 > 100) console.warn('[feed][diag] decode 慢', { tick: t, ms: Math.round(t2 - t1) });
        deliver(snap, t);
        const t3 = performance.now();
        if (t3 - t2 > 100) console.warn('[feed][diag] onUpdate(渲染) 慢', { tick: t, ms: Math.round(t3 - t2) });
      }
    } catch (err) {
      // [diag] 打完整 stack（直接定位抛错行），并强制下一帧重试防止画面冻结。
      console.error('[feed][diag] pull 出错 @tick=' + lastTick + ':', err?.message ?? err, '\n', err?.stack ?? err);
      lastTick = -1;
    } finally {
      pulling = false;
    }
  }

  // ---- 控制接口（HUD 调用，改本地状态，零 round-trip）----
  function play() {
    reanchor();
    playing = true;
    lastTick = -1;                          // 强制拉首帧
    pull(Math.floor(currentTick));
  }
  function pause() {
    playing = false;
  }
  function seek(tick) {
    currentTick = clamp(tick);
    reanchor();
    snapCache.clear();                      // 缓存是连续区间，跳转后全部作废
    lastTick = -1;                          // 强制拉 seek 后的帧（暂停态也能刷新）
    pull(Math.floor(currentTick));
  }
  function setSpeed(x) {
    speed = x;
    reanchor();                             // 改速即改轨迹斜率，重锚防补涨/回退
  }
  function getState() {
    return { playing, speed, currentTick, maxTick };
  }

  // ---- RAF 驱动：推进 tick + 拉当前帧快照 ----
  let running = true;

  function frame(now) {
    if (!running) return;
    if (playing) {
      advanceAt(now);
      const t = Math.floor(currentTick);
      if (t !== lastTick) {
        lastTick = t;
        pull(t);
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  return {
    close: () => { running = false; },
    control: { play, pause, seek, setSpeed, getState },
  };
}
