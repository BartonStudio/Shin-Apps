#pragma once

// Windows 下的通用音效播放节点（DemoViewer 挂到 CSRoot 下 "Audio"）。
// 声明与实现分离：实现见 AudioNode.cpp。
// 用 Win32 MCI（winmm）直接播放 mp3，不引入第三方库。
//
// 线程模型：不声明 kThreadSafe，IObject 保证 Invoke/ReadData 都在循环线程
// 执行；MCI 命令本身很短，无需后台线程。
//
// Python/前端协议：
//   Invoke("Play", msgpack(path))       从头重新播放 resource 目录下的 mp3
//   Invoke("Pause")                     暂停当前播放（仅 playing 状态可用）
//   Invoke("Resume")                    从暂停处继续（仅 paused 状态可用）
//   Invoke("Stop")                      停止并关闭当前播放
//   Invoke("SetVolume", msgpack(n))     音量 0..100（也接受 {"volume": n}）
//   Invoke("Status")                    与 ReadData("status") 同结构
//   ReadData("status")                  {mode, lengthMs, positionMs,
//                                       volume, file, lastError}

#include <cstdint>
#include <filesystem>
#include <string>

#include <nlohmann/json.hpp>

#include <iobject/IRuntimeObject.hpp>

namespace shin::host {

class AudioNode {
public:
    AudioNode() = default;
    ~AudioNode();

    bool ReadData(iobject::DataChannelView channel, iobject::DataReceiver receiver) const;
    bool Invoke(iobject::MethodView method, iobject::ByteInput args, iobject::DataReceiver result);

private:
    // 别名带进程号，避免同机多实例互相抢占 MCI alias。
    static std::wstring Alias();
    static std::wstring Utf8ToWide(const std::string& value);
    static std::string WideToUtf8(const std::wstring& value);
    static std::wstring ToMciPath(const std::filesystem::path& path);
    static std::filesystem::path FindResourceRoot();
    static bool IsUnderRoot(const std::filesystem::path& file,
                            const std::filesystem::path& root);

    bool ResolvePath(const std::string& input, std::filesystem::path& out) const;
    bool RunMci(const std::wstring& command, std::wstring* out = nullptr,
                bool recordError = true) const;

    std::string CurrentMode() const;
    std::uint64_t QueryMs(const wchar_t* field) const;
    void CloseCurrent();
    nlohmann::json BuildStatus() const;

    bool Play(iobject::ByteInput args, iobject::DataReceiver result);
    bool Stop(iobject::DataReceiver result);
    bool Pause(iobject::DataReceiver result);
    bool Resume(iobject::DataReceiver result);
    bool SetVolume(iobject::ByteInput args, iobject::DataReceiver result);

    int volume_ = 100;
    bool open_ = false;
    std::string currentFile_;
    mutable std::string lastError_;
};

} // namespace shin::host
