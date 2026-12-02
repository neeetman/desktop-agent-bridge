#include "injector/ipc_job.hpp"

#include "nt/nt_funcs.hpp"
#include "util/scoped.hpp"

#include <atomic>
#include <cwchar>
#include <vector>
#include <windows.h>

namespace v8inject {

std::string_view to_string(Method m) noexcept {
    switch (m) {
        case Method::CreateRemoteThread: return "CreateRemoteThread";
        case Method::NtCreateThreadEx:   return "NtCreateThreadEx";
        case Method::QueueUserAPC:       return "QueueUserAPC";
    }
    return "Unknown";
}

std::optional<Method> parse_method(std::string_view s) noexcept {
    if (s == "CreateRemoteThread" || s == "crt") return Method::CreateRemoteThread;
    if (s == "NtCreateThreadEx"   || s == "nt")  return Method::NtCreateThreadEx;
    if (s == "QueueUserAPC"       || s == "apc") return Method::QueueUserAPC;
    return std::nullopt;
}

std::string_view to_string(Stage s) noexcept {
    switch (s) {
        case Stage::None:             return "None";
        case Stage::LocateTarget:     return "LocateTarget";
        case Stage::AcquireLock:      return "AcquireLock";
        case Stage::AcquirePrivilege: return "AcquirePrivilege";
        case Stage::OpenProcess:      return "OpenProcess";
        case Stage::ResolveRoutine:   return "ResolveRoutine";
        case Stage::AllocateRemote:   return "AllocateRemote";
        case Stage::WriteRemote:      return "WriteRemote";
        case Stage::LaunchRemote:     return "LaunchRemote";
        case Stage::WaitRemote:       return "WaitRemote";
        case Stage::Verify:           return "Verify";
        case Stage::StagePayload:     return "StagePayload";
        case Stage::ExecutePayload:   return "ExecutePayload";
        case Stage::ReadResult:       return "ReadResult";
        case Stage::UnloadPayload:    return "UnloadPayload";
    }
    return "Unknown";
}

std::optional<Error> resume_target_process(DWORD pid) {
    auto fn = nt::get_NtResumeProcess();
    if (!fn) {
        return Error{Stage::ResolveRoutine, "ATTACHMENT_ERROR", "NtResumeProcess not available", 0, 0};
    }
    util::ScopedHandle proc{::OpenProcess(PROCESS_SUSPEND_RESUME, FALSE, pid)};
    if (!proc) {
        return Error{Stage::OpenProcess, "ACCESS_DENIED", "OpenProcess(PROCESS_SUSPEND_RESUME) failed", ::GetLastError(), 0};
    }
    const LONG st = fn(proc.get());
    if (st < 0) {
        return Error{Stage::LaunchRemote, "ATTACHMENT_ERROR", "NtResumeProcess failed", 0, st};
    }
    return std::nullopt;
}

namespace core {

namespace {

bool write_all(HANDLE h, const void* data, DWORD bytes) {
    const auto* ptr = static_cast<const unsigned char*>(data);
    DWORD remaining = bytes;
    while (remaining > 0) {
        DWORD written = 0;
        if (!::WriteFile(h, ptr, remaining, &written, nullptr) || written == 0) return false;
        ptr += written;
        remaining -= written;
    }
    return true;
}

bool read_all(HANDLE h, void* data, DWORD bytes) {
    auto* ptr = static_cast<unsigned char*>(data);
    DWORD remaining = bytes;
    while (remaining > 0) {
        DWORD got = 0;
        if (!::ReadFile(h, ptr, remaining, &got, nullptr) || got == 0) return false;
        ptr += got;
        remaining -= got;
    }
    return true;
}

Error map_payload_failure(v8host_proto::PayloadStatus st, const std::string& detail) {
    using v8host_proto::PayloadStatus;
    switch (st) {
        case PayloadStatus::Timeout:
            return Error{Stage::ExecutePayload, "NATIVE_CALLBACK_PENDING", detail.empty() ? "V8 execution timed out" : detail, 0, 0};
        case PayloadStatus::NoV8Module:
        case PayloadStatus::MissingV8Exports:
            return Error{Stage::ExecutePayload, "CONTRACT_MISMATCH", detail.empty() ? "V8 contract exports unavailable" : detail, 0, 0};
        case PayloadStatus::CompileFailed:
        case PayloadStatus::RunFailed:
        case PayloadStatus::ExceptionCaught:
        case PayloadStatus::ReadbackFailed:
            return Error{Stage::ExecutePayload, "EVALUATION_FAILED", detail.empty() ? "V8 bootstrap evaluation failed" : detail, 0, 0};
        default:
            return Error{Stage::ExecutePayload, "ATTACHMENT_ERROR", detail.empty() ? "V8 payload execution failed" : detail, 0, 0};
    }
}

}  // namespace

std::optional<Error> stage_job_files(DWORD pid, const InjectRequest& req, StagedJob& out) {
    if (req.script_utf8.empty()) {
        return Error{Stage::StagePayload, "ATTACHMENT_ERROR", "script_utf8 must not be empty", 0, 0};
    }

    std::filesystem::path dir = req.work_dir;
    if (dir.empty()) {
        // Prefer %USERPROFILE%\.desktop-session-bridge\v8host-jobs over %TEMP%
        // because MSIX packaged apps (Codex / Claude) redirect %LOCALAPPDATA%\Temp
        // writes into their private LocalCache VFS.
        wchar_t profile[MAX_PATH * 2] = {};
        const DWORD plen = ::GetEnvironmentVariableW(L"USERPROFILE", profile, static_cast<DWORD>(std::size(profile)));
        if (plen > 0 && plen < std::size(profile)) {
            dir = std::filesystem::path(std::wstring_view(profile, plen)) / L".desktop-session-bridge" / L"v8host-jobs";
        } else {
            wchar_t tmp[MAX_PATH + 1] = {};
            const DWORD n = ::GetTempPathW(MAX_PATH, tmp);
            if (n == 0 || n > MAX_PATH) {
                return Error{Stage::StagePayload, "ATTACHMENT_ERROR", "GetTempPathW failed", ::GetLastError(), 0};
            }
            dir = std::filesystem::path(tmp) / L"desktop-bridge-v8host";
        }
    }
    std::error_code ec;
    std::filesystem::create_directories(dir, ec);

    static std::atomic<std::uint32_t> seq{1};
    const auto n = seq.fetch_add(1, std::memory_order_relaxed);
    wchar_t stem[128] = {};
    std::swprintf(
        stem,
        std::size(stem),
        L"job_%lu_%lu_%llu_%u",
        ::GetCurrentProcessId(),
        pid,
        static_cast<unsigned long long>(::GetTickCount64()),
        n);

    out.request_path  = dir / (std::wstring(stem) + L".req");
    out.response_path = dir / (std::wstring(stem) + L".rsp");

    const std::wstring rsp_w = out.response_path.wstring();
    v8host_proto::JobRequestHeader hdr{};
    hdr.magic         = v8host_proto::kJobRequestMagic;
    hdr.version       = v8host_proto::kJobProtocolVersion;
    hdr.timeout_ms    = req.exec_timeout_ms ? req.exec_timeout_ms : 45000u;
    hdr.module_len    = static_cast<std::uint32_t>(req.module_hint.size());
    hdr.response_wlen = static_cast<std::uint32_t>(rsp_w.size());
    hdr.script_len    = static_cast<std::uint32_t>(req.script_utf8.size());

    util::ScopedHandle fh{::CreateFileW(
        out.request_path.c_str(),
        GENERIC_WRITE,
        FILE_SHARE_READ,
        nullptr,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        nullptr)};
    if (!fh) {
        return Error{Stage::StagePayload, "ATTACHMENT_ERROR", "Failed to create job request file", ::GetLastError(), 0};
    }

    const bool ok =
        write_all(fh.get(), &hdr, sizeof(hdr)) &&
        (hdr.module_len == 0 || write_all(fh.get(), req.module_hint.data(), hdr.module_len)) &&
        write_all(fh.get(), rsp_w.data(), static_cast<DWORD>(rsp_w.size() * sizeof(wchar_t))) &&
        write_all(fh.get(), req.script_utf8.data(), hdr.script_len);
    if (!ok) {
        return Error{Stage::StagePayload, "ATTACHMENT_ERROR", "Failed to write job request file", ::GetLastError(), 0};
    }
    return std::nullopt;
}

std::optional<Error> read_job_response(
    const std::filesystem::path& response_path,
    std::uint32_t& out_status,
    std::string& out_payload) {
    util::ScopedHandle fh{::CreateFileW(
        response_path.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr)};
    if (!fh) {
        return Error{Stage::ReadResult, "ATTACHMENT_ERROR", "Payload did not write a response file", ::GetLastError(), 0};
    }

    v8host_proto::JobResponseHeader hdr{};
    if (!read_all(fh.get(), &hdr, sizeof(hdr)) ||
        hdr.magic != v8host_proto::kJobResponseMagic ||
        hdr.version != v8host_proto::kJobProtocolVersion ||
        hdr.payload_len > (16u * 1024u * 1024u)) {
        return Error{Stage::ReadResult, "ATTACHMENT_ERROR", "Malformed payload response header", 0, 0};
    }

    out_status = hdr.status;
    out_payload.assign(hdr.payload_len, '\0');
    if (hdr.payload_len > 0 && !read_all(fh.get(), out_payload.data(), hdr.payload_len)) {
        return Error{Stage::ReadResult, "ATTACHMENT_ERROR", "Truncated payload response body", ::GetLastError(), 0};
    }

    const auto status_enum = static_cast<v8host_proto::PayloadStatus>(hdr.status);
    if (status_enum != v8host_proto::PayloadStatus::Ok) {
        return map_payload_failure(status_enum, out_payload);
    }
    return std::nullopt;
}

}  // namespace core
}  // namespace v8inject
