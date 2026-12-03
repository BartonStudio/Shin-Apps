#pragma once

#include <nlohmann/json.hpp>

#include "EntityTypes.hpp"

// =============================================================================
// CS2 领域类型 → json 的适配（Vec3 / ViewAngle 来自 EntityTypes.hpp）。
// 通用 MessagePack 编码在 <MsgPack.hpp>，本文件不重复实现编码逻辑。
// =============================================================================

namespace demoviewer {

inline nlohmann::json ToJson(const Vec3& v) {
    return nlohmann::json::array({v.x, v.y, v.z});
}

inline nlohmann::json ToJson(const ViewAngle& a) {
    return nlohmann::json::array({a.pitch, a.yaw});
}

} // namespace demoviewer
