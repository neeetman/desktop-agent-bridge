// v8host payload: loaded into the user's local Claude / Codex Electron process
// to evaluate the Desktop Agent Bridge helper bootstrap script on the V8 thread.
//
// Replaces the legacy Node-API callback hook, which never fired while an app
// stayed idle or minimized to tray and was unavailable in utility processes.
//
// Confirmed x64 V8 ABI:
//   * Indirect handles: Local<T> is a handle-slot address holding a tagged ptr.
//   * Static method returning class by value: (out_ptr, args...) [sret first]
//   * Member method returning class by value: (this, out_ptr, args...)
//   * Member method returning scalar (bool / size_t): (this, args...) -> RAX

#include "protocol.hpp"

#include <MinHook.h>
#include <windows.h>

#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>

namespace {

using v8host_proto::JobRequestHeader;
using v8host_proto::JobResponseHeader;
using v8host_proto::PayloadStatus;

constexpr const char* kSymIntegerNew =
    "?New@Integer@v8@@SA?AV?$Local@VInteger@v8@@@2@PEAVIsolate@2@H@Z";
constexpr const char* kSymInContext =
    "?InContext@Isolate@v8@@QEAA_NXZ";
constexpr const char* kSymGetCurrentContext =
    "?GetCurrentContext@Isolate@v8@@QEAA?AV?$Local@VContext@v8@@@2@XZ";
constexpr const char* kSymStringNewFromUtf8 =
    "?NewFromUtf8@String@v8@@SA?AV?$MaybeLocal@VString@v8@@@2@PEAVIsolate@2@PEBDW4NewStringType@2@H@Z";
constexpr const char* kSymScriptCompile =
    "?Compile@Script@v8@@SA?AV?$MaybeLocal@VScript@v8@@@2@V?$Local@VContext@v8@@@2@V?$Local@VString@v8@@@2@PEAVScriptOrigin@2@@Z";
constexpr const char* kSymScriptRun =
    "?Run@Script@v8@@QEAA?AV?$MaybeLocal@VValue@v8@@@2@V?$Local@VContext@v8@@@2@@Z";
constexpr const char* kSymStringUtf8Length =
    "?Utf8Length@String@v8@@QEBA_KPEAVIsolate@2@@Z";
constexpr const char* kSymStringWriteUtf8 =
    "?WriteUtf8@String@v8@@QEBA_KPEAVIsolate@2@PEAD_KHPEA_K@Z";
constexpr const char* kSymTryCatchCtor =
    "??0TryCatch@v8@@QEAA@PEAVIsolate@1@@Z";
constexpr const char* kSymTryCatchDtor =
    "??1TryCatch@v8@@QEAA@XZ";
constexpr const char* kSymTryCatchHasCaught =
    "?HasCaught@TryCatch@v8@@QEBA_NXZ";

using IntegerNew_t        = void (*)(void* out, void* iso, int val);
using InContext_t         = bool (*)(void* iso);
using GetCurrentContext_t = void (*)(void* iso, void** out);
using StringNewFromUtf8_t = void (*)(void** out, void* iso, const char* s, int type, int len);
using ScriptCompile_t     = void (*)(void** out, void* ctx, void* src, void* origin);
using ScriptRun_t         = void (*)(void* script, void** out, void* ctx);
using StringUtf8Length_t  = std::size_t (*)(void* value, void* iso);
using StringWriteUtf8_t   = std::size_t (*)(void* value, void* iso, char* buf, std::size_t cap, int options, std::size_t* nchars);
using TryCatchCtor_t      = void (*)(void* self, void* iso);
using TryCatchDtor_t      = void (*)(void* self);
using TryCatchHasCaught_t = bool (*)(const void* self);

struct ExecState {
    IntegerNew_t        orig_integer_new = nullptr;
    InContext_t         in_context       = nullptr;
    GetCurrentContext_t get_context      = nullptr;
    StringNewFromUtf8_t new_str          = nullptr;
    ScriptCompile_t     compile          = nullptr;
    ScriptRun_t         run              = nullptr;
    StringUtf8Length_t  utf8_len         = nullptr;
    StringWriteUtf8_t   write_utf8       = nullptr;
    TryCatchCtor_t      try_catch_ctor   = nullptr;
    TryCatchDtor_t      try_catch_dtor   = nullptr;
    TryCatchHasCaught_t has_caught       = nullptr;

    std::string   script;
    HANDLE        done_event = nullptr;
    volatile LONG armed      = 0;
    volatile LONG busy       = 0;
    volatile LONG done       = 0;
    volatile LONG in_detour  = 0;

    PayloadStatus status = PayloadStatus::Timeout;
    std::string   output;

    void*       skipped_isolates[8] = {};
    std::size_t skipped_count       = 0;
};

static ExecState* g_state    = nullptr;
static SRWLOCK    g_execLock = SRWLOCK_INIT;

class ScopedTryCatch {
public:
    ScopedTryCatch(const ExecState& st, void* iso) noexcept : st_(st) {
        if (st_.try_catch_ctor && st_.try_catch_dtor) {
            st_.try_catch_ctor(storage_, iso);
            active_ = true;
        }
    }
    ~ScopedTryCatch() {
        if (active_) st_.try_catch_dtor(storage_);
    }

    [[nodiscard]] bool caught() const noexcept {
        return active_ && st_.has_caught && st_.has_caught(storage_);
    }

private:
    alignas(16) unsigned char storage_[64] = {};
    const ExecState& st_;
    bool             active_ = false;
};

bool is_worker_skip_payload(std::string_view text) noexcept {
    return text.find("\"installed\":false") != std::string_view::npos &&
           text.find("not main thread") != std::string_view::npos;
}

void exec_once(ExecState* st, void* iso) {
    if (::InterlockedCompareExchange(&st->busy, 1, 0) != 0) return;
    struct ReleaseBusy {
        volatile LONG* flag;
        ~ReleaseBusy() { ::InterlockedExchange(flag, 0); }
    } guard{&st->busy};

    if (::InterlockedCompareExchange(&st->done, 0, 0) != 0) return;

    for (std::size_t i = 0; i < st->skipped_count; ++i) {
        if (st->skipped_isolates[i] == iso) return;
    }

    if (st->in_context && !st->in_context(iso)) return;

    void* ctx = nullptr;
    st->get_context(iso, &ctx);
    if (!ctx) return;

    ScopedTryCatch tc(*st, iso);

    void* source = nullptr;
    st->new_str(&source, iso, st->script.data(), 0, static_cast<int>(st->script.size()));
    if (!source || tc.caught()) {
        st->status = PayloadStatus::CompileFailed;
        st->output = "V8 String::NewFromUtf8 failed";
        ::InterlockedExchange(&st->done, 1);
        ::SetEvent(st->done_event);
        return;
    }

    void* script = nullptr;
    st->compile(&script, ctx, source, nullptr);
    if (!script || tc.caught()) {
        st->status = PayloadStatus::CompileFailed;
        st->output = "V8 Script::Compile failed";
        ::InterlockedExchange(&st->done, 1);
        ::SetEvent(st->done_event);
        return;
    }

    void* value = nullptr;
    st->run(script, &value, ctx);
    if (!value || tc.caught()) {
        st->status = tc.caught() ? PayloadStatus::ExceptionCaught : PayloadStatus::RunFailed;
        st->output = "V8 Script::Run failed or threw uncaught exception";
        ::InterlockedExchange(&st->done, 1);
        ::SetEvent(st->done_event);
        return;
    }

    const std::size_t utf8_bytes = st->utf8_len(value, iso);
    std::string result_text(utf8_bytes + 1, '\0');
    std::size_t nchars = 0;
    if (utf8_bytes > 0) {
        st->write_utf8(value, iso, result_text.data(), utf8_bytes + 1, 0, &nchars);
    }
    result_text.resize(utf8_bytes);

    if (is_worker_skip_payload(result_text)) {
        if (st->skipped_count < 8) {
            st->skipped_isolates[st->skipped_count++] = iso;
        }
        return;
    }

    st->output = std::move(result_text);
    st->status = PayloadStatus::Ok;
    ::InterlockedExchange(&st->done, 1);
    ::SetEvent(st->done_event);
}

void detour_integer_new(void* out, void* iso, int val) {
    ExecState* st = g_state;
    if (!st) return;
    ::InterlockedIncrement(&st->in_detour);
    st->orig_integer_new(out, iso, val);
    if (iso &&
        ::InterlockedCompareExchange(&st->armed, 0, 0) != 0 &&
        ::InterlockedCompareExchange(&st->done, 0, 0) == 0) {
        exec_once(st, iso);
    }
    ::InterlockedDecrement(&st->in_detour);
}

bool read_exact(HANDLE h, void* dst, DWORD bytes) {
    auto* ptr = static_cast<unsigned char*>(dst);
    DWORD remaining = bytes;
    while (remaining > 0) {
        DWORD got = 0;
        if (!::ReadFile(h, ptr, remaining, &got, nullptr) || got == 0) return false;
        ptr += got;
        remaining -= got;
    }
    return true;
}

void write_response(const std::wstring& path, PayloadStatus status, std::string_view payload) {
    if (path.empty()) return;
    HANDLE h = ::CreateFileW(
        path.c_str(),
        GENERIC_WRITE,
        FILE_SHARE_READ,
        nullptr,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (h == INVALID_HANDLE_VALUE) return;

    JobResponseHeader hdr{};
    hdr.magic       = v8host_proto::kJobResponseMagic;
    hdr.version     = v8host_proto::kJobProtocolVersion;
    hdr.status      = static_cast<std::uint32_t>(status);
    hdr.payload_len = static_cast<std::uint32_t>(payload.size());

    DWORD written = 0;
    ::WriteFile(h, &hdr, sizeof(hdr), &written, nullptr);
    if (!payload.empty()) {
        ::WriteFile(h, payload.data(), static_cast<DWORD>(payload.size()), &written, nullptr);
    }
    ::CloseHandle(h);
}

HMODULE resolve_v8_module(const std::string& hint, DWORD wait_budget_ms) {
    const DWORD step_ms = 50;
    DWORD waited = 0;
    while (true) {
        HMODULE mod = nullptr;
        if (!hint.empty()) {
            mod = ::GetModuleHandleA(hint.c_str());
        } else {
            mod = ::GetModuleHandleA("claude.exe");
            if (!mod) mod = ::GetModuleHandleA("chrome.dll");
        }
        if (mod) return mod;
        if (waited >= wait_budget_ms) return nullptr;
        ::Sleep(step_ms);
        waited += step_ms;
    }
}

}  // namespace

extern "C" __declspec(dllexport) DWORD WINAPI V8HostExecute(LPCWSTR request_path) {
    if (!request_path || !*request_path) return static_cast<DWORD>(PayloadStatus::BadRequest);

    ::AcquireSRWLockExclusive(&g_execLock);
    struct ReleaseLock {
        ~ReleaseLock() { ::ReleaseSRWLockExclusive(&g_execLock); }
    } lock_guard;

    HANDLE req_file = ::CreateFileW(
        request_path,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (req_file == INVALID_HANDLE_VALUE) {
        return static_cast<DWORD>(PayloadStatus::BadRequest);
    }

    JobRequestHeader hdr{};
    const bool hdr_ok = read_exact(req_file, &hdr, sizeof(hdr)) &&
                        hdr.magic == v8host_proto::kJobRequestMagic &&
                        hdr.version == v8host_proto::kJobProtocolVersion &&
                        hdr.response_wlen > 0 &&
                        hdr.response_wlen <= 32768 &&
                        hdr.module_len <= 1024 &&
                        hdr.script_len > 0 &&
                        hdr.script_len <= (16u * 1024u * 1024u);
    if (!hdr_ok) {
        ::CloseHandle(req_file);
        return static_cast<DWORD>(PayloadStatus::BadRequest);
    }

    std::string module_hint(hdr.module_len, '\0');
    std::wstring response_path(hdr.response_wlen, L'\0');
    std::string script(hdr.script_len, '\0');

    const bool body_ok =
        (hdr.module_len == 0 || read_exact(req_file, module_hint.data(), hdr.module_len)) &&
        read_exact(req_file, response_path.data(), hdr.response_wlen * sizeof(wchar_t)) &&
        read_exact(req_file, script.data(), hdr.script_len);
    ::CloseHandle(req_file);

    if (!body_ok) {
        return static_cast<DWORD>(PayloadStatus::BadRequest);
    }

    const DWORD timeout_ms = hdr.timeout_ms ? hdr.timeout_ms : 45000u;
    const DWORD mod_wait   = timeout_ms < 5000u ? timeout_ms : 5000u;
    HMODULE mod = resolve_v8_module(module_hint, mod_wait);
    if (!mod) {
        write_response(response_path, PayloadStatus::NoV8Module, "V8 host module (claude.exe / chrome.dll) not loaded");
        return static_cast<DWORD>(PayloadStatus::NoV8Module);
    }

    ExecState state{};
    state.in_context     = reinterpret_cast<InContext_t>(::GetProcAddress(mod, kSymInContext));
    state.get_context    = reinterpret_cast<GetCurrentContext_t>(::GetProcAddress(mod, kSymGetCurrentContext));
    state.new_str        = reinterpret_cast<StringNewFromUtf8_t>(::GetProcAddress(mod, kSymStringNewFromUtf8));
    state.compile        = reinterpret_cast<ScriptCompile_t>(::GetProcAddress(mod, kSymScriptCompile));
    state.run            = reinterpret_cast<ScriptRun_t>(::GetProcAddress(mod, kSymScriptRun));
    state.utf8_len       = reinterpret_cast<StringUtf8Length_t>(::GetProcAddress(mod, kSymStringUtf8Length));
    state.write_utf8     = reinterpret_cast<StringWriteUtf8_t>(::GetProcAddress(mod, kSymStringWriteUtf8));
    state.try_catch_ctor = reinterpret_cast<TryCatchCtor_t>(::GetProcAddress(mod, kSymTryCatchCtor));
    state.try_catch_dtor = reinterpret_cast<TryCatchDtor_t>(::GetProcAddress(mod, kSymTryCatchDtor));
    state.has_caught     = reinterpret_cast<TryCatchHasCaught_t>(::GetProcAddress(mod, kSymTryCatchHasCaught));
    void* hook_target    = reinterpret_cast<void*>(::GetProcAddress(mod, kSymIntegerNew));

    if (!hook_target || !state.get_context || !state.new_str ||
        !state.compile || !state.run || !state.utf8_len || !state.write_utf8) {
        write_response(response_path, PayloadStatus::MissingV8Exports, "Required V8 exports missing on host module");
        return static_cast<DWORD>(PayloadStatus::MissingV8Exports);
    }

    state.script     = std::move(script);
    state.done_event = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!state.done_event) {
        write_response(response_path, PayloadStatus::HookFailed, "CreateEventW failed");
        return static_cast<DWORD>(PayloadStatus::HookFailed);
    }

    const MH_STATUS init_st = ::MH_Initialize();
    if (init_st != MH_OK && init_st != MH_ERROR_ALREADY_INITIALIZED) {
        ::CloseHandle(state.done_event);
        write_response(response_path, PayloadStatus::HookFailed, "MH_Initialize failed");
        return static_cast<DWORD>(PayloadStatus::HookFailed);
    }

    g_state = &state;
    if (::MH_CreateHook(
            hook_target,
            reinterpret_cast<void*>(&detour_integer_new),
            reinterpret_cast<void**>(&state.orig_integer_new)) != MH_OK) {
        g_state = nullptr;
        ::MH_Uninitialize();
        ::CloseHandle(state.done_event);
        write_response(response_path, PayloadStatus::HookFailed, "MH_CreateHook(Integer::New) failed");
        return static_cast<DWORD>(PayloadStatus::HookFailed);
    }

    ::InterlockedExchange(&state.armed, 1);
    if (::MH_EnableHook(hook_target) != MH_OK) {
        ::InterlockedExchange(&state.armed, 0);
        ::MH_RemoveHook(hook_target);
        g_state = nullptr;
        ::MH_Uninitialize();
        ::CloseHandle(state.done_event);
        write_response(response_path, PayloadStatus::HookFailed, "MH_EnableHook(Integer::New) failed");
        return static_cast<DWORD>(PayloadStatus::HookFailed);
    }

    ::WaitForSingleObject(state.done_event, timeout_ms);

    ::InterlockedExchange(&state.armed, 0);
    ::MH_DisableHook(hook_target);
    ::MH_RemoveHook(hook_target);
    while (::InterlockedCompareExchange(&state.in_detour, 0, 0) != 0) {
        ::Sleep(1);
    }
    g_state = nullptr;
    if (init_st == MH_OK) {
        ::MH_Uninitialize();
    }
    ::CloseHandle(state.done_event);

    if (::InterlockedCompareExchange(&state.done, 0, 0) == 0) {
        write_response(response_path, PayloadStatus::Timeout, "Timed out waiting for V8 Integer::New execution");
        return static_cast<DWORD>(PayloadStatus::Timeout);
    }

    write_response(response_path, state.status, state.output);
    return static_cast<DWORD>(state.status);
}

BOOL APIENTRY DllMain(HMODULE hModule, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        ::DisableThreadLibraryCalls(hModule);
    }
    return TRUE;
}
