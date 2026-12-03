#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "AudioNode.hpp"

#include <windows.h>
#include <mmsystem.h>

#include <algorithm>
#include <cctype>
#include <cwchar>
#include <cwctype>
#include <exception>
#include <filesystem>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>

#include <Introspection.hpp>

#include <MsgPack.hpp>

namespace shin::host {

AudioNode::~AudioNode() { CloseCurrent(); }

bool AudioNode::ReadData(iobject::DataChannelView channel, iobject::DataReceiver receiver) const {
    if (channel == "__channel__") {
        return iobject::introspection::Reply(receiver, {
            {"status", "播放状态（mode/lengthMs/positionMs/volume/file/lastError）"},
        });
    }
    if (channel == "__method__") {
        return iobject::introspection::Reply(receiver, {
            {"Play", "从头重新播放 resource 目录下的 mp3，args=msgpack 文件路径字符串"},
            {"Pause", "暂停当前播放（仅 playing 状态可用）"},
            {"Resume", "从暂停处继续（仅 paused 状态可用；未暂停时返回失败）"},
            {"Stop", "停止并关闭当前播放"},
            {"SetVolume", "设置音量，args=msgpack 0..100 整数或 {\"volume\": n}"},
            {"Status", "读取当前播放状态，返回 msgpack"},
        });
    }
    if (channel == "status") {
        SendBytes(EncodeMsgPack(BuildStatus()), receiver);
        return true;
    }
    return false;
}

bool AudioNode::Invoke(iobject::MethodView method, iobject::ByteInput args, iobject::DataReceiver result) {
    if (method == "Play") return Play(args, result);
    if (method == "Pause") return Pause(result);
    if (method == "Resume") return Resume(result);
    if (method == "Stop") return Stop(result);
    if (method == "SetVolume") return SetVolume(args, result);
    if (method == "Status") {
        SendBytes(EncodeMsgPack(BuildStatus()), result);
        return true;
    }
    return false;
}

std::wstring AudioNode::Alias() {
    static const std::wstring value = L"shin_audio_" + std::to_wstring(GetCurrentProcessId());
    return value;
}

std::wstring AudioNode::Utf8ToWide(const std::string& value) {
    const int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                                      value.c_str(), -1, nullptr, 0);
    if (n <= 0) return {};
    std::wstring wide(static_cast<std::size_t>(n) - 1, L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                        value.c_str(), -1, wide.data(), n);
    return wide;
}

std::string AudioNode::WideToUtf8(const std::wstring& value) {
    const int n = WideCharToMultiByte(CP_UTF8, 0, value.c_str(), -1,
                                      nullptr, 0, nullptr, nullptr);
    if (n <= 0) return {};
    std::string utf8(static_cast<std::size_t>(n) - 1, '\0');
    WideCharToMultiByte(CP_UTF8, 0, value.c_str(), -1,
                        utf8.data(), n, nullptr, nullptr);
    return utf8;
}

// weakly_canonical 可能带回 \\?\ 扩展路径前缀，MCI 不接受，先剥掉。
std::wstring AudioNode::ToMciPath(const std::filesystem::path& path) {
    std::wstring value = path.wstring();
    constexpr std::wstring_view prefix = L"\\\\?\\";
    if (value.rfind(prefix, 0) == 0) value.erase(0, prefix.size());
    return value;
}

// 部署时按 exe 目录向上找 resource；开发期回退到仓库固定路径。
std::filesystem::path AudioNode::FindResourceRoot() {
    std::vector<std::filesystem::path> candidates;
    wchar_t exe[MAX_PATH] = {};
    const DWORD n = GetModuleFileNameW(nullptr, exe, MAX_PATH);
    if (n > 0 && n < MAX_PATH) {
        const std::filesystem::path dir = std::filesystem::path(exe).parent_path();
        candidates.push_back(dir / "resource");
        candidates.push_back(dir.parent_path() / "resource");
        candidates.push_back(dir.parent_path().parent_path() / "resource");
        candidates.push_back(dir.parent_path().parent_path().parent_path() / "resource");
    }
    candidates.emplace_back("D:/workfolder/Shin-Apps/resource");

    std::error_code ec;
    for (const auto& candidate : candidates) {
        const auto canonical = std::filesystem::weakly_canonical(candidate, ec);
        if (!ec && std::filesystem::is_directory(canonical, ec)) return canonical;
        ec.clear();
    }
    return candidates.back();
}

bool AudioNode::IsUnderRoot(const std::filesystem::path& file,
                            const std::filesystem::path& root) {
    std::wstring f = file.wstring();
    std::wstring r = root.wstring();
    while (!r.empty() && (r.back() == L'\\' || r.back() == L'/')) r.pop_back();
    if (f.size() <= r.size()) return false;
    if (_wcsnicmp(f.c_str(), r.c_str(), r.size()) != 0) return false;
    return f[r.size()] == L'\\' || f[r.size()] == L'/';
}

bool AudioNode::ResolvePath(const std::string& input, std::filesystem::path& out) const {
    std::error_code ec;
    const auto root = FindResourceRoot();
    const auto candidate = std::filesystem::weakly_canonical(
        std::filesystem::path(Utf8ToWide(input)), ec);
    if (ec || !IsUnderRoot(candidate, root)) {
        lastError_ = "路径不在 resource 白名单内: " + input;
        return false;
    }
    std::wstring ext = candidate.extension().wstring();
    std::transform(ext.begin(), ext.end(), ext.begin(), [](wchar_t c) {
        return static_cast<wchar_t>(std::towlower(c));
    });
    if (ext != L".mp3") {
        lastError_ = "只支持 mp3 文件: " + input;
        return false;
    }
    out = candidate;
    return true;
}

bool AudioNode::RunMci(const std::wstring& command, std::wstring* out,
                       bool recordError) const {
    wchar_t buffer[512] = {};
    const MCIERROR err = mciSendStringW(
        command.c_str(), buffer, static_cast<UINT>(sizeof(buffer) / sizeof(buffer[0])), nullptr);
    if (err != 0) {
        if (recordError) {
            wchar_t text[512] = {};
            if (mciGetErrorStringW(err, text,
                    static_cast<UINT>(sizeof(text) / sizeof(text[0]))) != 0) {
                lastError_ = WideToUtf8(text) + " [" + WideToUtf8(command) + "]";
            } else {
                lastError_ = "MCI error " + std::to_string(err);
            }
        }
        return false;
    }
    if (out != nullptr) *out = buffer;
    return true;
}

// 当前 MCI 模式，统一小写，未打开时为 idle。
std::string AudioNode::CurrentMode() const {
    if (!open_) return "idle";
    std::wstring mode;
    if (!RunMci(L"status " + Alias() + L" mode", &mode, false)) return "stopped";
    std::string text = WideToUtf8(mode);
    std::transform(text.begin(), text.end(), text.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
    });
    return text;
}

// 查询 status <alias> <field> 的毫秒数；查询失败返回 0。
std::uint64_t AudioNode::QueryMs(const wchar_t* field) const {
    if (!open_) return 0;
    std::wstring value;
    if (!RunMci(L"status " + Alias() + L" " + field, &value, false)) return 0;
    try {
        return std::stoull(value);
    } catch (...) {
        return 0;
    }
}

void AudioNode::CloseCurrent() {
    if (open_) {
        RunMci(L"stop " + Alias(), nullptr, false);
        RunMci(L"close " + Alias(), nullptr, false);
        open_ = false;
    }
    currentFile_.clear();
}

nlohmann::json AudioNode::BuildStatus() const {
    const std::string mode = CurrentMode();
    const std::uint64_t lengthMs = QueryMs(L"length");
    const std::uint64_t positionMs = QueryMs(L"position");
    return {
        {"mode", mode},
        {"lengthMs", lengthMs},
        {"positionMs", positionMs},
        {"volume", volume_},
        {"file", currentFile_},
        {"lastError", lastError_},
    };
}

bool AudioNode::Play(iobject::ByteInput args, iobject::DataReceiver result) {
    nlohmann::json request;
    try {
        request = nlohmann::json::from_msgpack(args.begin(), args.end());
    } catch (const std::exception& e) {
        lastError_ = std::string("Play 参数不是合法 msgpack: ") + e.what();
        return false;
    }
    if (!request.is_string()) {
        lastError_ = "Play 参数必须是 mp3 路径字符串";
        return false;
    }

    std::filesystem::path path;
    if (!ResolvePath(request.get<std::string>(), path)) return false;

    CloseCurrent();
    if (!RunMci(L"open \"" + ToMciPath(path) + L"\" type mpegvideo alias " + Alias())) {
        return false;
    }
    open_ = true;
    if (!RunMci(L"setaudio " + Alias() + L" volume to " + std::to_wstring(volume_ * 10))) {
        CloseCurrent();
        return false;
    }
    if (!RunMci(L"play " + Alias())) {
        CloseCurrent();
        return false;
    }
    // MSVC 下 path::string() 是系统 ANSI 窄编码（中文 Windows=GBK），
    // nlohmann/msgpack 按 UTF-8 处理，必须用 u8string() 否则 Python 解码失败。
    const std::u8string utf8Name = path.filename().u8string();
    currentFile_.assign(reinterpret_cast<const char*>(utf8Name.data()), utf8Name.size());
    lastError_.clear();
    result(iobject::ByteView{});
    return true;
}

bool AudioNode::Stop(iobject::DataReceiver result) {
    CloseCurrent();
    lastError_.clear();
    result(iobject::ByteView{});
    return true;
}

bool AudioNode::Pause(iobject::DataReceiver result) {
    const std::string mode = CurrentMode();
    if (mode != "playing") {
        lastError_ = (mode == "paused")
            ? "已经处于暂停状态"
            : "当前没有正在播放的音频，无法暂停";
        return false;
    }
    if (!RunMci(L"pause " + Alias())) return false;
    lastError_.clear();
    result(iobject::ByteView{});
    return true;
}

bool AudioNode::Resume(iobject::DataReceiver result) {
    const std::string mode = CurrentMode();
    if (mode != "paused") {
        if (mode == "playing") {
            lastError_ = "当前已经在播放，无需继续";
        } else {
            lastError_ = "当前没有已暂停的音频，无法继续播放（Resume 不会凭空开始播放，请先调用 Play）";
        }
        return false;
    }
    if (!RunMci(L"resume " + Alias())) return false;
    lastError_.clear();
    result(iobject::ByteView{});
    return true;
}

bool AudioNode::SetVolume(iobject::ByteInput args, iobject::DataReceiver result) {
    nlohmann::json request;
    try {
        request = nlohmann::json::from_msgpack(args.begin(), args.end());
    } catch (const std::exception&) {
        lastError_ = "SetVolume 参数不是合法 msgpack";
        return false;
    }
    int requested = -1;
    if (request.is_number_integer()) {
        requested = request.get<int>();
    } else if (request.is_object() && request.contains("volume")
               && request["volume"].is_number_integer()) {
        requested = request["volume"].get<int>();
    } else {
        lastError_ = "SetVolume 参数必须是 0..100 整数或 {\"volume\": n}";
        return false;
    }
    volume_ = std::clamp(requested, 0, 100);
    if (open_) {
        RunMci(L"setaudio " + Alias() + L" volume to " + std::to_wstring(volume_ * 10),
               nullptr, false);
    }
    lastError_.clear();
    result(iobject::ByteView{});
    return true;
}

} // namespace shin::host
