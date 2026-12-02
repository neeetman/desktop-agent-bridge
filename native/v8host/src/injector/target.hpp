#pragma once

#include "v8inject/v8inject.hpp"

#include <optional>
#include <string>
#include <windows.h>

namespace v8inject::core {

struct ResolvedTarget {
    DWORD        pid = 0;
    std::wstring process_name;
};

[[nodiscard]] std::optional<Error> resolve_target(
    const TargetSpec& spec,
    ResolvedTarget& out);

}  // namespace v8inject::core
