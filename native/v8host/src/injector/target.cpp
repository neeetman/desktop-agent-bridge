#include "injector/target.hpp"

#include "util/scoped.hpp"

#include <cwctype>
#include <filesystem>
#include <tlhelp32.h>
#include <windows.h>

namespace v8inject::core {

namespace {

bool equals_name(std::wstring_view a, std::wstring_view b, bool case_sensitive) noexcept {
    if (a.size() != b.size()) return false;
    if (case_sensitive) return a == b;
    for (std::size_t i = 0; i < a.size(); ++i) {
        if (std::towlower(a[i]) != std::towlower(b[i])) return false;
    }
    return true;
}

}  // namespace

std::optional<Error> resolve_target(const TargetSpec& spec, ResolvedTarget& out) {
    if (spec.pid.has_value()) {
        const DWORD pid = *spec.pid;
        if (pid == 0) {
            return Error{Stage::LocateTarget, "DESKTOP_NOT_RUNNING", "Target PID must be non-zero", 0, 0};
        }
        util::ScopedHandle proc{::OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)};
        if (!proc) {
            const DWORD err = ::GetLastError();
            return Error{
                Stage::LocateTarget,
                err == ERROR_ACCESS_DENIED ? "ACCESS_DENIED" : "DESKTOP_NOT_RUNNING",
                "Cannot open target PID for inspection",
                err,
                0,
            };
        }
        DWORD exit_code = 0;
        if (::GetExitCodeProcess(proc.get(), &exit_code) && exit_code != STILL_ACTIVE) {
            return Error{Stage::LocateTarget, "DESKTOP_NOT_RUNNING", "Target process has already exited", 0, 0};
        }
        wchar_t image[MAX_PATH * 4] = {};
        DWORD   size = static_cast<DWORD>(std::size(image));
        if (::QueryFullProcessImageNameW(proc.get(), 0, image, &size) && size > 0) {
            out.process_name = std::filesystem::path(std::wstring_view(image, size)).filename().wstring();
        }
        out.pid = pid;
        return std::nullopt;
    }

    if (spec.process_name.has_value() && !spec.process_name->empty()) {
        util::ScopedHandle snap{::CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)};
        if (!snap) {
            return Error{Stage::LocateTarget, "PROCESS_SNAPSHOT_UNAVAILABLE", "CreateToolhelp32Snapshot failed", ::GetLastError(), 0};
        }
        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (!::Process32FirstW(snap.get(), &entry)) {
            return Error{Stage::LocateTarget, "PROCESS_SNAPSHOT_UNAVAILABLE", "Process32FirstW failed", ::GetLastError(), 0};
        }
        do {
            if (equals_name(entry.szExeFile, *spec.process_name, spec.case_sensitive)) {
                out.pid          = entry.th32ProcessID;
                out.process_name = entry.szExeFile;
                return std::nullopt;
            }
        } while (::Process32NextW(snap.get(), &entry));
        return Error{Stage::LocateTarget, "DESKTOP_NOT_RUNNING", "Target process name not found", 0, 0};
    }

    return Error{Stage::LocateTarget, "ATTACHMENT_ERROR", "TargetSpec requires pid or process_name", 0, 0};
}

}  // namespace v8inject::core
