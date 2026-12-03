#pragma once

#include <cstdint>
#include <string>

#include <nlohmann/json.hpp>

#include <iobject/IRuntimeObject.hpp>
#include <iobject/Runtime.hpp>
#include <Introspection.hpp>

#include <MsgPack.hpp>

#include "EntityStore.hpp"
#include "EntityTypes.hpp"

// =============================================================================
// 比分板 —— 纯聚合视图（PRD F6）
//
// 把 EntityStore 里各玩家的统计按队伍（CT/T）聚合，前端只渲染表格。
// 经济/KDA/ADR 等统计都在 C++ 侧算好。命令只有 ToggleVisible（显隐状态由 C++ 持有）。
// 玩家名可点击切视角：前端直接调 POV.Spectate，不走比分板。
// =============================================================================

namespace demoviewer {

class Scoreboard {
public:
    static constexpr bool kThreadSafe = true;

    explicit Scoreboard(const EntityStore* store) : store_(store) {}

    static void RegisterTypes(iobject::TypeBuilder<Scoreboard>& /*types*/) {}

    void BindRuntime(iobject::IRuntimeObject* self) { self_ = self; }

    bool ReadData(iobject::DataChannelView channel, iobject::DataReceiver receiver) const {
        if (channel == "__channel__") return iobject::introspection::Reply(receiver, {
            {"final", "末 tick 全场战绩（CT/T 各玩家 KDA/ADR/经济）"},
            {"summary", "整场比分 + 回合区间 roundSpans + 地图/maxTick"},
            {"visible", "战绩板当前是否可见"},
        });
        if (channel == "__method__") return iobject::introspection::Reply(receiver, {
            {"ToggleVisible", "切换战绩板可见性，无参数"},
        });
        // 战绩卡片的整场最终统计（末 tick 快照，与回合比分对齐）
        if (channel == "final") return ReadRowsAt(store_->MaxTick(), receiver);
        if (channel == "visible") return ReadVisible(receiver);
        if (channel == "summary") return ReadSummary(receiver);
        return false;
    }

    bool Invoke(iobject::MethodView method, iobject::ByteInput args, iobject::DataReceiver result) {
        (void)args;
        if (method == "ToggleVisible") {
            visible_ = !visible_;
            result(iobject::ByteView{});
            return true;
        }
        return false;
    }

private:
    bool ReadVisible(iobject::DataReceiver receiver) const {
        shin::host::SendBytes(shin::host::EncodeMsgPack(nlohmann::json{{"visible", visible_}}), receiver);
        return true;
    }

    /// 整场比分（File Loaded 卡片 / HUD 比分条）：按回合胜方累计。
    /// roundSpans 顺带把每回合区间暴露给前端（进度条刻度 + 上/下一回合跳转）。
    bool ReadSummary(iobject::DataReceiver receiver) const {
        std::uint16_t ct = 0, t = 0;
        std::uint32_t rounds = 0;
        nlohmann::json spans = nlohmann::json::array();
        for (const RoundSpan& r : store_->Rounds()) {
            if (r.winnerTeam == 2) ++t;
            else if (r.winnerTeam == 3) ++ct;
            if (r.winnerTeam != 0) ++rounds;
            spans.push_back({
                {"index", r.index},
                {"startTick", r.startTick},
                {"endTick", r.endTick},
                {"liveStartTick", r.liveStartTick},
            });
        }
        nlohmann::json j = {
            {"ct", ct},
            {"t", t},
            {"rounds", rounds},
            {"total", store_->Rounds().size()},
            {"mapName", store_->MapName()},
            {"maxTick", store_->MaxTick()},
            {"roundSpans", std::move(spans)},
        };
        shin::host::SendBytes(shin::host::EncodeMsgPack(j), receiver);
        return true;
    }

    bool ReadRowsAt(Tick tick, iobject::DataReceiver receiver) const {
        nlohmann::json ct = nlohmann::json::array();
        nlohmann::json t = nlohmann::json::array();
        for (EntityId id : store_->PlayerIds()) {
            const PlayerIdentity* ident = store_->IdentityAt(id);
            const PlayerSnapshot* s = store_->PlayerAt(id, tick);
            nlohmann::json row = {
                {"id", id},
                {"name", ident ? ident->name : std::string{}},
                {"teamSlot", ident ? ident->teamSlot : std::uint8_t{0}},
                {"kills", s ? s->kills : std::uint16_t{0}},
                {"deaths", s ? s->deaths : std::uint16_t{0}},
                {"assists", s ? s->assists : std::uint16_t{0}},
                {"adr", s ? s->adr : 0.0f},
                {"money", s ? s->money : std::uint16_t{0}},
                {"alive", s ? s->alive : false}
            };
            if (ident && ident->team == Team::CT) {
                ct.push_back(std::move(row));
            } else {
                t.push_back(std::move(row));
            }
        }
        shin::host::SendBytes(shin::host::EncodeMsgPack(nlohmann::json{{"ct", std::move(ct)}, {"t", std::move(t)}}), receiver);
        return true;
    }

    const EntityStore* store_;
    iobject::IRuntimeObject* self_ = nullptr;
    bool visible_ = true;
};

} // namespace demoviewer
