# -*- coding: utf-8 -*-
"""
iobject_ws.py —— IObject WebSocket 客户端（Python 直连 C++ 侧，绕过 Web 前端）

复刻 iobject-js client.ts 的协议：
  - 二进制 MessagePack 帧
  - 请求帧 {id, op, addr?, childId?, channel?, method?, args?, domain?}
  - 响应帧 {id, ok, ...} 或 {id, ok:false, error:{code,message}}
  - args / data / result 均为 msgpack bin（二级编码）

协议参考：third_party/IObject/src/RuntimeBridgeProtocol.cpp
"""
import asyncio
import msgpack

DOMAIN = "demoviewer"
WS_URL = "ws://127.0.0.1:9002"
# websockets 默认 max_size=1MB，World.grenadePaths 是整场投掷物轨迹（实测 ~3.5MB），
# 会触发 1009 message-too-big 被客户端断连。提到 16MB 留足余量。
WS_MAX_SIZE = 16 * 1024 * 1024


class IObjectClient:
    def __init__(self, url=WS_URL, domain=DOMAIN, on_event=None):
        self.url = url
        self.domain = domain
        self._ws = None
        self._next_id = 1
        self._pending = {}  # id -> asyncio.Future
        # 事件回调（on_event(event_dict)），在 asyncio 读取循环线程里被调用。
        # event_dict = {event, subscription, addr, channel?, data?}
        self._on_event = on_event
        # subscription id -> 事件类型（供调试面板显示订阅关系）
        self._subs = {}  # subscription -> (addr, type)

    async def connect(self):
        import websockets
        self._ws = await websockets.connect(self.url, max_size=WS_MAX_SIZE)
        # 后台读取循环：分发响应帧到 pending future / 事件帧到 on_event
        asyncio.ensure_future(self._read_loop())
        # 握手 Connect
        res = await self._request("Connect", domain=self.domain)
        self.root_addr = res["root"]
        return self.root_addr

    async def _read_loop(self):
        try:
            async for raw in self._ws:
                frame = msgpack.unpackb(raw, raw=False)
                if "id" in frame:
                    fut = self._pending.pop(frame["id"], None)
                    if fut and not fut.done():
                        fut.set_result(frame)
                elif "event" in frame:
                    # 事件帧（服务端主动推送，无 id）
                    if self._on_event:
                        try:
                            self._on_event(frame)
                        except Exception:
                            pass
        except Exception:
            pass

    async def _request(self, op, **fields):
        rid = self._next_id
        self._next_id += 1
        frame = {"id": rid, "op": op, **fields}
        fut = asyncio.get_event_loop().create_future()
        self._pending[rid] = fut
        await self._ws.send(msgpack.packb(frame))
        # 超时兜底：断线时响应永不返回，避免挂死（由上层重连恢复）
        res = await asyncio.wait_for(fut, timeout=15)
        if res.get("ok") is not True:
            err = res.get("error", {})
            raise RuntimeError(f"{op} 失败: {err.get('code')} {err.get('message')}")
        return res

    async def get_child(self, addr, child_id):
        res = await self._request("GetChildItem", addr=addr, childId=child_id)
        return res["addr"]

    async def get_children(self, addr):
        """返回 [{name, addr}, ...]，按 name 排序（协议不保证顺序）。"""
        res = await self._request("GetChildren", addr=addr)
        children = res.get("children", [])
        children.sort(key=lambda c: c.get("name", ""))
        return children

    async def read_data(self, addr, channel):
        res = await self._request("ReadData", addr=addr, channel=channel)
        return res["data"]

    async def write_data(self, addr, channel, data_bytes):
        res = await self._request("WriteData", addr=addr, channel=channel, data=data_bytes)
        return True

    async def invoke(self, addr, method, args_bytes=b""):
        res = await self._request("Invoke", addr=addr, method=method, args=args_bytes)
        return res["result"]

    async def subscribe(self, addr, event_type):
        """订阅事件，返回 subscription id。"""
        res = await self._request("SubscribeEvent", addr=addr, type=event_type)
        sub = res["subscription"]
        self._subs[sub] = (addr, event_type)
        return sub

    async def cancel(self, subscription):
        await self._request("CancelEvent", subscription=subscription)
        self._subs.pop(subscription, None)

    def subscriptions(self):
        """返回当前订阅 {subscription: (addr, type)} 快照。"""
        return dict(self._subs)

    async def close(self):
        if self._ws:
            await self._ws.close()


async def read_meta_loop(client, loader_addr, status_emit=None):
    """等待 ShinPlayer 装载完成，然后返回 meta。

    demo 由 C++ 侧（ShinPlayer）手动装载，这里只被动等待。以 progress.done
    （解析 stage=Done，store 填充完毕）为权威信号——meta.maxTick 可能在
    填充完成前就已写入，只看它会拉到空快照。
    """
    while True:
        raw = await client.read_data(loader_addr, "progress")
        progress = msgpack.unpackb(raw, raw=False)
        if progress.get("done") and progress.get("maxTick"):
            meta = msgpack.unpackb(await client.read_data(loader_addr, "meta"), raw=False)
            if status_emit:
                status_emit(f"检测到已装载 demo: {progress.get('mapName')} maxTick={progress.get('maxTick')}")
            return meta
        if progress.get("failed"):
            if status_emit:
                status_emit(f"装载失败: {progress.get('lastError')}")
        elif status_emit:
            step = progress.get("step")
            detail = f" step={step}" if step else ""
            status_emit(f"等待 ShinPlayer 装载 demo ...（stage={progress.get('stage')}{detail}）")
        await asyncio.sleep(0.5)


async def load_demo(client, demo_path):
    """装载 demo：Invoke Loader 'Load' → 轮询 progress 到 done。返回 meta dict。"""
    loader = await client.get_child(client.root_addr, "Loader")
    # Load 的 args = msgpack 编码的字符串 path
    await client.invoke(loader, "Load", msgpack.packb(demo_path))
    while True:
        progress = msgpack.unpackb(await client.read_data(loader, "progress"), raw=False)
        if progress.get("done"):
            break
        if progress.get("failed"):
            raise RuntimeError(f"装载失败: {progress.get('lastError')}")
        await asyncio.sleep(0.2)
    meta = msgpack.unpackb(await client.read_data(loader, "meta"), raw=False)
    return meta


async def snapshot_at(client, world_addr, tick):
    """拉指定 tick 的全量快照，返回 (快照 dict, 字节数)。"""
    args = msgpack.packb(tick)  # uint32
    t0 = asyncio.get_event_loop().time()
    result = await client.invoke(world_addr, "SnapshotAt", args)
    dt_ms = (asyncio.get_event_loop().time() - t0) * 1000
    snap = msgpack.unpackb(result, raw=False)
    return snap, len(result), dt_ms


async def describe(client, addr):
    """读对象的自描述通道，返回 {"channels": [...], "methods": [...]}。

    对象通过 __channel__ / __method__ 声明想公开的通道/方法（name + desc，人读），
    未声明的对象返回空列表。见 platform/host/Introspection.hpp。
    """
    out = {}
    for key, channel in (("channels", "__channel__"), ("methods", "__method__")):
        try:
            raw = await client.read_data(addr, channel)
            arr = msgpack.unpackb(raw, raw=False) if raw else []
            out[key] = arr if isinstance(arr, list) else []
        except Exception:
            out[key] = []
    return out


async def snapshots(client, world_addr, start_tick, count):
    """批量拉连续帧快照，返回 ([快照 dict], 字节数, 耗时 ms)。

    count 上限 256（native 的 WorldState::kMaxBatchSnapshots），
    每项结构与 snapshot_at 相同。前端播放缓冲走的就是这个接口。
    """
    args = msgpack.packb({"startTick": start_tick, "count": count})
    t0 = asyncio.get_event_loop().time()
    result = await client.invoke(world_addr, "Snapshots", args)
    dt_ms = (asyncio.get_event_loop().time() - t0) * 1000
    snaps = msgpack.unpackb(result, raw=False)
    return snaps, len(result), dt_ms


async def get_audio(client):
    """拿到域根下的 Audio 节点（native 的 Windows 音效播放模块）。"""
    return await client.get_child(client.root_addr, "Audio")


async def play_audio(client, path):
    """从头重新播放 resource 目录下的 mp3；路径白名单由 native 侧校验。"""
    audio = await get_audio(client)
    await client.invoke(audio, "Play", msgpack.packb(path))


async def pause_audio(client):
    """暂停当前播放；仅 playing 状态可用，否则抛 RuntimeError。"""
    audio = await get_audio(client)
    await client.invoke(audio, "Pause")


async def resume_audio(client):
    """从暂停处继续；仅 paused 状态可用，未暂停时抛 RuntimeError 且不会开始播放。"""
    audio = await get_audio(client)
    await client.invoke(audio, "Resume")


async def stop_audio(client):
    """停止当前音效。"""
    audio = await get_audio(client)
    await client.invoke(audio, "Stop")


async def set_audio_volume(client, volume):
    """设置音量，volume 为 0..100 整数。"""
    audio = await get_audio(client)
    await client.invoke(audio, "SetVolume", msgpack.packb(int(volume)))


async def audio_status(client):
    """读取播放状态。

    返回 {mode, lengthMs, positionMs, volume, file, lastError}。
    mode 为单个状态字符串：idle/playing/paused/stopped/not ready。
    lengthMs/positionMs 为毫秒；进度请自行按 positionMs/lengthMs 计算。
    MCI 无进度事件，需要轮询。
    """
    audio = await get_audio(client)
    return msgpack.unpackb(await client.read_data(audio, "status"), raw=False)
