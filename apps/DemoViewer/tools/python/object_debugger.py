# -*- coding: utf-8 -*-
"""
object_debugger.py —— IObject 对象树图形化调试工具（WS 直连 C++ 侧）

能力：
  1. 连接任意 domain 的 IObject WS 服务（默认 demoviewer@127.0.0.1:9002）。
  2. 递归遍历对象树，GUI 展示对象间的父子关联关系（懒加载）。
  3. 对任意对象 ReadData / WriteData / Invoke（读写 + 调用）。
  4. SubscribeEvent / CancelEvent，事件推送实时显示在日志区。

协议：third_party/IObject/src/RuntimeBridgeProtocol.cpp（MessagePack 帧）。
线程模型：后台 asyncio 线程持有 IObjectClient，经 asyncio.run_coroutine_threadsafe
从主线程提交操作，结果经 pyqtSignal 回主线程（复用 text_panel 的 WSWorker 思路）。
"""
import asyncio
import binascii
import json
import threading

import msgpack

from PyQt5.QtCore import Qt, QObject, pyqtSignal
from PyQt5.QtGui import QFont
from PyQt5.QtWidgets import (
    QApplication, QWidget, QVBoxLayout, QHBoxLayout, QLabel, QLineEdit,
    QPushButton, QTreeWidget, QTreeWidgetItem, QTextEdit, QSplitter, QComboBox,
    QPlainTextEdit, QGroupBox, QGridLayout, QMessageBox,
)

from iobject_ws import IObjectClient

WS_URL = "ws://127.0.0.1:9002"
DOMAIN = "demoviewer"


# ---------------------------------------------------------------------------
# channel / method 下拉提示由对象自描述通道自动发现（__channel__ / __method__），
# 详见 platform/host/Introspection.hpp。下拉框可编辑，仍允许手输任意名字。
# ---------------------------------------------------------------------------


class DebugWorker(QObject):
    """后台 asyncio 线程：持有 IObjectClient，提交操作、回传结果/事件。"""
    connected = pyqtSignal(str)       # root addr
    status = pyqtSignal(str)          # 状态/日志
    event = pyqtSignal(dict)          # 事件帧（服务端主动推送）
    result = pyqtSignal(int, object)  # (request_id, 结果或异常)

    def __init__(self, url=WS_URL, domain=DOMAIN):
        super().__init__()
        self.url = url
        self.domain = domain
        self.client = None
        self._loop = None
        self._thread = None

    def start(self):
        self._thread = threading.Thread(target=self._run_loop, daemon=True)
        self._thread.start()

    def _run_loop(self):
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        self._loop.run_until_complete(self._async_setup())

    async def _async_setup(self):
        while True:
            try:
                await self._connect_and_serve()
            except Exception as e:
                self.status.emit(f"连接断开: {e}，5s 后重连 ...")
                await asyncio.sleep(5)

    async def _connect_and_serve(self):
        # on_event 在 asyncio 线程里被调用，经 signal 回主线程
        self.client = IObjectClient(self.url, self.domain, on_event=self.event.emit)
        self.status.emit(f"连接 {self.url} ...")
        root = await self.client.connect()
        self.connected.emit(str(root))
        self.status.emit(f"已握手 root={root} domain={self.domain}")

        # 连接成功后挂起，等待外部提交操作（不再主动做别的）
        while True:
            await asyncio.sleep(3600)

    # ---- 主线程 → asyncio 线程：提交协程并等待结果 ----
    def submit(self, coro_factory, request_id):
        """把 coro_factory() 提交到 asyncio 线程执行，结果经 result 信号回传。

        coro_factory 是「无参函数，返回一个 awaitable」。执行后结果
        result.emit(request_id, 返回值) 或 result.emit(request_id, 异常)。
        """
        if not self._loop or self.client is None:
            self.result.emit(request_id, RuntimeError("尚未连接"))
            return

        async def _run():
            try:
                value = await coro_factory()
                self.result.emit(request_id, value)
            except Exception as e:  # noqa: BLE001
                self.result.emit(request_id, e)

        asyncio.run_coroutine_threadsafe(_run(), self._loop)


# ---------------------------------------------------------------------------
# 字节渲染辅助
# ---------------------------------------------------------------------------
def fmt_bytes(data):
    """把 msgpack bin（bytes）渲染成可读字符串：优先 msgpack 解码，失败回 hex。"""
    if data is None:
        return "(无数据)"
    try:
        obj = msgpack.unpackb(data, raw=False)
        return json.dumps(obj, ensure_ascii=False, indent=2, default=str)
    except Exception:
        return "hex: " + binascii.hexlify(data).decode("ascii")


class ObjectDebugger(QWidget):
    def __init__(self, url=WS_URL, domain=DOMAIN):
        super().__init__()
        self.setWindowTitle("IObject 对象调试器")
        self.resize(1200, 760)

        self.worker = DebugWorker(url, domain)
        self.worker.connected.connect(self._on_connected)
        self.worker.status.connect(self._on_status)
        self.worker.event.connect(self._on_event)
        self.worker.result.connect(self._on_result)

        self._next_req = 1
        self._pending = {}  # request_id -> callback(request_id, value)

        self._loaded = set()      # addr 已加载子节点的集合（懒加载去重）

        self._build_ui()
        self.worker.start()

    # ------------------------------------------------------------------
    # UI 构建
    # ------------------------------------------------------------------
    def _build_ui(self):
        root = QVBoxLayout(self)

        # 顶部工具栏
        bar = QHBoxLayout()
        bar.addWidget(QLabel("WS:"))
        self.edt_url = QLineEdit(self.worker.url)
        bar.addWidget(self.edt_url)
        bar.addWidget(QLabel("Domain:"))
        self.edt_domain = QLineEdit(self.worker.domain)
        bar.addWidget(self.edt_domain)
        self.btn_connect = QPushButton("连接")
        self.btn_connect.clicked.connect(self._reconnect)
        bar.addWidget(self.btn_connect)
        bar.addStretch(1)
        root.addLayout(bar)

        # 主区：左（对象树） | 右（详情 + 操作）
        split = QSplitter(Qt.Horizontal)

        # 左：对象树
        left = QWidget()
        ll = QVBoxLayout(left)
        ll.addWidget(QLabel("对象树（点击展开懒加载）"))
        self.tree = QTreeWidget()
        self.tree.setHeaderLabels(["对象", "addr"])
        self.tree.itemExpanded.connect(self._on_expand)
        self.tree.currentItemChanged.connect(self._on_select)
        ll.addWidget(self.tree)
        split.addWidget(left)

        # 右：详情 + 操作
        right = QWidget()
        rl = QVBoxLayout(right)

        # 详情
        info_box = QGroupBox("选中对象")
        gl = QGridLayout(info_box)
        self.lbl_addr = QLabel("addr: —")
        self.lbl_addr.setTextInteractionFlags(Qt.TextSelectableByMouse)
        gl.addWidget(self.lbl_addr, 0, 0, 1, 2)
        self.lbl_children = QLabel("子对象: —")
        gl.addWidget(self.lbl_children, 1, 0, 1, 2)
        self.lbl_desc = QLabel("公开能力: （读取 __channel__ / __method__ 中…）")
        self.lbl_desc.setWordWrap(True)
        self.lbl_desc.setTextInteractionFlags(Qt.TextSelectableByMouse)
        gl.addWidget(self.lbl_desc, 2, 0, 1, 2)
        rl.addWidget(info_box)

        # 读取通道
        rd_box = QGroupBox("ReadData（读通道）")
        rdl = QHBoxLayout(rd_box)
        self.cmb_channel = QComboBox()
        self.cmb_channel.setEditable(True)
        rdl.addWidget(QLabel("channel:"), 0)
        rdl.addWidget(self.cmb_channel, 1)
        self.btn_read = QPushButton("读取")
        self.btn_read.clicked.connect(self._do_read)
        rdl.addWidget(self.btn_read)
        rl.addWidget(rd_box)

        # 调用方法
        inv_box = QGroupBox("Invoke（调用方法）")
        ivl = QHBoxLayout(inv_box)
        self.cmb_method = QComboBox()
        self.cmb_method.setEditable(True)
        ivl.addWidget(QLabel("method:"), 0)
        ivl.addWidget(self.cmb_method, 1)
        self.btn_invoke = QPushButton("调用")
        self.btn_invoke.clicked.connect(self._do_invoke)
        ivl.addWidget(self.btn_invoke)
        rl.addWidget(inv_box)

        # 参数输入（Invoke args）
        arg_box = QGroupBox("args（Invoke 参数，msgpack 或明文）")
        avl = QVBoxLayout(arg_box)
        self.edt_args = QPlainTextEdit()
        self.edt_args.setPlaceholderText(
            "留空 = 空字节；否则视为 JSON 文本自动 msgpack 编码（数字/字符串/对象/数组）")
        self.edt_args.setMaximumHeight(80)
        avl.addWidget(self.edt_args)
        arg_actions = QHBoxLayout()
        arg_actions.addStretch(1)
        self.btn_args_example = QPushButton("填入示例")
        self.btn_args_example.setToolTip("按当前 method 填入一份可直接用的参数示例")
        self.btn_args_example.clicked.connect(self._fill_args_example)
        arg_actions.addWidget(self.btn_args_example)
        avl.addLayout(arg_actions)
        rl.addWidget(arg_box)
        # 切换 method 时更新 args 占位提示（给出该方法的参数形状）
        self.cmb_method.currentTextChanged.connect(self._on_method_changed)

        # 订阅事件
        sub_box = QGroupBox("事件订阅")
        svl = QHBoxLayout(sub_box)
        self.cmb_event = QComboBox()
        self.cmb_event.setEditable(True)
        self.cmb_event.addItems(["progress", "DataChannelChanged", "Released"])
        svl.addWidget(QLabel("type:"), 0)
        svl.addWidget(self.cmb_event, 1)
        self.btn_sub = QPushButton("订阅")
        self.btn_sub.clicked.connect(self._do_subscribe)
        svl.addWidget(self.btn_sub)
        self.btn_unsub = QPushButton("取消订阅")
        self.btn_unsub.clicked.connect(self._do_cancel)
        svl.addWidget(self.btn_unsub)
        rl.addWidget(sub_box)

        # 读结果展示（读数据的主显示区，占满右侧剩余空间）
        out_box = QGroupBox("结果（ReadData / Invoke 返回值）")
        ovl = QVBoxLayout(out_box)
        self.txt_result = QTextEdit()
        self.txt_result.setReadOnly(True)
        self.txt_result.setFont(QFont("Consolas", 10))
        self.txt_result.setMinimumHeight(200)
        ovl.addWidget(self.txt_result)
        rl.addWidget(out_box, 1)

        split.addWidget(right)
        split.setStretchFactor(0, 1)
        split.setStretchFactor(1, 2)
        root.addWidget(split, 1)

        # 底部日志
        self.txt_log = QTextEdit()
        self.txt_log.setReadOnly(True)
        self.txt_log.setFont(QFont("Consolas", 9))
        self.txt_log.setMaximumHeight(110)
        root.addWidget(self.txt_log)

    # ------------------------------------------------------------------
    # 工具方法
    # ------------------------------------------------------------------
    def _log(self, msg):
        self.txt_log.append(msg)

    def _submit(self, coro_factory, callback):
        rid = self._next_req
        self._next_req += 1
        self._pending[rid] = callback
        self.worker.submit(coro_factory, rid)

    def _addr_of_item(self, item):
        if item is None:
            return None
        return item.data(0, Qt.UserRole)

    # ------------------------------------------------------------------
    # 信号槽
    # ------------------------------------------------------------------
    def _on_connected(self, root_addr):
        self._log(f"已连接，root addr={root_addr}")
        self._loaded.clear()
        self.tree.clear()
        root_item = QTreeWidgetItem(["Root", root_addr])
        root_item.setData(0, Qt.UserRole, int(root_addr))
        root_item.setChildIndicatorPolicy(QTreeWidgetItem.ShowIndicator)
        self.tree.addTopLevelItem(root_item)
        self.tree.setCurrentItem(root_item)
        # 展开根节点，触发 itemExpanded → 懒加载子节点
        root_item.setExpanded(True)

    def _on_status(self, msg):
        self._log(msg)

    def _on_event(self, frame):
        sub = frame.get("subscription")
        typ = frame.get("event")
        addr = frame.get("addr")
        data = frame.get("data")
        self._log(f"[事件] sub={sub} type={typ} addr={addr}")
        if data is not None:
            self._log(f"  data: {fmt_bytes(data)}")

    def _on_result(self, request_id, value):
        cb = self._pending.pop(request_id, None)
        if cb:
            cb(request_id, value)

    # ------------------------------------------------------------------
    # 交互动作
    # ------------------------------------------------------------------
    def _reconnect(self):
        self.worker.url = self.edt_url.text().strip() or self.worker.url
        self.worker.domain = self.edt_domain.text().strip() or self.worker.domain
        # 简单起见：重启 worker 线程
        self.worker = DebugWorker(self.worker.url, self.worker.domain)
        self.worker.connected.connect(self._on_connected)
        self.worker.status.connect(self._on_status)
        self.worker.event.connect(self._on_event)
        self.worker.result.connect(self._on_result)
        self._log(f"重新连接 {self.worker.url} domain={self.worker.domain} ...")
        self.worker.start()

    def _on_expand(self, item):
        addr = self._addr_of_item(item)
        if addr is None or addr in self._loaded:
            return
        self._loaded.add(addr)
        self._load_children(item, addr)

    def _load_children(self, item, addr):
        client = self.worker.client

        def factory():
            return client.get_children(addr)

        def done(_rid, value):
            if isinstance(value, Exception):
                self._log(f"加载子对象失败 addr={addr}: {value}")
                return
            for child in value:
                name = child["name"]
                ca = child["addr"]
                child_item = QTreeWidgetItem([name, str(ca)])
                child_item.setData(0, Qt.UserRole, ca)
                child_item.setChildIndicatorPolicy(QTreeWidgetItem.ShowIndicator)
                item.addChild(child_item)
            self.lbl_children.setText(f"子对象: {len(value)} 个")

        self._submit(factory, done)

    def _on_select(self, current, _prev):
        if current is None:
            return
        addr = self._addr_of_item(current)
        if addr is None:
            return
        name = current.text(0)
        self.lbl_addr.setText(f"addr: {addr}   name: {name}")
        # 下拉提示改为从对象自描述通道自动发现（简版元数据：name + desc）
        self.cmb_channel.clear()
        self.cmb_method.clear()
        self.lbl_desc.setText("公开能力: （读取 __channel__ / __method__ 中…）")
        self._discover(addr)

    def _discover(self, addr):
        """异步读 __channel__ / __method__，填充下拉框并展示人读描述。"""
        client = self.worker.client
        if client is None:
            return
        state = {"channels": None, "methods": None}

        def parse(raw):
            if isinstance(raw, Exception) or not raw:
                return []
            try:
                arr = msgpack.unpackb(raw, raw=False)
                return arr if isinstance(arr, list) else []
            except Exception:
                return []

        def finish():
            # 两个通道都回来后才统一刷新（各自回调都可能先/后到）
            ch = state["channels"]
            me = state["methods"]
            if ch is None or me is None:
                return
            self.cmb_channel.clear()
            self.cmb_method.clear()
            lines = []
            if ch:
                lines.append("通道:")
                for e in ch:
                    n = e.get("name", "?") if isinstance(e, dict) else str(e)
                    d = e.get("desc", "") if isinstance(e, dict) else ""
                    self.cmb_channel.addItem(n)
                    lines.append(f"  · {n} — {d}")
            if me:
                lines.append("方法:")
                for e in me:
                    n = e.get("name", "?") if isinstance(e, dict) else str(e)
                    d = e.get("desc", "") if isinstance(e, dict) else ""
                    self.cmb_method.addItem(n)
                    lines.append(f"  · {n} — {d}")
            if not lines:
                lines.append("该对象未声明公开能力（可手输名字直接调用）")
            self.lbl_desc.setText("公开能力:\n" + "\n".join(lines))

        def make_cb(key):
            def cb(_rid, value):
                state[key] = parse(value)
                finish()
            return cb

        self._submit(lambda: client.read_data(addr, "__channel__"), make_cb("channels"))
        self._submit(lambda: client.read_data(addr, "__method__"), make_cb("methods"))

    def _do_read(self):
        addr = self._addr_of_item(self.tree.currentItem())
        if addr is None:
            QMessageBox.warning(self, "提示", "先选中一个对象")
            return
        channel = self.cmb_channel.currentText().strip()
        if not channel:
            QMessageBox.warning(self, "提示", "请输入 channel 名")
            return
        client = self.worker.client
        self._submit(lambda: client.read_data(addr, channel), self._show_read_result)

    def _show_read_result(self, _rid, value):
        if isinstance(value, Exception):
            self.txt_result.setPlainText(f"读取失败: {value}")
        else:
            self.txt_result.setPlainText(fmt_bytes(value))

    def _do_invoke(self):
        addr = self._addr_of_item(self.tree.currentItem())
        if addr is None:
            QMessageBox.warning(self, "提示", "先选中一个对象")
            return
        method = self.cmb_method.currentText().strip()
        if not method:
            QMessageBox.warning(self, "提示", "请输入 method 名")
            return
        args = self._encode_args()
        client = self.worker.client
        self._submit(lambda: client.invoke(addr, method, args), self._show_invoke_result)

    def _show_invoke_result(self, _rid, value):
        if isinstance(value, Exception):
            self.txt_result.setPlainText(f"调用失败: {value}")
        else:
            self.txt_result.setPlainText(fmt_bytes(value))

    def _do_subscribe(self):
        addr = self._addr_of_item(self.tree.currentItem())
        if addr is None:
            QMessageBox.warning(self, "提示", "先选中一个对象")
            return
        typ = self.cmb_event.currentText().strip()
        if not typ:
            QMessageBox.warning(self, "提示", "请输入事件类型")
            return
        client = self.worker.client
        self._submit(lambda: client.subscribe(addr, typ), self._show_subscribe)

    def _show_subscribe(self, _rid, value):
        if isinstance(value, Exception):
            self._log(f"订阅失败: {value}")
        else:
            self._log(f"订阅成功 subscription={value}")

    def _do_cancel(self):
        # 取消最后一个订阅（简单交互；要更精细可用输入框填 subscription id）
        if self.worker.client is None:
            QMessageBox.information(self, "提示", "尚未连接")
            return
        subs = self.worker.client.subscriptions()
        if not subs:
            QMessageBox.information(self, "提示", "当前无订阅")
            return
        sub = max(subs.keys())
        client = self.worker.client
        self._submit(lambda: client.cancel(sub), self._show_cancel)

    def _show_cancel(self, _rid, value):
        if isinstance(value, Exception):
            self._log(f"取消订阅失败: {value}")
        else:
            self._log("已取消订阅")

    # ------------------------------------------------------------------
    # args 参数示例（按当前 method 给出可直接用的 JSON 文本）
    # ------------------------------------------------------------------
    ARG_EXAMPLES = {
        "SnapshotAt": ("30000", "填单个 uint32 tick，如 30000"),
        "Snapshots": ('{"startTick": 30000, "count": 64}',
                      "填 {startTick, count}，count 上限 256"),
        "Load": ('"D:/workfolder/Shin-Apps/resource/42k-Dust2.dem"',
                 "填 demo 绝对路径字符串（msgpack string）"),
        "Play": ('"D:/workfolder/Shin-Apps/resource/notification.mp3"',
                 "填 resource 目录下的 mp3 绝对路径字符串（从头重新播放，native 会做白名单校验）"),
        "Pause": ("", "无参数，留空即可；仅 playing 状态可用"),
        "Resume": ("", "无参数，留空即可；仅 paused 状态可用，未暂停时返回失败"),
        "Stop": ("", "无参数，留空即可"),
        "SetVolume": ("60", "填 0..100 的整数音量，也接受 {\"volume\": 60}"),
        "Status": ("", "无参数，留空即可；结果也可直接 ReadData(\"status\")"),
        "Spectate": ("1", "填玩家 EntityId（uint32），0=自由相机"),
        "ToggleVisible": ("", "无参数，留空即可"),
        "Navigate": ('{"url": "http://127.0.0.1:5173/"}', "填 {url}"),
        "BindHotkey": ('{"modifiers": "Ctrl", "key": "F9", "action": "ToggleMaximize"}',
                       "填 {modifiers, key, action}"),
        "ZoomIn": ('{"step": 1.25}', "填 {step}"),
        "ZoomOut": ('{"step": 0.8}', "填 {step}"),
        "SetAlwaysOnTop": ('{"topmost": true}', "填 {topmost}"),
        "OpenExternal": ('{"target": "https://example.com", "args": ""}', "填 {target, args}"),
        "Download": ('{"url": "https://example.com/a.zip", "savePath": "D:/tmp/a.zip"}',
                     "填 {url, savePath}"),
    }

    def _on_method_changed(self, method):
        """切换 method 时更新 args 占位提示，不覆盖已输入内容。"""
        _, hint = self.ARG_EXAMPLES.get(method, (None, None))
        if hint:
            self.edt_args.setPlaceholderText(
                f"{method} 参数示例：{hint}；留空 = 空字节；JSON 自动 msgpack 编码")
        else:
            self.edt_args.setPlaceholderText(
                "留空 = 空字节；否则视为 JSON 文本自动 msgpack 编码（数字/字符串/对象/数组）")

    def _fill_args_example(self):
        """把当前 method 的参数示例填进 args 框（覆盖已有内容）。"""
        method = self.cmb_method.currentText().strip()
        example, hint = self.ARG_EXAMPLES.get(method, (None, None))
        if example is None:
            QMessageBox.information(self, "提示",
                                    f"没有为 {method or '当前方法'} 准备示例，请手动输入参数")
            return
        self.edt_args.setPlainText(example)
        self._log(f"已填入 {method} 参数示例：{example or '(空)'}")

    # ------------------------------------------------------------------
    # args 编码：留空 → 空字节；否则按 JSON 文本 msgpack 编码
    # ------------------------------------------------------------------
    def _encode_args(self):
        text = self.edt_args.toPlainText().strip()
        if not text:
            return b""
        try:
            obj = json.loads(text)
        except json.JSONDecodeError:
            # 非 JSON：当作纯字符串 msgpack 编码
            obj = text
        return msgpack.packb(obj)


def main():
    import sys
    app = QApplication(sys.argv)
    win = ObjectDebugger()
    win.show()
    sys.exit(app.exec_())


if __name__ == "__main__":
    main()
