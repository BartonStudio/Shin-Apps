#pragma once

// =============================================================================
// Introspection.hpp —— IObject 对象的自描述能力（简版，人读元数据）
//
// 约定两个内置只读通道：
//   ReadData("__channel__") → msgpack 数组 [{name, desc}, ...]  本对象公开的数据通道
//   ReadData("__method__")  → msgpack 数组 [{name, desc}, ...]  本对象公开的 Invoke 方法
//
// 背景：IObject 协议（Connect/GetChildren/ReadData/Invoke...）没有反射操作，
// 通道名/方法名是鸭子类型的运行时 if 分支，外部无法枚举。本头提供统一约定，
// 让对象自己声明「想让人发现的」通道/方法，调试器读这两个通道即可自动填充下拉框。
//
// 设计取舍（简版）：只给 name + desc，是人读的提示，不做类型/schema 描述。
// 这些元数据不参与机器校验，真实能力以对象 ReadData/Invoke 的实现为准。
// 任何对象可选择不提供——读不到就是空数组，不影响功能。
// =============================================================================

#include <cstdint>
#include <initializer_list>
#include <span>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>

#include <iobject/IRuntimeObject.hpp>

namespace iobject::introspection {

struct Entry {
    std::string_view name;
    std::string_view desc;
};

/// 把 {name, desc} 表编码成 msgpack 数组交给 receiver（每项一个 map）。
/// 用法：在对象 ReadData 里：
///   if (channel == "__channel__") return iobject::introspection::Reply(receiver, {
///       {"final", "末 tick 全场战绩"},
///       ...
///   });
inline bool Reply(iobject::DataReceiver receiver, std::initializer_list<Entry> entries) {
    nlohmann::json arr = nlohmann::json::array();
    for (const Entry& e : entries) {
        arr.push_back({{"name", e.name}, {"desc", e.desc}});
    }
    const auto bytes = nlohmann::json::to_msgpack(arr);
    receiver(std::span<const std::uint8_t>(bytes.data(), bytes.size()));
    return true;
}

} // namespace iobject::introspection
