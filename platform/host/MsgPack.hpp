#pragma once

#include <cstdint>
#include <span>
#include <vector>

#include <nlohmann/json.hpp>

// =============================================================================
// 通道数据编码辅助（平台级通用工具，不依赖任何 app 领域类型）
//
// 用 nlohmann::json::to_msgpack 而不是 msgpack11：
//   - msgpack11 是 IObject 的 PRIVATE 依赖，业务层拿不到头文件；
//   - nlohmann/json 经 shin_host PUBLIC 暴露，输出标准 MessagePack；
//   - 前端 iobject-js 已依赖 @msgpack/msgpack，可直接 decode。
// =============================================================================

namespace shin::host {

/// 把 nlohmann::json 编码成 MessagePack 二进制字节。
inline std::vector<std::uint8_t> EncodeMsgPack(const nlohmann::json& value) {
    return nlohmann::json::to_msgpack(value);
}

/// 把字节视图交给 IObject 的 DataReceiver（字节仅在 receiver 调用期间有效）。
template <typename Receiver>
inline void SendBytes(const std::vector<std::uint8_t>& bytes, Receiver&& receiver) {
    receiver(std::span<const std::uint8_t>(bytes.data(), bytes.size()));
}

} // namespace shin::host
