#pragma once

#include <iobject/IRuntimeObject.hpp>
#include <iobject/Runtime.hpp>
#include <Introspection.hpp>

#include <MsgPack.hpp>

#include "EntityStore.hpp"
#include "JsonAdapters.hpp"
#include "EntityTypes.hpp"

// =============================================================================
// 世界状态节点 —— tick → 该时刻完整世界快照的只读查询（架构文档 §4.1）
//
// 不拥有存储（持只读裸指针，所有权归 CSRoot 的 shared_ptr）。
// 游标权威在前端：外部 Invoke("SnapshotAt", tick) 按指定 tick 拉取全量快照，
// 整帧数据由 SnapshotAt 现算（玩家/短命实体/击杀/回合/计时），前端自己按 id 渲染。
// =============================================================================

namespace demoviewer {

class WorldState {
public:
    static constexpr bool kThreadSafe = true;
    /// 批量快照单次上限：防止一次 Invoke 塞爆消息通道 / 前端内存。
    static constexpr std::uint32_t kMaxBatchSnapshots = 256;

    explicit WorldState(const EntityStore* store) : store_(store) {}

    static void RegisterTypes(iobject::TypeBuilder<WorldState>& /*types*/) {}

    void BindRuntime(iobject::IRuntimeObject* self) { self_ = self; }

    const EntityStore& store() const { return *store_; }

    /// ---- 数据通道 ----
    /// grenadePaths：全量投掷物静态轨迹（spec 不随 tick 变，前端在投掷物
    /// 实体集合变化时拉取一次，画轨迹线/烟球/火区）。
    bool ReadData(iobject::DataChannelView channel, iobject::DataReceiver receiver) const {
        if (channel == "__channel__") return iobject::introspection::Reply(receiver, {
            {"grenadePaths", "全场投掷物静态轨迹（轨迹点/时序/烟球火区半径）"},
        });
        if (channel == "__method__") return iobject::introspection::Reply(receiver, {
            {"SnapshotAt", "按指定 tick 拉全量世界快照，args=msgpack uint32 tick"},
            {"Snapshots", "批量连续帧，args=msgpack {startTick, count}，返回快照数组"},
        });
        if (channel == "grenadePaths") return ReadGrenadePaths(receiver);
        return false;
    }

    // ---- 命令入口（前端 Invoke）----
    bool Invoke(iobject::MethodView method, iobject::ByteInput args, iobject::DataReceiver result) {
        if (method == "SnapshotAt") {
            // 前端本地时钟驱动：按指定 tick 拉全量世界快照（纯只读、不走游标、
            // 不发信号）。args = msgpack 无符号 tick。
            auto j = nlohmann::json::from_msgpack(args.begin(), args.end());
            if (j.is_number_unsigned()) {
                SnapshotAt(static_cast<Tick>(j.get<std::uint32_t>()), result);
                return true;
            }
            return false;
        }
        if (method == "Snapshots") {
            // 批量连续帧：args = msgpack {startTick: uint32, count: uint16}；
            // 返回 msgpack 数组 [snap(start), snap(start+1), ...]，每项与 SnapshotAt 同构。
            // 供前端缓冲预取（把每帧一次 IO 降到每 count 帧一次）；seek/未命中仍走单帧。
            auto j = nlohmann::json::from_msgpack(args.begin(), args.end());
            if (!j.is_object()) return false;
            auto itStart = j.find("startTick"), itCount = j.find("count");
            if (itStart == j.end() || itCount == j.end()) return false;
            if (!itStart->is_number_unsigned() || !itCount->is_number_unsigned()) return false;

            const Tick start = static_cast<Tick>(itStart->get<std::uint32_t>());
            const std::uint32_t count = itCount->get<std::uint32_t>();
            if (count == 0 || count > kMaxBatchSnapshots) return false;

            nlohmann::json arr = nlohmann::json::array();
            for (std::uint32_t i = 0; i < count; ++i) {
                arr.push_back(BuildSnapshotJson(start + i));
            }
            shin::host::SendBytes(shin::host::EncodeMsgPack(arr), result);
            return true;
        }
        return false;
    }

private:
    /// 指定 tick 时刻的世界快照：在场玩家（位姿/武器/KDA/经济）+ 存活短命实体
    /// + 最近击杀。team 编码：0=None 1=CT 2=T；kind：0=Player 1=Weapon
    /// 2=Grenade 3=C4（EntityKind 原值）。killer/victim 只给 id，
    /// 前端用 snapshot.players 的 id→name 映射还原名字。
    bool SnapshotAt(Tick tick, iobject::DataReceiver receiver) const {
        shin::host::SendBytes(shin::host::EncodeMsgPack(BuildSnapshotJson(tick)), receiver);
        return true;
    }

    /// 纯函数：指定 tick 的单帧快照 JSON。单帧 SnapshotAt 与批量 Snapshots 共用，
    /// 不碰 receiver / 不编码，保证两条路径加工逻辑完全一致。
    nlohmann::json BuildSnapshotJson(Tick tick) const {
        const auto ws = store_->SnapshotAt(tick);

        nlohmann::json players = nlohmann::json::array();
        for (const auto& p : ws.players) {
            players.push_back({
                {"id", p.id},
                {"name", p.identity ? p.identity->name : std::string{}},
                {"team", p.identity ? static_cast<int>(p.identity->team) : 0},
                {"teamSlot", p.identity ? p.identity->teamSlot : std::uint8_t{0}},
                {"pos", ToJson(p.snap->pos)},
                {"view", ToJson(p.snap->view)},
                {"alive", p.snap->alive},
                {"health", p.snap->health},
                {"armor", p.snap->armor},
                {"weapon", p.weapon},
                {"kills", p.snap->kills}, {"deaths", p.snap->deaths},
                {"assists", p.snap->assists}, {"money", p.snap->money},
                {"clipAmmo", p.snap->clipAmmo},
                {"reserveMagazines", p.snap->reserveMagazines},
                {"duck", p.snap->duck},
                {"hasDefuser", p.snap->hasDefuser},
                {"utilCounts", std::vector<int>{p.snap->utilCounts[0], p.snap->utilCounts[1],
                                                p.snap->utilCounts[2], p.snap->utilCounts[3],
                                                p.snap->utilCounts[4]}},
            });
        }

        nlohmann::json entities = nlohmann::json::array();
        for (const auto& e : ws.entities) {
            nlohmann::json entry = {
                {"id", e.id},
                {"kind", static_cast<int>(e.kind)},
                {"pos", ToJson(e.transform->pos)},
            };
            // 投掷物：子类型（GrenadeKind：0 HE 1 Flash 2 Smoke 3 Molotov 4 Decoy）
            // + 投掷者（前端映射名字/队伍色）。
            if (e.kind == EntityKind::Grenade) {
                if (const GrenadeSpec* gs = store_->GrenadeSpecAt(e.id)) {
                    entry["grenade"] = {
                        {"sub", static_cast<int>(gs->kind)},
                        {"thrower", gs->thrower},
                    };
                }
            }
            // C4：状态机当前态（C4Status：0 Carried 1 Dropped 2 Planted 3 Defused
            // 4 Exploded）；explodeTick 按 tick 历史化（C4Spec 是整场单例，
            // 直接给会读到未来回合的爆炸终点——实测播放历史 plant 显示 25:11）。
            else if (e.kind == EntityKind::C4) {
                if (const C4Spec* cs = store_->C4SpecAt(e.id)) {
                    // C4 动作相位（安装中/拆除中进度条），前端直接读、无需二次加工。
                    const auto phase = store_->C4PhaseAt(tick);
                    entry["c4"] = {
                        {"status", static_cast<int>(store_->C4StatusAt(e.id, tick))},
                        {"carrier", cs->carrier},
                        {"explodeTick", store_->C4ExplodeTickAt(e.id, tick)},
                        {"phase", {
                            {"state", static_cast<int>(phase.phase)},
                            {"actor", phase.actor},
                            {"progress", phase.progress},
                            {"remainingSec", phase.remainingSec},
                            {"hasKit", phase.hasKit},
                        }},
                    };
                }
            }
            entities.push_back(std::move(entry));
        }

        nlohmann::json kills = nlohmann::json::array();
        for (const auto& k : ws.recentKills) {
            kills.push_back({
                {"tick", k.tick},
                {"killer", k.killer},
                {"victim", k.victim},
                {"weapon", k.weapon},
                {"headshot", k.headshot},
            });
        }

        // 回合上下文：当前 tick 所在回合（HUD 的 ROUND N 与剩余时间）。
        // 取最后一个 startTick <= tick 的回合；tick 落在回合间隙（加时/中场）时
        // winnerTeam 已定、endTick 已过——剩余时间钳到 0。
        nlohmann::json round = nlohmann::json::value_t::null;
        for (const RoundSpan& r : store_->Rounds()) {
            if (r.startTick > tick) break;
            round = {
                {"index", r.index},
                {"startTick", r.startTick},
                {"endTick", r.endTick},
                {"liveStartTick", r.liveStartTick},
                {"liveEndTick", r.liveEndTick},
                {"winnerTeam", r.winnerTeam},
            };
        }

        // 比分：截至当前 tick 已分出胜负的回合数（HUD 比分条实时跟随）。
        // 判断边界用 liveEndTick（round_end 事件时刻 = 胜负已定），而非 endTick
        // （= 下一回合开始前一刻）——否则结算间隙里比分迟迟不出（视觉上「比分没更新」）。
        std::uint16_t ctWins = 0, tWins = 0;
        for (const RoundSpan& r : store_->Rounds()) {
            if (r.liveEndTick == 0 || r.liveEndTick > tick) continue;
            if (r.winnerTeam == 2) ++tWins;
            else if (r.winnerTeam == 3) ++ctWins;
        }

        // 计时器（下沉到 native，前端只读不再算）：当前 tick 应显示的剩余秒数 + 模式。
        // 优先级：C4 已安放 → 炸弹倒计时（bomb）；否则按回合阶段（freeze/live/over）。
        // TICKRATE 固定 64（与 DemoLoader 的 durationSec = maxTick/64 同源）。
        constexpr double kTickRate = 64.0;
        constexpr double kRoundTimeSec = 115.0;   // CS2 竞技回合时长 1:55（demo 事件无此字段）
        std::string timerMode = "over";
        double timerSec = 0.0;

        // C4 Planted → 炸弹倒计时（爆炸终点按 tick 历史化，见 C4ExplodeTickAt；
        // 返回 0 = 无生效中的 plant，兜底走回合计时）。
        const Tick explodeAt = store_->C4ExplodeTickAt(kC4EntityId, tick);
        if (explodeAt > tick && store_->C4StatusAt(kC4EntityId, tick) == C4Status::Planted) {
            timerMode = "bomb";
            timerSec = static_cast<double>(explodeAt - tick) / kTickRate;
        } else if (round.is_object()) {
            const Tick liveStart = round["liveStartTick"].get<Tick>();
            const Tick liveEnd = round["liveEndTick"].get<Tick>();
            if (tick < liveStart) {
                // 准备阶段（冻结）：准备倒计时
                timerMode = "freeze";
                timerSec = static_cast<double>(liveStart - tick) / kTickRate;
            } else if (liveEnd == 0 || tick < liveEnd) {
                // 开打阶段：1:55 回合倒计时（liveEnd 缺失时按满时长倒数）
                timerMode = "live";
                timerSec = kRoundTimeSec - static_cast<double>(tick - liveStart) / kTickRate;
            } else {
                // 结算阶段（round_end 之后）：归零
                timerMode = "over";
                timerSec = 0.0;
            }
        }

        // 整场回合起始 tick 列表（供前端进度条画回合刻度标记，快速切回合）。
        // 数据量小（~22 项），每帧随快照带一次无感。
        nlohmann::json rounds = nlohmann::json::array();
        for (const RoundSpan& r : store_->Rounds()) {
            rounds.push_back({{"index", r.index}, {"startTick", r.startTick}});
        }

        return nlohmann::json{
            {"tick", tick},
            {"maxTick", store_->MaxTick()},
            {"round", std::move(round)},
            {"rounds", std::move(rounds)},
            {"timerMode", timerMode},
            {"timerSec", timerSec},
            {"score", {{"t", tWins}, {"ct", ctWins}}},
            {"players", std::move(players)},
            {"entities", std::move(entities)},
            {"recentKills", std::move(kills)},
        };
    }

    bool ReadGrenadePaths(iobject::DataReceiver receiver) const {
        nlohmann::json paths = nlohmann::json::object();
        for (const auto& lt : store_->Lifetimes()) {
            if (lt.kind != EntityKind::Grenade) continue;
            const EntityId id = lt.id;
            const GrenadeSpec* gs = store_->GrenadeSpecAt(id);
            if (!gs) continue;
            nlohmann::json traj = nlohmann::json::array();
            for (const Vec3& p : gs->trajectoryPoints) traj.push_back(ToJson(p));
            nlohmann::json ticks = nlohmann::json::array();
            for (const Tick t : gs->trajectoryTicks) ticks.push_back(t);
            nlohmann::json fire = nlohmann::json::array();
            for (const Vec3& p : gs->fireArea) fire.push_back(ToJson(p));
            paths[std::to_string(id)] = {
                {"sub", static_cast<int>(gs->kind)},
                {"thrower", gs->thrower},
                {"trajectory", std::move(traj)},
                {"trajectoryTicks", std::move(ticks)},
                {"radius", gs->effectRadius},
                {"fireArea", std::move(fire)},
            };
        }
        shin::host::SendBytes(shin::host::EncodeMsgPack(nlohmann::json{{"paths", std::move(paths)}}), receiver);
        return true;
    }

    const EntityStore* store_ = nullptr;
    iobject::IRuntimeObject* self_ = nullptr;
};

} // namespace demoviewer
