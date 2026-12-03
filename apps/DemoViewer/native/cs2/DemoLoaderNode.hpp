#pragma once

#include <atomic>
#include <mutex>
#include <string>
#include <thread>

#include <nlohmann/json.hpp>

#include <iobject/IRuntimeObject.hpp>
#include <iobject/Runtime.hpp>
#include <iobject/Executor.hpp>
#include <Introspection.hpp>

#include <MsgPack.hpp>

#include "DemoLoader.hpp"
#include "EntityStore.hpp"

// =============================================================================
// DemoLoaderNode —— 解析装载的 IObject 节点（挂 CSRoot 下 "Loader"）
//
// 职责：命令入口 + 进度状态机，不做重活（重活在 DemoLoader 纯域类里，
// 后台 std::jthread 执行 —— 对应 EntityStore「后台解析线程写入」的约定）。
//
// 前端协议：
//   Invoke("Load", "path.dem")        开始装载（装载中重复调用返回 false）
//   ReadData("progress") → {stage, step, readTicks, done, lastError, mapName, maxTick, fileSizeBytes}
//   ReadData("meta")     → {mapName, maxTick, durationSec, fileSizeBytes}
//   完成后前端订阅 "progress" 事件拿 done（§装配顺序）。
// =============================================================================

namespace demoviewer {

class DemoLoaderNode {
public:
    static constexpr bool kThreadSafe = true;

    explicit DemoLoaderNode(EntityStore* store) : store_(store) {}

    ~DemoLoaderNode() {
        if (worker_.joinable()) worker_.join();
    }

    static void RegisterTypes(iobject::TypeBuilder<DemoLoaderNode>& /*types*/) {}

    void BindRuntime(iobject::IRuntimeObject* self) { self_ = self; }

    // ---- 数据通道 ----
    // 注意：必须是 const —— IObject 框架的 readData 回调签名为 const void*，
    // 非 const 成员会被静默忽略，桥层表现为「对象拒绝读取通道」。
    bool ReadData(iobject::DataChannelView channel, iobject::DataReceiver receiver) const {
        if (channel == "__channel__") return iobject::introspection::Reply(receiver, {
            {"progress", "装载进度事件后的完整状态（stage/step/done/lastError/地图/tick/大小）"},
            {"meta", "装载完成的元信息（地图/maxTick/时长/文件大小）"},
        });
        if (channel == "__method__") return iobject::introspection::Reply(receiver, {
            {"Load", "开始装载 demo，args=msgpack 文件路径字符串"},
        });
        if (channel == "progress") return ReadProgress(receiver);
        if (channel == "meta") return ReadMeta(receiver);
        return false;
    }

    // ---- 命令入口 ----
    bool Invoke(iobject::MethodView method, iobject::ByteInput args, iobject::DataReceiver result) {
        if (method == "Load") {
            auto j = nlohmann::json::from_msgpack(args.begin(), args.end());
            if (!j.is_string()) return false;
            const bool started = StartLoad(j.get<std::string>());
            if (started) result(iobject::ByteView{});
            return started;
        }
        return false;
    }

private:
    bool StartLoad(const std::string& path) {
        std::lock_guard<std::mutex> lock(loadMutex_);
        if (loading_.load(std::memory_order_acquire)) return false;

        // 重置状态 + 清空 store（支持换一个 demo 重新装载）
        {
            std::lock_guard<std::mutex> m(metaMutex_);
            mapName_.clear();
            maxTick_ = 0;
            fileSizeBytes_ = 0;
            lastError_.clear();
            readTicks_.store(0, std::memory_order_release);
            progressMaxTick_.store(0, std::memory_order_release);
        }
        // 清空上一场的全部装载产物（无此调用则回合/击杀累加，比分翻倍）
        store_->Clear();
        stage_.store(static_cast<std::uint8_t>(LoadStage::Parsing), std::memory_order_release);
        loading_.store(true, std::memory_order_release);

        if (worker_.joinable()) worker_.join();
        worker_ = std::jthread([this, path]() {
            DemoMeta meta;
            std::string err;
            auto onProgress = [this](LoadStage stage, const char* step, Tick readTicks) {
                stage_.store(static_cast<std::uint8_t>(stage), std::memory_order_release);
                step_.store(step ? step : "", std::memory_order_release);
                readTicks_.store(readTicks, std::memory_order_release);
                // maxTick_ 要等 Load 返回后才写回元信息；Filling 阶段先从 store 取
                // （DemoLoader::Load 开头已 SetMaxTick），供前端实时算百分比。
                progressMaxTick_.store(store_->MaxTick(), std::memory_order_release);
                // 解析线程不能直接 Publish（IObject 线程亲和：只能在循环线程操作），
                // 经 iobject::Post 把推送封回循环线程执行。
                iobject::Post([this]() { PublishProgress(); });
            };
            const bool ok = DemoLoader::Load(path, *store_, meta, onProgress, err);
            {
                std::lock_guard<std::mutex> m(metaMutex_);
                if (ok) {
                    mapName_ = meta.mapName;
                    maxTick_ = meta.maxTick;
                    fileSizeBytes_ = meta.fileSizeBytes;
                } else {
                    lastError_ = err;
                }
            }
            stage_.store(static_cast<std::uint8_t>(
                             ok ? LoadStage::Done : LoadStage::Error),
                         std::memory_order_release);
            loading_.store(false, std::memory_order_release);
            // done/error 都发一次，前端据此装配/提示（同样封回循环线程）。
            iobject::Post([this]() { PublishProgress(); });
        });
        return true;
    }

    // 在【循环线程】发布进度事件（由 iobject::Post 封回，绝不在解析线程直接调）。
    // 用 EventPayloadData 自带载荷，前端订阅 "progress" 事件即可拿到字节，无需再 ReadData。
    void PublishProgress() {
        if (!self_) return;
        const auto stage = static_cast<LoadStage>(stage_.load(std::memory_order_acquire));
        const char* step = step_.load(std::memory_order_acquire);
        nlohmann::json j = {
            {"stage", StageName(stage)},
            {"step", step ? step : ""},
            {"readTicks", readTicks_.load(std::memory_order_acquire)},
            {"maxTick", progressMaxTick_.load(std::memory_order_acquire)},
            {"done", stage == LoadStage::Done},
            {"failed", stage == LoadStage::Error},
        };
        self_->Publish(
            "progress",
            iobject::Runtime::make<iobject::EventPayloadData>(shin::host::EncodeMsgPack(j)),
            true);
    }

    bool ReadProgress(iobject::DataReceiver receiver) const {
        const auto stage = static_cast<LoadStage>(stage_.load(std::memory_order_acquire));
        const char* step = step_.load(std::memory_order_acquire);
        std::string mapName, lastError;
        Tick maxTick = 0;
        std::uint64_t fileSizeBytes = 0;
        {
            std::lock_guard<std::mutex> m(metaMutex_);
            mapName = mapName_;
            maxTick = maxTick_;
            fileSizeBytes = fileSizeBytes_;
            lastError = lastError_;
        }
        nlohmann::json j = {
            {"stage", StageName(stage)},
            {"step", step ? step : ""},
            {"readTicks", readTicks_.load(std::memory_order_acquire)},
            {"done", stage == LoadStage::Done},
            {"failed", stage == LoadStage::Error},
            {"lastError", lastError},
            {"mapName", mapName},
            {"maxTick", maxTick},
            {"fileSizeBytes", fileSizeBytes},
        };
        shin::host::SendBytes(shin::host::EncodeMsgPack(j), receiver);
        return true;
    }

    bool ReadMeta(iobject::DataReceiver receiver) const {
        std::lock_guard<std::mutex> m(metaMutex_);
        nlohmann::json j = {
            {"mapName", mapName_},
            {"maxTick", maxTick_},
            {"durationSec", static_cast<float>(maxTick_) / 64.0f},
            {"fileSizeBytes", fileSizeBytes_},
        };
        shin::host::SendBytes(shin::host::EncodeMsgPack(j), receiver);
        return true;
    }

    static const char* StageName(LoadStage s) {
        switch (s) {
            case LoadStage::Idle:    return "idle";
            case LoadStage::Parsing: return "parsing";
            case LoadStage::Filling: return "filling";
            case LoadStage::Done:    return "done";
            case LoadStage::Error:   return "error";
        }
        return "idle";
    }

    EntityStore* store_ = nullptr;
    iobject::IRuntimeObject* self_ = nullptr;

    std::mutex loadMutex_;
    std::jthread worker_;
    std::atomic<bool> loading_{false};

    // 进度状态（worker 写 / 主线程读，atomic 即可）
    std::atomic<std::uint8_t> stage_{static_cast<std::uint8_t>(LoadStage::Idle)};
    // 细步骤标签（LoadStep::* 字符串字面量，静态生命周期，atomic 指针安全）
    std::atomic<const char*> step_{nullptr};
    // 已读 tick 数（player-frames 阶段每 1% 上报，前端算百分比）
    std::atomic<Tick> readTicks_{0};
    // 实时的 maxTick（Load 开头已写入 store，前端算百分比用；metaMutex_ 的 maxTick_ 要等完成才写）
    std::atomic<Tick> progressMaxTick_{0};

    // 结果元信息（worker 写 / 主线程读；const ReadData 里要 lock → mutable）
    mutable std::mutex metaMutex_;
    std::string mapName_;
    Tick maxTick_ = 0;
    std::uint64_t fileSizeBytes_ = 0;
    std::string lastError_;
};

} // namespace demoviewer
