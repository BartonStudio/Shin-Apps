# CS2 Demo 播放器 · 架构设计（业务类 & 对象树）

> 版本 v0.4 · 日期 2026-11-30
> 配套需求文档：`cs2-demo-player-prd.md`
> 目标：解析与快照计算在 C++ 侧；播放时钟在前端，前端按 tick 拉快照并渲染。

---

## 1. IObject 框架下的业务类形态

业务类**不继承** `IRuntimeObject`，而是鸭子类型——实现约定方法后用 `Runtime::make<T>()` 包装成对象树节点。四个机制决定类怎么拆：

| 机制 | 用途 | 映射 |
| --- | --- | --- |
| `ReadData(channel)` | 前端读状态 | 状态**输出**口（前端渲染数据源） |
| `Invoke(method)` | 前端下命令 | 命令**输入**口（播放/暂停/切视角…） |
| `Publish(DataChannelChanged)` | 状态变更通知 | 通知前端「通道变了，重新读」 |
| `Connect/Disconnect` 对象树 | 组织对象 | 静态逻辑结构 |

一句话原则：**树是结构，通道是状态，Invoke 是命令；快照由 World 按 tick 现算，前端本地时钟驱动播放。**

---

## 2. 对象树总览

```
Root (CSRoot)
├── Loader       DemoLoaderNode      Load(path) / progress+meta
├── Scoreboard   Scoreboard          比分板聚合视图
├── POV          CameraController    相机 / 观察目标
└── World        WorldState          tick → 全量快照只读查询（3D 渲染数据源）
    └── 数据存于 EntityStore（玩家/短命实体/击杀/回合/计时），不再挂实体子节点
```

### 各节点职责一句话

| 节点 | 职责 | 关键通道 | 关键命令 |
| --- | --- | --- | --- |
| `Loader` | demo 加载状态机与元信息；进度事件带 `readTicks`/`maxTick` | `progress` / `meta` | `Load(path)` |
| `World` | 在 `EntityStore` 上按 tick 现算全量快照；静态投掷物轨迹另走通道 | `grenadePaths` | `SnapshotAt(tick)` / `Snapshots({startTick,count})` |
| `Scoreboard` | 玩家统计按队伍聚合（KDA/ADR/经济） | `final` / `summary` / `visible` | `ToggleVisible` |
| `POV` | 观察目标、存活自动切换规则 | `target` | `Spectate(id)` |

---

## 3. 已定关键决策

1. **游标模型**：前端本地时钟是唯一 `currentTick` 权威；播放/暂停/seek/倍速/回合导航只改本地变量。native 不推进游标，只按 tick 提供快照。
2. **快照粒度**：`World` 以「tick → 该时刻全量快照」为读取单位（`SnapshotAt`，连续区间走 `Snapshots` 批量预取）；静态 `grenadePaths` 保留独立通道，避免重复编码。
3. **序列化格式**：通道数据用 **MessagePack 二进制**编码——C++ 侧 `nlohmann::json::to_msgpack`、前端 `@msgpack/msgpack`（已依赖），与框架桥接协议同一技术栈，零新增依赖（详见 4.8）。
4. **统计存储**：**每 tick 快照**（内存换 seek 速度，简单可靠）。
5. **子弹弹道**：不渲染，**不设 `Projectile` 类**。
6. **标识定夺**：种类/状态类小枚举用 **int**；武器等外部标识用 **字符串 id**（详见 4.8）。
7. **朝向**：用**欧拉角（pitch/yaw，roll 恒 0）**，前端渲染时自行转四元数插值（详见 4.7）。
8. **内存**：每 tick 快照不设上限，极限加时 ~90 分钟约 200~250 MB，可接受；坚持 `float32`/`uint16` 紧凑类型即可。
9. **所有权**：`CSRoot` 唯一持有 `EntityStore` 的 `shared_ptr`；Loader 持非 const 灌数据，World/Scoreboard/POV 持 const 只读。节点不再按实体拆分，生命周期由 `CSRoot` 管理。
10. **线程**：解析线程后台写存储；前端在渲染线程按 tick 拉快照。`WorldState` 只做只读查询（`kThreadSafe=true`），不缓存游标状态。

---

## 4. 实体层设计（详细）

> 实体层 = 3D 比赛画面的数据来源（PRD F3 / F5 / F8）。是所有内容里最需要「逻辑在 C++、前端只渲染」的一层。

### 4.1 总体模型：存储 + 游标视图

CS2 demo 是 64 tick/s 的离散时间序列，且要求能随时 seek 回跳。因此实体层采用两层结构：

- **存储层（内部，不在对象树上）**：`EntityStore` 持有解析出的全部实体/事件的**不可变时间序列数据**。
- **查询层（对象树节点）**：`WorldState` 不挂实体子节点；`Invoke("SnapshotAt", tick)` 从 store 现算该 tick 的全量快照，`Snapshots` 批量返回连续帧。

```
                ┌─────────────────────────────────────────┐
                │  EntityStore（不可变，后台解析线程写入）      │
                │  PlayerRecord / WeaponRecord / ...        │
                └─────────────────────────────────────────┘
                                   ▲ 按 (实体id, tick) 查询
        ┌──────────────────────────┴──────────────────────┐
        │  WorldState（对象树节点）                          │
        │  SnapshotAt(tick) / Snapshots(startTick, count)   │
        │  → players / entities / recentKills / round/...   │
        └─────────────────────────────────────────────────┘
```

好处：seek 天然支持（查任意 tick 即可）、存储不可变无并发写冲突、`WorldState` 不持有可失效的实体节点状态。

### 4.2 基础类型

```cpp
using Tick     = std::uint32_t;
using EntityId = std::uint32_t;             // 业务内部自增 id，一场 demo 规模远小于 2^32
using WeaponId = std::string;               // 武器用字符串 id，见 4.8

enum class EntityKind : std::uint8_t { Player, Weapon, Grenade, C4 };   // int 传输
enum class Team       : std::uint8_t { None, CT, T };                    // int 传输
enum class GrenadeKind: std::uint8_t { HE, Flash, Smoke, Molotov, Decoy }; // int 传输
enum class C4Status   : std::uint8_t { Carried, Dropped, Planted, Defused, Exploded };   // int 传输

struct Vec3 { float x, y, z; };             // float32
struct ViewAngle { float pitch, yaw; };     // 欧拉角，roll 恒 0 不存
struct TickInterval { Tick begin; Tick end; };  // [begin, end)
```

### 4.3 实体数据（不再建实体节点）

实体数据只存在于 `EntityStore`；`Player` / `Weapon` / `Grenade` / `C4Bomb` 这些只读视图节点已移除。前端从 `World.SnapshotAt(tick)` 的 `players[]` / `entities[]` 数组按 id 渲染，短命实体按 `kind` 区分（1 Weapon / 2 Grenade / 3 C4）。

| 数据 | 关键字段 |
| --- | --- |
| `players[]` | `id` / `name` / `team` / `teamSlot` / `pos` / `view` / `alive` / `weapon` / KDA / 经济 / `hasDefuser` |
| `entities[]` | `id` / `kind` / `pos`（存活短命实体） |
| `c4` | 状态机 + 相位进度（安装/拆除/打断原因） |
| `recentKills[]` | `tick` / `killer` / `victim`（均为 id）/ `weapon` / `headshot` |
| `round` / `score` | 当前回合、截至 tick 的比分与 `roundSpans` |

> steamId 是 64 位整数，超过 JS `Number` 的 2^53 安全精度，按字符串传；前端只消费快照中的 id→name 映射，不直接依赖 steamId。

### 4.4 投掷物静态轨迹与 C4 相位

- `grenadePaths` 是全场静态数据通道（轨迹点/时序/烟球火区半径），前端按实体 id 指纹去重、懒加载；`GrenadeSpec` 不随 tick 变。
- C4 状态由 `c4.state` 与 `c4.phase` 输出：前者是携带/安放状态与落点/倒计时，后者是安装/拆除的相位进度与打断原因；都由事件 + 固定时长在 C++ 侧现算。
- 子弹/弹道不渲染，**不设 `Projectile` 类**（决策 5）。

### 4.5 实体显隐与生命周期

短命实体不再通过 `Connect/Disconnect` 子节点通知前端；`WorldState::SnapshotAt(tick)` 按 `EntityStore::Lifetimes()` 的存活区间过滤当前 tick 的实体，前端按快照 id 集合做增量 diff（新增则建渲染对象，消失则释放）。

### 4.6 数据流（前端本地时钟 + 批量快照）

```
前端 localTick = 锚点 + performance.now() 流逝 × tickrate × 倍速
  → 播放/暂停/seek/倍速只改本地变量
  → 当前 tick 命中 snapCache 则直接交付；未命中走 World.SnapshotAt(tick)
  → 缓存见底时异步 Invoke World.Snapshots({startTick, count})，预取连续帧
  → onUpdate(snap, state) 同步渲染（玩家 + 实体 + HUD）→ RAF 循环 renderer.render()
```

- **游标权威只有一个**：前端 `playback-feed.js` 的本地时钟；native 不发布播放节拍。
- `Snapshots` 单次上限 256 帧，前端一次预取 64 帧、阈值 16 帧补批；seek 清空缓存。
- 单帧 `SnapshotAt` 与批量 `Snapshots` 共用 `BuildSnapshotJson(tick)`，保证两条路径数据同构。

### 4.7 transform 朝向与插值边界（重要）

- **C++ 给**：离散 tick 的**精确 transform**，朝向用**欧拉角 pitch/yaw**（roll 恒 0，不存），贴合 demo 原始数据，最忠实、最省字节（8 字节）。
- **前端做**：相邻 tick 间的**插值/平滑渲染**；渲染平滑旋转时**前端自行把欧拉角转四元数做 slerp**（属渲染层职责，不算业务逻辑）。

这条边界不划清，会不自觉地把「四元数转换 + 渲染平滑」塞进 C++。

### 4.8 通道二进制编码方案（MessagePack）

**为什么选 MessagePack**：

1. 框架桥接协议（WebSocket → 前端）本身就是 MessagePack，通道数据作为 `bin` 类型**原样透传，无 Base64 膨胀**；
2. 前端 `iobject-js`（`client.ts`）已依赖 `@msgpack/msgpack`，**零新增依赖**；
3. C++ 侧用 `nlohmann::json::to_msgpack`（经 `shin_host` PUBLIC 暴露，零新增依赖；`msgpack11` 是 IObject 的 PRIVATE 依赖，业务层不可见）；
4. 比 JSON 紧凑，比手写 struct 易维护，比 FlatBuffers 零新增依赖。

**标识定夺规则（决策 6）**：

| 类别 | 用什么 | 例子 |
| --- | --- | --- |
| 种类/状态小枚举（3~5 种，稳定） | **int** | `EntityKind` / `Team` / `GrenadeKind` / `C4Status` |
| 外部标识、会扩展、或 demo 天然字符串 | **字符串 id** | 武器 `"weapon_ak47"`、地图名、steamId |

> steamId 是 64 位整数（17 位十进制），超过 JS `Number` 的 2^53 安全精度，**必须用字符串传**，否则前端 decode 丢精度。

**数值编码约定**：

- 通道载荷 = 一个 msgpack **map**，字段名作 string key；
- 坐标/角度用 **float32**（4 字节）而非 float64，省一半；
- 计数（tick、KDA、经济、实体 id）用 **uint32 / uint16** 紧凑类型；
- 批量数据（如比分板 rows、轨迹 points）用 **array** 一次性编码，减少 map 数量。

**`transform` 通道载荷示例**（msgpack 结构示意）：

```
map {
  "tick" : 8400                     (uint32)
  "pos"  : [1.25, 0.0, 3.48]        (float32 array)
  "view" : [-3.0, 90.0]             (float32 array, pitch/yaw)
}
```

### 4.9 内存评估（决策 8）

每 tick 快照，极端加时 ~90 分钟（34.5 万 tick）估算：

| 对象 | 计算 | 内存 |
| --- | --- | --- |
| 10 玩家 | 10 × ~35B × 34.5万 | ~121 MB |
| 投掷物（400 个） | 400 × 512 tick × 12B | ~2.5 MB |
| 掉落武器（100 个） | 100 × 1280 tick × 12B | ~1.5 MB |
| **原始数据合计** | | **~125 MB** |

乘结构对齐/容器开销 ≈ **200~250 MB**，现代桌面完全可接受（即便 2 小时也 ~300MB）。

> 关键：坚持 `float32`/`uint16` 紧凑类型，勿用 `double`/`int32`（会翻倍到 500MB+）。

### 4.10 节点职责：加载 / 查询 / 聚合 / 视角

| 节点 | 角色 | 职责 |
| --- | --- | --- |
| `DemoLoaderNode` | 装载 | `Load(path)` 后台解析并灌入 `EntityStore`；`progress` 事件带 `readTicks`/`maxTick` |
| `WorldState` | 查询 | 持 `const EntityStore*`，按 tick 现算 `SnapshotAt` / `Snapshots`；静态轨迹走 `grenadePaths` |
| `Scoreboard` | 聚合 | 从 `EntityStore` 末 tick / 回合数据产出 `final` / `summary` / `visible` |
| `CameraController` | 视角 | 观察目标与存活自动切换；命令 `Spectate(id)` |

**前端本地时钟**：播放/暂停/seek/倍速/回合导航全部收敛为「改本地变量」，native 不持有游标——避免多头状态打架。

**WorldState**（只读查询）：`EntityStore` 由 `CSRoot` 独占 `shared_ptr`，`WorldState` 只持 `const` 裸指针并按 tick 现算快照；不缓存旧节点状态，因此 `Clear()` 后重装载安全。

### 4.11 其余业务节点与域根

| 节点 | 文件 | 职责 | 通道 / 命令 |
| --- | --- | --- | --- |
| `DemoLoaderNode`（Loader） | `DemoLoaderNode.hpp` | demo 装载状态机与元信息 | `progress` / `meta`；命令 `Load(path)` |
| `Scoreboard` | `Scoreboard.hpp` | 玩家统计按队伍（CT/T）聚合，纯只读视图 | `final` / `summary` / `visible`；命令 `ToggleVisible` |
| `CameraController`（POV） | `CameraController.hpp` | 观察目标 + 存活自动切换 | `target`；命令 `Spectate(id)` |
| `CSRoot` | `CSRoot.hpp` | 域根：组合 Logger + 唯一持有 `shared_ptr<EntityStore>` + 挂业务子树 | 转发 `Invoke("Log")` |

**所有权约定**：`CSRoot` 唯一持有 `shared_ptr<EntityStore>`；其余节点只持裸指针（`DemoLoaderNode` 持非 const 用于灌入解析数据，World / Scoreboard / POV 等视图节点持 `const` 只读）。游标由前端本地时钟驱动，native 侧不再写入。生命周期由 `CSRoot` 的 shared_ptr 保证。

**装配时序**：`MakeRoot` 返回 `CSRoot` → 框架回调 `BindRuntime`（创建并挂载 World/Scoreboard/POV/Loader）→ 解析器灌数据进 `store()` → 前端等 `progress.done` 读 meta / Scoreboard，并按 tick Invoke `World.SnapshotAt` 开始播放。

**Scoreboard 与 POV 的分工**：玩家名点击切视角由前端直接调 `POV.Spectate(id)`，不走 Scoreboard（比分板只负责展示，无 SelectPlayer 命令）。

**击杀事件存储**：`KillEvent` 是稀疏事件流，存 `EntityStore::killEvents_`（非每 tick 快照），`RecentKills(tick, n)` 查最近 n 条。

---

## 5. 已解决记录

| 问题 | 结论 |
| --- | --- |
| 标识用 int 还是字符串 | 小枚举 int，外部标识（武器/steamId/地图）字符串 |
| 朝向欧拉角还是四元数 | C++ 发欧拉角 pitch/yaw，前端转四元数 |
| 每 tick 快照内存上限 | 不设上限，~250MB 可接受，坚持紧凑类型 |
| 子弹弹道 | 不渲染，不设 Projectile 类 |
| C4 状态 | 补 `Dropped`（掉落），去掉 `Exploding` |
| 弹药 | `clipAmmo` + `reserveMagazines`（弹匣系统），每 tick 快照 |
| 玩家颜色 | 记录 `teamSlot`（队伍内槽位），前端映射颜色 |
