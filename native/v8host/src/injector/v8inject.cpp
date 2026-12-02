#include "v8inject/v8inject.hpp"

#include "injector/ipc_job.hpp"
#include "injector/methods.hpp"
#include "injector/remote_mem.hpp"
#include "injector/target.hpp"
#include "protocol.hpp"
#include "util/scoped.hpp"

#include <cwchar>
#include <psapi.h>
#include <windows.h>

namespace v8inject {

namespace {

constexpr DWORD kProcessAccess =
    PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION |
    PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ;

util::ScopedMutexLock acquire_pid_lock(DWORD pid, DWORD timeout_ms, std::optional<Error>& err_out) {
    wchar_t name[96] = {};
    std::swprintf(name, std::size(name), L"Local\\DesktopBridgeV8Inject_%lu", pid);
    HANDLE mutex = ::CreateMutexW(nullptr, FALSE, name);
    if (!mutex) {
        err_out = Error{Stage::AcquireLock, "ATTACHMENT_ERROR", "CreateMutexW failed", ::GetLastError(), 0};
        return {};
    }
    const DWORD wait = ::WaitForSingleObject(mutex, timeout_ms ? timeout_ms : 45000u);
    if (wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED) {
        ::CloseHandle(mutex);
        err_out = Error{Stage::AcquireLock, "ATTACHMENT_TIMEOUT", "Timed out waiting for per-PID attach lock", 0, 0};
        return {};
    }
    return util::ScopedMutexLock{mutex, true};
}

std::uintptr_t find_loaded_module(HANDLE proc, const std::filesystem::path& dll_path) {
    HMODULE mods[1024] = {};
    DWORD   needed     = 0;
    if (!::EnumProcessModulesEx(proc, mods, sizeof(mods), &needed, LIST_MODULES_ALL)) {
        return 0;
    }
    std::error_code ec;
    const std::wstring full_target = std::filesystem::weakly_canonical(dll_path, ec).wstring();
    const DWORD count = needed / sizeof(HMODULE);
    for (DWORD i = 0; i < count; ++i) {
        wchar_t full_name[MAX_PATH * 4] = {};
        if (::GetModuleFileNameExW(proc, mods[i], full_name, static_cast<DWORD>(std::size(full_name))) > 0) {
            const std::wstring candidate = std::filesystem::weakly_canonical(full_name, ec).wstring();
            if (!candidate.empty() && !full_target.empty() && _wcsicmp(candidate.c_str(), full_target.c_str()) == 0) {
                return reinterpret_cast<std::uintptr_t>(mods[i]);
            }
        }
    }
    return 0;
}

std::optional<Error> resolve_export_rva(
    const std::filesystem::path& dll_path,
    const char* export_name,
    std::uintptr_t& out_rva) {
    util::ScopedLocalModule local{
        ::LoadLibraryExW(dll_path.c_str(), nullptr, DONT_RESOLVE_DLL_REFERENCES)
    };
    if (!local) {
        return Error{Stage::ResolveRoutine, "ATTACHMENT_ERROR", "Failed to map payload DLL locally", ::GetLastError(), 0};
    }
    FARPROC sym = ::GetProcAddress(local.get(), export_name);
    if (!sym) {
        return Error{Stage::ResolveRoutine, "ATTACHMENT_ERROR", "Payload export V8HostExecute missing", ::GetLastError(), 0};
    }
    out_rva = reinterpret_cast<std::uintptr_t>(sym) - reinterpret_cast<std::uintptr_t>(local.get());
    return std::nullopt;
}

InjectResult load_module_impl(const InjectRequest& req, HANDLE proc, DWORD pid) {
    InjectResult result;
    result.resolved_pid = pid;

    std::error_code ec;
    const std::filesystem::path abs_dll = std::filesystem::absolute(req.dll_path, ec);
    if (ec || !std::filesystem::exists(abs_dll, ec)) {
        result.error = Error{Stage::ResolveRoutine, "ATTACHMENT_ERROR", "Payload DLL path does not exist", 0, 0};
        return result;
    }

    HMODULE k32 = ::GetModuleHandleW(L"kernel32.dll");
    auto load_fn = reinterpret_cast<LPTHREAD_START_ROUTINE>(
        k32 ? ::GetProcAddress(k32, "LoadLibraryW") : nullptr);
    if (!load_fn) {
        result.error = Error{Stage::ResolveRoutine, "ATTACHMENT_ERROR", "GetProcAddress(LoadLibraryW) failed", ::GetLastError(), 0};
        return result;
    }

    util::ScopedRemoteMem remote_path;
    if (auto werr = core::write_remote_wstring(proc, abs_dll.wstring(), remote_path)) {
        result.error = std::move(*werr);
        return result;
    }

    std::vector<Method> plan = req.methods;
    if (plan.empty()) {
        plan = {Method::CreateRemoteThread, Method::NtCreateThreadEx};
    }

    for (Method m : plan) {
        auto impl = methods::make_method(m);
        if (!impl) continue;

        const auto launched = impl->launch(methods::LaunchContext{
            proc,
            pid,
            load_fn,
            remote_path.get(),
            req.load_timeout_ms ? req.load_timeout_ms : 10000u,
        });
        if (launched.error.has_value()) {
            result.attempts.emplace_back(m, launched.error);
            if (launched.error->stage == Stage::WaitRemote) {
                // Keep remote buffer valid if a remote thread timed out.
                (void)remote_path.release();
            }
            continue;
        }

        std::uintptr_t base = find_loaded_module(proc, abs_dll);
        if (!base) base = launched.return_value;
        if (!base) {
            result.attempts.emplace_back(m, Error{
                Stage::Verify,
                "ATTACHMENT_ERROR",
                "Payload DLL was not present in target module list after load",
                ::GetLastError(),
                0,
            });
            continue;
        }

        result.success            = true;
        result.method_used        = m;
        result.remote_module_base = base;
        result.attempts.emplace_back(m, std::nullopt);
        return result;
    }

    if (!result.attempts.empty() && result.attempts.back().second.has_value()) {
        result.error = result.attempts.back().second;
    } else {
        result.error = Error{Stage::LaunchRemote, "ATTACHMENT_ERROR", "All launch methods failed", 0, 0};
    }
    return result;
}

bool unload_remote_module(HANDLE proc, DWORD pid, Method method, std::uintptr_t base, const std::filesystem::path& dll_path) {
    HMODULE k32 = ::GetModuleHandleW(L"kernel32.dll");
    auto free_fn = reinterpret_cast<LPTHREAD_START_ROUTINE>(
        k32 ? ::GetProcAddress(k32, "FreeLibrary") : nullptr);
    if (!free_fn) return false;
    auto impl = methods::make_method(method);
    if (!impl) impl = methods::make_method(Method::CreateRemoteThread);
    if (!impl) return false;

    const auto res = impl->launch(methods::LaunchContext{
        proc,
        pid,
        free_fn,
        reinterpret_cast<LPVOID>(base),
        5000u,
    });
    if (res.error.has_value()) return false;
    return find_loaded_module(proc, dll_path) == 0;
}

}  // namespace

InjectResult inject_dll(const InjectRequest& req) {
    InjectResult result;
    core::ResolvedTarget target{};
    if (auto terr = core::resolve_target(req.target, target)) {
        result.error = std::move(*terr);
        return result;
    }

    std::optional<Error> lock_err;
    auto pid_lock = acquire_pid_lock(target.pid, req.exec_timeout_ms, lock_err);
    if (lock_err) {
        result.resolved_pid          = target.pid;
        result.resolved_process_name = target.process_name;
        result.error                 = std::move(*lock_err);
        return result;
    }

    if (req.resume_process) {
        (void)resume_target_process(target.pid);
    }

    util::ScopedHandle proc{::OpenProcess(kProcessAccess, FALSE, target.pid)};
    if (!proc) {
        const DWORD err = ::GetLastError();
        result.resolved_pid          = target.pid;
        result.resolved_process_name = target.process_name;
        result.error = Error{
            Stage::OpenProcess,
            err == ERROR_ACCESS_DENIED ? "ACCESS_DENIED" : "ATTACHMENT_ERROR",
            "OpenProcess failed",
            err,
            0,
        };
        return result;
    }

    result = load_module_impl(req, proc.get(), target.pid);
    result.resolved_process_name = target.process_name;
    return result;
}

InjectResult eval_v8(const InjectRequest& req) {
    InjectResult result;
    core::ResolvedTarget target{};
    if (auto terr = core::resolve_target(req.target, target)) {
        result.error = std::move(*terr);
        return result;
    }
    result.resolved_pid          = target.pid;
    result.resolved_process_name = target.process_name;

    std::error_code ec;
    const std::filesystem::path abs_dll = std::filesystem::absolute(req.dll_path, ec);
    if (ec || !std::filesystem::exists(abs_dll, ec)) {
        result.error = Error{Stage::ResolveRoutine, "ATTACHMENT_ERROR", "Payload DLL path does not exist", 0, 0};
        return result;
    }

    std::uintptr_t export_rva = 0;
    if (auto rerr = resolve_export_rva(abs_dll, v8host_proto::kPayloadExportName, export_rva)) {
        result.error = std::move(*rerr);
        return result;
    }

    std::optional<Error> lock_err;
    auto pid_lock = acquire_pid_lock(target.pid, req.exec_timeout_ms + 5000u, lock_err);
    if (lock_err) {
        result.error = std::move(*lock_err);
        return result;
    }

    if (req.resume_process) {
        if (auto rerr = resume_target_process(target.pid)) {
            result.error = std::move(*rerr);
            return result;
        }
        ::Sleep(80);
    }

    core::StagedJob job{};
    if (auto jerr = core::stage_job_files(target.pid, req, job)) {
        result.error = std::move(*jerr);
        return result;
    }
    util::ScopedFileDelete del_req{job.request_path};
    util::ScopedFileDelete del_rsp{job.response_path};

    util::ScopedHandle proc{::OpenProcess(kProcessAccess, FALSE, target.pid)};
    if (!proc) {
        const DWORD err = ::GetLastError();
        result.error = Error{
            Stage::OpenProcess,
            err == ERROR_ACCESS_DENIED ? "ACCESS_DENIED" : "ATTACHMENT_ERROR",
            "OpenProcess failed",
            err,
            0,
        };
        return result;
    }

    InjectResult loaded = load_module_impl(req, proc.get(), target.pid);
    result.attempts = std::move(loaded.attempts);
    if (!loaded.success) {
        result.error = std::move(loaded.error);
        return result;
    }
    result.method_used        = loaded.method_used;
    result.remote_module_base = loaded.remote_module_base;

    util::ScopedRemoteMem remote_job_arg;
    if (auto werr = core::write_remote_wstring(proc.get(), job.request_path.wstring(), remote_job_arg)) {
        if (req.unload_after) {
            result.unloaded = unload_remote_module(proc.get(), target.pid, result.method_used, result.remote_module_base, abs_dll);
        }
        result.error = std::move(*werr);
        return result;
    }

    auto exec_method = methods::make_method(result.method_used);
    const DWORD exec_wait = (req.exec_timeout_ms ? req.exec_timeout_ms : 45000u) + 5000u;
    const auto exec_res = exec_method->launch(methods::LaunchContext{
        proc.get(),
        target.pid,
        reinterpret_cast<LPTHREAD_START_ROUTINE>(result.remote_module_base + export_rva),
        remote_job_arg.get(),
        exec_wait,
    });

    if (exec_res.error.has_value()) {
        if (exec_res.error->stage == Stage::WaitRemote) {
            // Never unmap code or free argument memory if the worker thread is still running.
            (void)remote_job_arg.release();
        } else if (req.unload_after) {
            result.unloaded = unload_remote_module(proc.get(), target.pid, result.method_used, result.remote_module_base, abs_dll);
        }
        result.error = exec_res.error;
        return result;
    }

    // Worker thread has exited cleanly; free argument buffer and unload payload DLL.
    remote_job_arg = util::ScopedRemoteMem{};
    if (req.unload_after) {
        result.unloaded = unload_remote_module(proc.get(), target.pid, result.method_used, result.remote_module_base, abs_dll);
    }

    if (auto rerr = core::read_job_response(job.response_path, result.payload_status, result.payload_output)) {
        result.error = std::move(*rerr);
        return result;
    }

    result.success = true;
    return result;
}

}  // namespace v8inject
