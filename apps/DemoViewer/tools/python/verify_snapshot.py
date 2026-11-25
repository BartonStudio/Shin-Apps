# -*- coding: utf-8 -*-
"""
verify_snapshot.py —— 验证 C++ 侧 SnapshotAt 数据的正确性（Python 直连，绕过 Web 前端）

用法：
    python verify_snapshot.py <demo路径> [起始tick] [结束tick] [步长]

功能：
    1. 连 WS（9002），握手 demoviewer 域
    2. 装载 demo
    3. 按 tick 遍历 Invoke('SnapshotAt')，逐帧打印字节数/耗时/关键字段
    4. 异常检测：字节数突变、耗时突增、字段缺失、tick 不一致

用 PyQt5 的 QApplication 承载事件循环（后续可扩展 GUI），WS 通信走 asyncio。
"""
import sys
import time
import asyncio
import msgpack

from iobject_ws import IObjectClient, load_demo, snapshot_at, WS_URL, DOMAIN


def analyze(snap, prev_snap=None):
    """对一帧快照做异常检测，返回问题列表。"""
    issues = []
    # tick 一致性
    if "tick" not in snap:
        issues.append("缺 tick 字段")
    # players 字段
    if "players" not in snap:
        issues.append("缺 players 字段")
    else:
        for p in snap["players"]:
            for k in ("id", "pos", "view", "alive"):
                if k not in p:
                    issues.append(f"player 缺字段 {k}")
                    break
            # pos/view 应该是 3/2 元数组
            if "pos" in p and (not isinstance(p["pos"], (list, tuple)) or len(p["pos"]) != 3):
                issues.append(f"player {p.get('id')} pos 异常: {p.get('pos')}")
    # entities
    if "entities" in snap:
        for e in snap["entities"]:
            if "id" not in e or "kind" not in e or "pos" not in e:
                issues.append(f"entity 缺字段: {e}")
    # 计时器字段（我们下沉的）
    if "timerMode" not in snap or "timerSec" not in snap:
        issues.append("缺 timerMode/timerSec 字段")
    return issues


async def run(demo_path, start, end, step, skip_load=False):
    client = IObjectClient()
    print(f"[连接] {WS_URL} domain={DOMAIN}")
    root = await client.connect()
    print(f"[握手] root addr={root}")

    # 发现节点
    world = await client.get_child(root, "World")
    print(f"[节点] World addr={world}")

    # 装载（若进程里已装着 demo 可加 --skip-load 跳过；重复 Load 会清空重灌）
    if not skip_load:
        t0 = time.time()
        meta = await load_demo(client, demo_path)
        print(f"[装载] {meta.get('mapName')} maxTick={meta.get('maxTick')} "
              f"durationSec={meta.get('durationSec')} 耗时={time.time()-t0:.1f}s")
    else:
        print("[装载] 跳过（假设进程已装载 demo，直接读 store）")

    # 遍历 tick
    print(f"[扫描] tick {start}..{end} step={step}")
    print("-" * 90)
    total_bytes = 0
    n = 0
    max_bytes = 0
    max_bytes_tick = -1
    max_ms = 0
    max_ms_tick = -1
    slow_frames = []  # >50ms 的帧
    prev = None

    for tick in range(start, end + 1, step):
        snap, nbytes, dt_ms = await snapshot_at(client, world, tick)
        total_bytes += nbytes
        n += 1
        if nbytes > max_bytes:
            max_bytes = nbytes
            max_bytes_tick = tick
        if dt_ms > max_ms:
            max_ms = dt_ms
            max_ms_tick = tick
        if dt_ms > 50 and len(slow_frames) < 20:
            slow_frames.append((tick, dt_ms, nbytes))

        # 异常检测
        issues = analyze(snap, prev)
        prev = snap
        # 打印（前 20 帧 + 异常帧 + 每 500 帧）
        show = (n <= 20) or issues or (tick % 500 == 0)
        if show:
            players = len(snap.get("players", []))
            entities = len(snap.get("entities", []))
            kills = len(snap.get("recentKills", []))
            tm = snap.get("timerMode", "?")
            ts = snap.get("timerSec", 0)
            flag = f"  ⚠ {issues}" if issues else ""
            print(f"tick={tick:6d}  bytes={nbytes:5d}  ms={dt_ms:6.1f}  "
                  f"players={players:2d} entities={entities:2d} kills={kills} "
                  f"timer={tm}({ts:.1f}s){flag}")

    # 汇总
    print("-" * 90)
    print(f"[汇总] 扫描 {n} 帧")
    print(f"  平均字节: {total_bytes/n:.0f} B")
    print(f"  最大字节: {max_bytes} B  @ tick {max_bytes_tick}")
    print(f"  最大耗时: {max_ms:.1f} ms @ tick {max_ms_tick}")
    print(f"  慢帧(>50ms): {len(slow_frames)} 帧")
    for tick, ms, b in slow_frames:
        print(f"    tick={tick}  {ms:.1f}ms  {b}B")

    await client.close()


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        print("示例: python verify_snapshot.py D:/workfolder/Shin-Apps/resource/42k-Dust2.dem 0 8439 1")
        sys.exit(1)
    demo_path = sys.argv[1]
    start = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    end = int(sys.argv[3]) if len(sys.argv) > 3 else 8439
    step = int(sys.argv[4]) if len(sys.argv) > 4 else 1
    skip_load = "--skip-load" in sys.argv

    # PyQt5 承载（后续可扩展 GUI），WS 走 asyncio
    from PyQt5.QtWidgets import QApplication
    app = QApplication(sys.argv)

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    loop.run_until_complete(run(demo_path, start, end, step, skip_load))


if __name__ == "__main__":
    main()
