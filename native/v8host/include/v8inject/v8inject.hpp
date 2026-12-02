#pragma once

// Public umbrella header for the native V8 host loader (adapted from InjectorX
// for Desktop Agent Bridge's local Electron V8 helper bootstrap).

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include <windows.h>

namespace v8inject {

enum class Method : std::uint32_t {
    CreateRemoteThread,  // CreateRemoteThread + LoadLibraryW (default)
    NtCreateThreadEx,    // ntdll!NtCreateThreadEx fallback
    QueueUserAPC,        // alertable thread APC fallback
};

[[nodiscard]] std::string_view to_string(Method m) noexcept;
[[nodiscard]] std::optional<Method> parse_method(std::string_view s) noexcept;

// Pipeline stage where failure occurred, surfaced in JSON so Python/Node
// callers map failures deterministically without regexing message strings.
enum class Stage : std::uint32_t {
    None,
    LocateTarget,
    AcquireLock,
    AcquirePrivilege,
    OpenProcess,
    ResolveRoutine,
    AllocateRemote,
    WriteRemote,
    LaunchRemote,
    WaitRemote,
    Verify,
    StagePayload,
    ExecutePayload,
    ReadResult,
    UnloadPayload,
};

[[nodiscard]] std::string_view to_string(Stage s) noexcept;

struct Error {
    Stage       stage       = Stage::None;
    std::string code        = "ATTACHMENT_ERROR";
    std::string message;
    DWORD       win32_error = 0;
    long        nt_status   = 0;
};

struct TargetSpec {
    // Set either pid or process_name.
    std::optional<DWORD>        pid;
    std::optional<std::wstring> process_name;
    bool                        case_sensitive = false;
};

struct InjectRequest {
    TargetSpec            target;
    std::filesystem::path dll_path;               // absolute path to v8host.dll
    std::vector<Method>   methods;                // tried in order; first success wins
    DWORD                 load_timeout_ms = 10000;
    DWORD                 exec_timeout_ms = 45000;
    std::string           script_utf8;            // JS expression/IIFE to evaluate in V8
    std::string           module_hint;            // "claude.exe", "chrome.dll", or "" (auto)
    std::filesystem::path work_dir;               // optional staging dir for one-shot IPC files
    bool                  resume_process = false; // resume suspended target before V8 wait
    bool                  unload_after   = true;  // FreeLibrary(v8host.dll) after V8HostExecute exits
};

struct InjectResult {
    bool                                                 success            = false;
    DWORD                                                resolved_pid       = 0;
    std::wstring                                         resolved_process_name;
    Method                                               method_used        = Method::CreateRemoteThread;
    std::uintptr_t                                       remote_module_base = 0;
    std::uint32_t                                        payload_status     = 0;
    std::string                                          payload_output;
    bool                                                 unloaded           = false;
    std::optional<Error>                                 error;
    std::vector<std::pair<Method, std::optional<Error>>> attempts;
};

// Pure DLL injection (loads dll_path into target and verifies remote HMODULE).
[[nodiscard]] InjectResult inject_dll(const InjectRequest& req);

// Full V8 evaluation pipeline: loads v8host.dll, runs V8HostExecute(job),
// reads back the UTF-8 script result, and unloads v8host.dll when requested.
[[nodiscard]] InjectResult eval_v8(const InjectRequest& req);

// Resume a suspended Win32 process via ntdll!NtResumeProcess.
[[nodiscard]] std::optional<Error> resume_target_process(DWORD pid);

}  // namespace v8inject
