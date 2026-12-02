#pragma once

#include "util/scoped.hpp"
#include "v8inject/v8inject.hpp"

#include <optional>
#include <string_view>
#include <windows.h>

namespace v8inject::core {

[[nodiscard]] inline std::optional<Error> write_remote_wstring(
    HANDLE process,
    std::wstring_view text,
    util::ScopedRemoteMem& out_mem) {
    const SIZE_T bytes = (text.size() + 1) * sizeof(wchar_t);
    LPVOID addr = ::VirtualAllocEx(process, nullptr, bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!addr) {
        return Error{Stage::AllocateRemote, "ATTACHMENT_ERROR", "Remote buffer allocation failed", ::GetLastError(), 0};
    }
    util::ScopedRemoteMem guard{process, addr};
    if (!::WriteProcessMemory(process, addr, text.data(), bytes, nullptr)) {
        return Error{Stage::WriteRemote, "ATTACHMENT_ERROR", "Remote buffer copy failed", ::GetLastError(), 0};
    }
    out_mem = std::move(guard);
    return std::nullopt;
}

}  // namespace v8inject::core
