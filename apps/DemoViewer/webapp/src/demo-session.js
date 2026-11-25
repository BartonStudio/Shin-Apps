// =============================================================================
// demo-session.js —— demo 装载会话（前端 → IObject 对象树）
//
// 对照 native 协议（apps/DemoViewer/native/cs2/DemoLoaderNode.hpp）：
//   Root/Loader   Invoke("Load", path)               开始后台解析（msgpack string）
//                 订阅事件 "progress"                native 主动推送进度（服务端推送，非轮询）
//                   └ 载荷 {stage, step, done, failed}（EventPayloadData 自带字节）
//                 ReadData("progress") → {stage, step, done, failed, lastError, mapName, maxTick, fileSizeBytes}
//                 ReadData("meta")     → {mapName, maxTick, durationSec, fileSizeBytes}
//   Root/Scoreboard ReadData("rows")    → {ct:[{name,kills,deaths,assists,adr,money,alive}], t:[…]}
//                   ReadData("summary") → {ct, t, rounds, total, mapName, maxTick}
//   Root/World    Invoke("InitializePlayers")        解析完成后装配玩家节点
//
// 通道载荷是 C++ 侧 EncodeMsgPack 的 MessagePack，这里用 @msgpack/msgpack 解码。
// =============================================================================
import { decode, encode } from '@msgpack/msgpack';
import { getClient, initIObjectBridge } from './iobject.js';

const LOAD_TIMEOUT_MS = 120_000;

async function node(name) {
  await initIObjectBridge();
  const client = getClient();
  if (!client) throw Error('IObject 未连接');
  return client.root.getChildItem(name);
}

async function readJson(nodeObj, channel) {
  const bytes = await nodeObj.readData(channel);
  return decode(bytes);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 装载一个 demo 并返回真实元信息 + 战绩数据。
 * @param {string} path demo 绝对路径（native 侧读取）
 * @param {(p: {stage:string, mapName:string}) => void} [onProgress]
 * @returns {Promise<{meta: object, rows: object, summary: object}>}
 */
export async function loadDemoSession(path, onProgress) {
  const loader = await node('Loader');

  // 订阅 native 主动推送的 "progress" 事件（EventPayloadData 自带精简载荷
  // {stage, step, done, failed}）。不再轮询 ReadData("progress")。
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  let subscription = null;

  const timeout = setTimeout(() => {
    rejectDone(Error('demo 解析超时'));
  }, LOAD_TIMEOUT_MS);

  try {
    subscription = await loader.subscribe('progress', (event) => {
      if (!event.data) return;
      const progress = decode(event.data);
      onProgress?.(progress);
      if (progress.done) {
        resolveDone(progress);
      } else if (progress.failed) {
        // 精简载荷不带 lastError，异步读一次完整 progress 拿错误详情后 reject。
        readJson(loader, 'progress')
          .then((full) => rejectDone(Error(full.lastError || 'demo 解析失败')))
          .catch(() => rejectDone(Error('demo 解析失败')));
      }
    });

    await loader.invoke('Load', encode(path));
    await done;
  } finally {
    clearTimeout(timeout);
    subscription?.cancel?.();
  }

  // done 与 meta 之间有极小窗口（worker 写 meta / 置 done 的可见性），
  // 读不到 mapName 就短等重试；仍为空则用 summary 兜底。
  let meta = await readJson(loader, 'meta');
  for (let i = 0; i < 10 && !meta.mapName; i++) {
    await sleep(150);
    meta = await readJson(loader, 'meta');
  }

  // 解析完成 → 按装配顺序初始化玩家节点（POV 等消费方需要）
  try {
    const world = await node('World');
    await world.invoke('InitializePlayers', new Uint8Array(0));
  } catch (err) {
    console.warn('[demo] InitializePlayers 失败:', err.message);
  }

  const scoreboard = await node('Scoreboard');
  // final = 末 tick 整场统计（战绩卡片）；summary = 回合比分
  const [rows, summary] = await Promise.all([readJson(scoreboard, 'final'), readJson(scoreboard, 'summary')]);

  if (!meta.mapName && summary?.mapName) {
    meta = { mapName: summary.mapName, maxTick: summary.maxTick, fileSizeBytes: meta.fileSizeBytes, durationSec: summary.maxTick / 64 };
  }
  return { meta, rows, summary };
}
