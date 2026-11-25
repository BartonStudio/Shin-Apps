# -*- coding: utf-8 -*-
"""
text_panel.py —— PyQt 文本面板：实时呈现 demo 基本状态（纯文本，无 3D/图标）

用文本方式实时看数据是否正确，类比文本游戏。数据全部来自 C++ 侧 SnapshotAt 快照，
本脚本本地时钟驱动（模拟前端播放），逐帧拉快照刷新面板。

demo 由 ShinPlayer（C++ 侧）手动装载，本脚本不传路径、不触发 Load：
连接 WS 后读 Loader.meta，检测到已装载即开始拉快照。

展示内容：
  - 顶部：比分、回合号、剩余时间、tick、计时模式、倍速
  - 玩家表：每队每人的 ID/名字/HP/护甲/武器/投掷物(5种计数)/K-D-A/经济
  - 击杀流：最近击杀（攻击者 -> 武器 -> 受害者 + 爆头标记）
  - 底部控制：播放/暂停、倍速循环、进度条拖拽 seek

用法：
  python text_panel.py

依赖：PyQt5, msgpack, websockets（asyncio）
"""
import sys
import time
import math
import asyncio
import threading
import msgpack

from PyQt5.QtWidgets import (
    QApplication, QWidget, QVBoxLayout, QHBoxLayout, QLabel, QPushButton,
    QSlider, QTextEdit, QGridLayout, QGroupBox, QSplitter, QFrame,
    QProgressBar,
)
from PyQt5.QtCore import Qt, QTimer, pyqtSignal, QObject, QRectF, QPointF
from PyQt5.QtGui import QFont, QColor, QTextCursor, QPainter, QPen, QBrush, QPolygonF, QPixmap

# 小地图：Dust2 雷达图路径（仅支持 dust2）
import os
_RADAR_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "webapp", "public", "radar")
RADAR_DUST2 = os.path.normpath(os.path.join(_RADAR_DIR, "de_dust2.png"))
# overview 映射参数（与前端 watch-minimap.js 一致）
MAP_META = {
    "de_dust2": {"posX": -2476, "posY": 3239, "scale": 4.4, "imgW": 1024, "imgH": 1024},
}

from iobject_ws import IObjectClient

TICKRATE = 64


class WSWorker(QObject):
    """后台 asyncio 线程：持有 IObjectClient，接收拉取请求，结果经信号回主线程。

    demo 由 ShinPlayer（C++ 侧）手动装载，本脚本不传路径、不触发 Load，
    连接后仅读 Loader.meta 获取当前已装载 demo 的 maxTick/mapName。
    """
    snapshot_ready = pyqtSignal(dict)
    status = pyqtSignal(str)
    meta_ready = pyqtSignal(dict)

    def __init__(self):
        super().__init__()
        self.client = None
        self.world_addr = None
        self.loader_addr = None
        self._loop = None
        self._thread = None
        self._queue = asyncio.Queue()
        self._ready = False

    def start(self):
        self._thread = threading.Thread(target=self._run_loop, daemon=True)
        self._thread.start()

    def _log(self, msg):
        self.status.emit(msg)

    def _run_loop(self):
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        self._loop.run_until_complete(self._async_setup())

    async def _async_setup(self):
        """外层断线重连循环：连接/装载等待/拉取任一环节断开，5s 后整体重连。"""
        while True:
            try:
                await self._connect_and_serve()
            except Exception as e:
                self._ready = False
                self._log(f"连接断开: {e}，5s 后重连 ...")
                await asyncio.sleep(5)

    async def _connect_and_serve(self):
        self.client = IObjectClient()
        self._log(f"连接 {self.client.url} ...")
        root = await self.client.connect()
        self._log(f"已握手 root={root}")
        self.world_addr = await self.client.get_child(root, "World")
        self.loader_addr = await self.client.get_child(root, "Loader")
        self._log("已连接（World + Loader），等待 ShinPlayer 装载 demo ...")

        # 读 Loader.meta：以 progress.done 为权威信号等待装载完成
        # 注意：传 signal.emit（bound method），signal 对象本身不可直接调用
        from iobject_ws import read_meta_loop
        meta = await read_meta_loop(self.client, self.loader_addr, self.status.emit)
        self.meta_ready.emit(meta)

        self._ready = True
        # 主拉取循环（请求超时 10s，失败抛给外层重连）
        while True:
            tick = await self._queue.get()
            result = await asyncio.wait_for(
                self.client.invoke(self.world_addr, "SnapshotAt", msgpack.packb(tick)),
                timeout=10,
            )
            snap = msgpack.unpackb(result, raw=False)
            self.snapshot_ready.emit(snap)

    def request_tick(self, tick):
        """主线程调用：把 tick 塞进队列（线程安全）。返回是否真正入队。"""
        if self._ready and self._loop:
            self._loop.call_soon_threadsafe(self._queue.put_nowait, tick)
            return True
        return False


class RoundTimeline(QWidget):
    """自绘进度条：轨道 + 已播放段 + 回合起始刻度线（可点击）+ 播放头。

    鼠标在轨道上按下/拖拽 → seek 到对应 tick；点击回合刻度竖线附近 → 跳到该回合起始。
    回合刻度数据由 set_rounds() 注入（来自快照 rounds 字段）。
    """
    seek_requested = pyqtSignal(int)

    def __init__(self):
        super().__init__()
        self.setMinimumHeight(36)
        self.setCursor(Qt.PointingHandCursor)
        self.max_tick = 1
        self.tick = 0
        self.rounds = []          # [(index, startTick), ...]
        self._dragging = False

    def set_range(self, max_tick):
        self.max_tick = max(max_tick, 1)
        self.update()

    def set_tick(self, tick):
        self.tick = tick
        self.update()

    def set_rounds(self, rounds):
        self.rounds = rounds
        self.update()

    # ---- 几何 ----
    def _track_rect(self):
        h = self.height()
        return QRectF(10, h / 2 - 3, self.width() - 20, 6)

    def _tick_to_x(self, tick):
        tr = self._track_rect()
        ratio = tick / self.max_tick if self.max_tick else 0
        return tr.left() + ratio * tr.width()

    def _x_to_tick(self, x):
        tr = self._track_rect()
        ratio = (x - tr.left()) / tr.width() if tr.width() else 0
        ratio = max(0.0, min(1.0, ratio))
        return int(ratio * self.max_tick)

    # ---- 绘制 ----
    def paintEvent(self, _e):
        p = QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        tr = self._track_rect()

        # 轨道底
        p.setPen(Qt.NoPen)
        p.setBrush(QColor("#3a3f44"))
        p.drawRoundedRect(tr, 3, 3)

        # 已播放段
        play_x = self._tick_to_x(self.tick)
        if play_x > tr.left():
            played = QRectF(tr.left(), tr.top(), play_x - tr.left(), tr.height())
            p.setBrush(QColor("#e0a526"))
            p.drawRoundedRect(played, 3, 3)

        # 回合起始刻度线
        p.setPen(QPen(QColor("#8ab4f8"), 2))
        for idx, start_tick in self.rounds:
            x = self._tick_to_x(start_tick)
            p.drawLine(QPointF(x, tr.top() - 4), QPointF(x, tr.bottom() + 4))

        # 播放头（三角）
        head_x = self._tick_to_x(self.tick)
        tri = QPolygonF([
            QPointF(head_x - 6, tr.bottom() + 5),
            QPointF(head_x + 6, tr.bottom() + 5),
            QPointF(head_x, tr.bottom() + 14),
        ])
        p.setPen(Qt.NoPen)
        p.setBrush(QColor("#ffffff"))
        p.drawPolygon(tri)

        # 回合刻度标签（ROUND n，绘制在刻度线上方，紧凑）
        p.setPen(QColor("#8ab4f8"))
        f = QFont("Consolas", 7)
        p.setFont(f)
        for idx, start_tick in self.rounds:
            x = self._tick_to_x(start_tick)
            p.drawText(QRectF(x - 24, tr.top() - 18, 48, 12),
                       Qt.AlignHCenter | Qt.AlignVCenter, f"R{idx + 1}")

        p.end()

    # ---- 交互 ----
    def mousePressEvent(self, e):
        if e.button() == Qt.LeftButton:
            self._dragging = True
            self._seek_to_x(e.x())

    def mouseMoveEvent(self, e):
        if self._dragging:
            self._seek_to_x(e.x())

    def mouseReleaseEvent(self, e):
        if e.button() == Qt.LeftButton:
            self._dragging = False

    def _seek_to_x(self, x):
        tick = self._x_to_tick(x)
        # 若靠近某个回合刻度（±6px），吸附到该回合起始
        for _idx, start_tick in self.rounds:
            sx = self._tick_to_x(start_tick)
            if abs(sx - x) <= 6:
                tick = start_tick
                break
        self.seek_requested.emit(tick)


class MiniMap(QWidget):
    """小地图：铺 Dust2 雷达图，画玩家点（T 橙 / CT 蓝 / 死亡灰）+ 实体标记。

    仅支持 de_dust2；坐标映射与前端 watch-minimap.js 的 HLTV overview 约定一致：
      nx = (x - posX) / (imgW * scale)
      ny = (posY - y) / (imgH * scale)
    """
    TEAM_FILL = {1: "#6db3f2", 2: "#e0a526"}
    DEAD_FILL = "#8a8f96"
    # 投掷物子类型（grenade.sub = GrenadeKind）：0 HE 1 Flash 2 Smoke 3 Molotov 4 Decoy
    # 颜色与前端 entity-renderer.js 的 GRENADE_COLORS 一致。
    GRENADE_COLOR = {
        0: "#cc4433",  # HE 高爆：红
        1: "#f0f0c0",  # Flash 闪光：黄白
        2: "#bfd8c8",  # Smoke 烟雾：灰绿
        3: "#e08030",  # Molotov 燃烧：橙
        4: "#8a8a8a",  # Decoy 诱饵：灰
    }
    GRENADE_NAME = {0: "HE", 1: "Flash", 2: "Smoke", 3: "Molotov", 4: "Decoy"}

    def __init__(self):
        super().__init__()
        # 固定正方形尺寸：雷达图 1:1，widget 也 1:1，铺满即等比、无黑边不拉伸
        self.setFixedSize(420, 420)
        self._pixmap = None
        self._players = []
        self._entities = []
        self.map_name = "de_dust2"
        if os.path.exists(RADAR_DUST2):
            self._pixmap = QPixmap(RADAR_DUST2)
        self._meta = MAP_META.get(self.map_name)

    def update_snapshot(self, snap):
        self._players = snap.get("players", [])
        self._entities = snap.get("entities", [])
        self.update()

    def _world_to_canvas(self, x, y, w, h):
        m = self._meta
        if not m:
            return None
        nx = (x - m["posX"]) / (m["imgW"] * m["scale"])
        ny = (m["posY"] - y) / (m["imgH"] * m["scale"])
        if not (-0.03 <= nx <= 1.03 and -0.03 <= ny <= 1.03):
            return None
        return nx * w, ny * h

    def paintEvent(self, _e):
        p = QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        w, h = self.width(), self.height()
        # 背景：雷达图直接铺满固定正方形 widget（widget 与图同为 1:1，等比不拉伸）
        if self._pixmap and not self._pixmap.isNull():
            p.drawPixmap(self.rect(), self._pixmap)
        else:
            p.fillRect(self.rect(), QColor("#2a2d30"))

        if not self._meta:
            p.setPen(QColor("#888888"))
            p.drawText(self.rect(), Qt.AlignCenter, "无地图数据")
            p.end()
            return

        # 投掷物标记（画在最底）：按 grenade.sub 用不同图标区分五类道具
        for e in self._entities:
            kind = e.get("kind")
            if kind != 2:  # 只画投掷物，C4 单独在玩家点之后画（顶层）
                continue
            pos = e.get("pos")
            if not pos or len(pos) < 2:
                continue
            sub = e.get("grenade", {}).get("sub", 0)
            color = self.GRENADE_COLOR.get(sub, "#ff6b6b")
            pt = self._world_to_canvas(pos[0], pos[1], w, h)
            if not pt:
                continue
            cx, cy = pt
            p.setPen(QPen(QColor(20, 20, 20, 180), 1.2))
            p.setBrush(QColor(color))
            if sub == 0:  # HE 高爆：实心圆
                p.drawEllipse(QPointF(cx, cy), 5, 5)
            elif sub == 1:  # Flash 闪光：四角星
                star = QPolygonF()
                for i in range(8):
                    ang = math.pi / 2 * i - math.pi / 2
                    r = 8 if i % 2 == 0 else 3.5
                    star.append(QPointF(cx + r * math.cos(ang), cy + r * math.sin(ang)))
                p.drawPolygon(star)
            elif sub == 2:  # Smoke 烟雾：圆环（空心）
                p.setBrush(Qt.NoBrush)
                p.setPen(QPen(QColor(color), 2.5))
                p.drawEllipse(QPointF(cx, cy), 6, 6)
            elif sub == 3:  # Molotov 燃烧：火焰三角
                flame = QPolygonF([
                    QPointF(cx, cy - 7), QPointF(cx - 5, cy + 3),
                    QPointF(cx - 2, cy + 3), QPointF(cx, cy + 6),
                    QPointF(cx + 2, cy + 3), QPointF(cx + 5, cy + 3),
                ])
                p.drawPolygon(flame)
            else:  # Decoy 诱饵：方形
                p.drawRect(int(cx - 5), int(cy - 5), 10, 10)

        # 玩家点
        for pl in self._players:
            pos = pl.get("pos")
            if not pos or len(pos) < 2:
                continue
            pt = self._world_to_canvas(pos[0], pos[1], w, h)
            if not pt:
                continue
            cx, cy = pt
            alive = pl.get("alive", False) and pl.get("health", 0) > 0
            color = (self.TEAM_FILL.get(pl.get("team"), self.DEAD_FILL)
                     if alive else self.DEAD_FILL)
            r = 7
            p.setPen(QPen(QColor(20, 20, 20, 200), 2))
            p.setBrush(QColor(color))
            p.drawEllipse(QPointF(cx, cy), r, r)
            # ID 标在点中央
            p.setPen(QColor("#ffffff"))
            f = QFont("Consolas", 7, QFont.Bold)
            p.setFont(f)
            p.drawText(QRectF(cx - r, cy - r, 2 * r, 2 * r),
                       Qt.AlignCenter, str(pl.get("id", "?")))

        # C4 标记（画在玩家点之后 = 顶层）：黄色菱形 + 深色描边，
        # 尺寸比玩家点小（r=5），叠在携带者身上时菱形居中、玩家圆环仍可见。
        for e in self._entities:
            kind = e.get("kind")
            if kind != 3:  # 只画 C4
                continue
            pos = e.get("pos")
            if not pos or len(pos) < 2:
                continue
            pt = self._world_to_canvas(pos[0], pos[1], w, h)
            if not pt:
                continue
            cx, cy = pt
            s = 5
            diamond = QPolygonF([
                QPointF(cx, cy - s),
                QPointF(cx + s, cy),
                QPointF(cx, cy + s),
                QPointF(cx - s, cy),
            ])
            p.setPen(QPen(QColor(20, 20, 20, 220), 1.5))
            p.setBrush(QColor("#ffdd57"))
            p.drawPolygon(diamond)

        p.end()


class TextPanel(QWidget):
    def __init__(self, worker):
        super().__init__()
        self.worker = worker
        self.max_tick = 0   # 从 Loader.meta 动态获取（ShinPlayer 装载后更新）

        # 本地播放时钟
        self.tick = 0
        self.playing = False
        self.speed = 1.0
        self.anchor_tick = 0
        self.anchor_time = time.perf_counter()
        self.last_requested = -1
        self.latest_snap = None
        self._last_round_index = None   # 用于检测回合切换（切回合时清空日志）

        self.init_ui()
        self.init_clock()

    def init_ui(self):
        self.setWindowTitle("ShinPlayer · 文本数据面板")
        self.resize(1580, 920)
        root = QVBoxLayout(self)
        root.setContentsMargins(8, 6, 8, 6)
        root.setSpacing(4)

        # ---- 顶部：单行紧凑信息（比分 + 回合 + 时间 + tick + mode） ----
        top = QHBoxLayout()
        top.setSpacing(10)
        self.lbl_score = QLabel("0:0")
        self.lbl_score.setFont(QFont("Consolas", 18, QFont.Bold))
        self.lbl_round = QLabel("R—")
        self.lbl_round.setFont(QFont("Consolas", 13))
        self.lbl_timer = QLabel("0:00")
        self.lbl_timer.setFont(QFont("Consolas", 18, QFont.Bold))
        self.lbl_tick = QLabel("t=0")
        self.lbl_tick.setFont(QFont("Consolas", 11))
        self.lbl_mode = QLabel("—")
        self.lbl_mode.setFont(QFont("Consolas", 11))
        top.addWidget(self.lbl_score)
        top.addWidget(self.lbl_round)
        top.addWidget(self.lbl_timer)
        top.addStretch()
        top.addWidget(self.lbl_tick)
        top.addWidget(self.lbl_mode)
        root.addLayout(top)

        # ---- C4 动作进度条（安装中/拆除中时才显示）----
        c4row = QHBoxLayout()
        c4row.setSpacing(8)
        self.lbl_c4 = QLabel("C4 —")
        self.lbl_c4.setFont(QFont("Consolas", 12, QFont.Bold))
        self.lbl_c4.setMinimumWidth(200)
        self.c4_progress = QProgressBar()
        self.c4_progress.setRange(0, 1000)
        self.c4_progress.setValue(0)
        self.c4_progress.setTextVisible(False)
        self.c4_progress.setFixedHeight(18)
        self.lbl_c4_time = QLabel("")
        self.lbl_c4_time.setFont(QFont("Consolas", 11))
        c4row.addWidget(self.lbl_c4)
        c4row.addWidget(self.c4_progress, 1)
        c4row.addWidget(self.lbl_c4_time)
        root.addLayout(c4row)
        self._c4_row_visible = False
        # 初始隐藏（无 C4 动作时整行不占空间）
        for w in (self.lbl_c4, self.c4_progress, self.lbl_c4_time):
            w.setVisible(False)

        # ---- 中部：左列（上 KDA / 下地图）+ 右（日志） ----
        mid = QHBoxLayout()
        mid.setSpacing(6)

        # 左列：上 KDA 信息、下小地图（固定等比）
        left = QVBoxLayout()
        left.setSpacing(4)
        # 上：KDA 信息（两队各玩家 K-D-A）
        kda_box = QGroupBox("KDA")
        kda_layout = QVBoxLayout(kda_box)
        kda_layout.setContentsMargins(4, 4, 4, 4)
        kda_layout.setSpacing(1)
        self.kda_label = QLabel("")
        self.kda_label.setFont(QFont("Consolas", 10))
        self.kda_label.setTextFormat(Qt.PlainText)
        kda_layout.addWidget(self.kda_label)
        left.addWidget(kda_box, 0)
        # 下：小地图（固定等比，铺满正方形）
        self.minimap = MiniMap()
        left.addWidget(self.minimap, 0, Qt.AlignHCenter)
        left.addStretch(1)
        mid.addLayout(left, 0)

        # 右：日志区（击杀流）
        kill_box = QGroupBox("日志")
        kill_layout = QVBoxLayout(kill_box)
        kill_layout.setContentsMargins(4, 4, 4, 4)
        self.killfeed = QTextEdit()
        self.killfeed.setReadOnly(True)
        self.killfeed.setFont(QFont("Consolas", 11))
        kill_layout.addWidget(self.killfeed)
        mid.addWidget(kill_box, 2)   # 日志区吃掉剩余宽度

        root.addLayout(mid, 1)

        # ---- 状态栏 ----
        self.lbl_status = QLabel("初始化中 ...")
        self.lbl_status.setFont(QFont("Consolas", 9))
        root.addWidget(self.lbl_status)

        # ---- 控制条 ----
        ctrl = QHBoxLayout()
        self.btn_play = QPushButton("▶ 播放")
        self.btn_play.clicked.connect(self.toggle_play)
        self.btn_speed = QPushButton("1X")
        self.btn_speed.clicked.connect(self.cycle_speed)
        self.slider = RoundTimeline()
        self.slider.seek_requested.connect(self.on_seek)
        ctrl.addWidget(self.btn_play)
        ctrl.addWidget(self.btn_speed)
        ctrl.addWidget(self.slider, 1)
        root.addLayout(ctrl)

        # worker 信号接线
        self.worker.snapshot_ready.connect(self.on_snapshot)
        self.worker.status.connect(self.lbl_status.setText)
        self.worker.meta_ready.connect(self.on_meta)

    def init_clock(self):
        self.timer = QTimer(self)
        self.timer.setInterval(16)  # ~60Hz
        self.timer.timeout.connect(self.on_frame)
        self.timer.start()

    def on_frame(self):
        if self.playing:
            dt = time.perf_counter() - self.anchor_time
            target = self.anchor_tick + dt * TICKRATE * self.speed
            if target >= self.max_tick:
                self.tick = self.max_tick
                self.playing = False
                self.btn_play.setText("▶ 播放")
            else:
                self.tick = int(target)
        # 播放头跟随（即使暂停也同步显示当前 tick）
        self.slider.set_tick(self.tick)
        # 请求当前 tick（去重；last_requested 只在真正入队后更新——
        # 否则 _ready 前的请求被丢弃后，ready 后 tick 未变就不会再请求）
        if self.tick != self.last_requested:
            if self.worker.request_tick(self.tick):
                self.last_requested = self.tick

    def on_meta(self, meta):
        """ShinPlayer 装载完成后回调：更新 max_tick / 进度条范围 / 标题。"""
        self.max_tick = meta.get("maxTick", self.max_tick)
        self.slider.set_range(self.max_tick)
        self.setWindowTitle(f"ShinPlayer · 文本数据面板 · {meta.get('mapName', '')}")

    def on_snapshot(self, snap):
        self.latest_snap = snap
        # 快照里的 maxTick 兜底更新（避免 meta 未到而快照先到的情况）
        mt = snap.get("maxTick", 0)
        if mt and mt != self.max_tick:
            self.max_tick = mt
            self.slider.set_range(mt)
        # 回合刻度（每帧随快照带来，只取 index/startTick）
        rounds = snap.get("rounds", [])
        if rounds:
            self.slider.set_rounds([(r["index"], r["startTick"]) for r in rounds])
        # 每回合开始时清除日志
        r = snap.get("round")
        ri = r.get("index") if r else None
        if ri is not None and ri != self._last_round_index:
            self._last_round_index = ri
            self.killfeed.clear()
        self.render(snap)

    def render(self, snap):
        # 顶部（紧凑格式）
        score = snap.get("score", {})
        self.lbl_score.setText(f"{score.get('t', 0)}:{score.get('ct', 0)}")
        r = snap.get("round")
        self.lbl_round.setText(f"R{r.get('index', 0) + 1}" if r else "R—")
        tm = snap.get("timerMode", "—")
        ts = snap.get("timerSec", 0)
        self.lbl_timer.setText(self.fmt_clock(ts))
        self.lbl_timer.setStyleSheet(f"color: {'#ff4040' if tm == 'bomb' else '#ffffff'}")
        self.lbl_tick.setText(f"t={snap.get('tick', 0)}")
        self.lbl_mode.setText(tm)

        # C4 动作进度条（安装中/拆除中）
        self.update_c4_phase(snap)

        # 小地图
        self.minimap.update_snapshot(snap)

        # KDA 信息：两队各玩家 K-D-A 紧凑列表
        players = snap.get("players", [])
        kda_lines = []
        for team, title in ((2, "T"), (1, "CT")):
            team_players = [p for p in players if p.get("team") == team]
            team_players.sort(key=lambda p: p.get("teamSlot", 0))
            for p in team_players:
                dead = not p.get("alive", False) or p.get("health", 0) <= 0
                kda = f"{p.get('kills', 0)}-{p.get('deaths', 0)}-{p.get('assists', 0)}"
                name = p.get("name", "?")
                kda_lines.append(f"[{title}] {('☠ ' if dead else '')}{name}  {kda}")
        self.kda_label.setText("\n".join(kda_lines) if kda_lines else "—")

        # 击杀流
        kills = snap.get("recentKills", [])
        name_of = {p.get("id"): p.get("name", f"P{p.get('id')}") for p in players}
        lines = []
        for k in kills[:5]:
            killer = name_of.get(k.get("killer"), f"P{k.get('killer')}")
            victim = name_of.get(k.get("victim"), f"P{k.get('victim')}")
            weapon = k.get("weapon", "?")
            hs = " [爆头]" if k.get("headshot") else ""
            lines.append(f"{killer}  -[{weapon}]->  {victim}{hs}")
        self.killfeed.setPlainText("\n".join(lines) if lines else "(本回合暂无击杀)")

    def update_c4_phase(self, snap):
        """读取 snapshot 里 C4 实体的 phase，更新安装/拆除进度条。"""
        phase = None
        for e in snap.get("entities", []):
            if e.get("kind") == 3:  # C4
                c4 = e.get("c4", {})
                phase = c4.get("phase", {})
                break
        if not phase:
            self._set_c4_visible(False)
            return
        state = phase.get("state", 0)  # 0 None 1 Planting 2 PlantAborted 3 Defusing 4 DefuseAborted
        progress = phase.get("progress", 0.0)
        remaining = phase.get("remainingSec", 0.0)
        has_kit = phase.get("hasKit", False)
        actor = phase.get("actor", 0)

        # 仅在进行中（Planting/Defusing）显示进度条
        if state in (1, 3):
            self._set_c4_visible(True)
            if state == 1:
                label = f"下包中 (P{actor})"
                color = "#e0a526"  # T 橙
            else:
                label = f"拆包中 (P{actor})" + (" [有钳]" if has_kit else " [无钳]")
                color = "#6db3f2"  # CT 蓝
            self.lbl_c4.setText(label)
            self.lbl_c4.setStyleSheet(f"color: {color}")
            self.c4_progress.setValue(int(progress * 1000))
            # 进度条配色：安装橙 / 拆除蓝
            self.c4_progress.setStyleSheet(
                f"QProgressBar {{ background:#2a2d30; border:1px solid #444; border-radius:4px; }}"
                f"QProgressBar::chunk {{ background:{color}; border-radius:3px; }}"
            )
            self.lbl_c4_time.setText(f"{remaining:.1f}s")
        else:
            # 打断/无动作：短暂显示状态后隐藏（这里直接隐藏）
            self._set_c4_visible(False)

    def _set_c4_visible(self, visible):
        for w in (self.lbl_c4, self.c4_progress, self.lbl_c4_time):
            w.setVisible(visible)

    @staticmethod
    def fmt_clock(sec):
        sec = max(0, int(round(sec)))
        return f"{sec // 60}:{sec % 60:02d}"

    # ---- 控制 ----
    def toggle_play(self):
        self.playing = not self.playing
        self.anchor_tick = self.tick
        self.anchor_time = time.perf_counter()
        self.btn_play.setText("⏸ 暂停" if self.playing else "▶ 播放")

    def cycle_speed(self):
        speeds = [1.0, 2.0, 4.0, 0.5]
        cur = speeds.index(self.speed) if self.speed in speeds else 0
        self.speed = speeds[(cur + 1) % len(speeds)]
        self.anchor_tick = self.tick
        self.anchor_time = time.perf_counter()
        self.btn_speed.setText(f"{self.speed:g}X")

    def on_seek(self, value):
        self.tick = value
        self.anchor_tick = value
        self.anchor_time = time.perf_counter()
        self.last_requested = -1  # 强制重新拉
        self.slider.set_tick(value)  # 播放头立即回显


def main():
    # demo 由 ShinPlayer 手动装载，本脚本不传路径、不触发 Load。
    # 可选参数：--shot <路径> = 启动后自动截图并退出（验证渲染用）
    # 可选参数：--seek <tick> = meta 就绪后 seek 到指定 tick（验证历史回合用）
    shot_out = None
    if "--shot" in sys.argv:
        shot_out = sys.argv[sys.argv.index("--shot") + 1]
    seek_tick = None
    if "--seek" in sys.argv:
        seek_tick = int(sys.argv[sys.argv.index("--seek") + 1])

    app = QApplication(sys.argv)

    worker = WSWorker()
    worker.start()

    panel = TextPanel(worker)
    panel.show()

    if shot_out:
        # 等 meta 就绪（max_tick>0）+ 2s 数据刷新后再截图
        def _wait_then_shot():
            if panel.max_tick > 0 and panel.latest_snap:
                if seek_tick is not None and not getattr(panel, "_sought", False):
                    panel._sought = True
                    panel.on_seek(seek_tick)
                QTimer.singleShot(2000, lambda: (
                    panel.grab().save(shot_out),
                    print("saved:", shot_out),
                    app.quit(),
                ))
            else:
                QTimer.singleShot(1000, _wait_then_shot)
        QTimer.singleShot(1000, _wait_then_shot)

    sys.exit(app.exec_())


if __name__ == "__main__":
    main()
