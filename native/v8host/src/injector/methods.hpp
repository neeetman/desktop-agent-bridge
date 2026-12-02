#pragma once

#include "v8inject/v8inject.hpp"

#include <memory>
#include <optional>
#include <windows.h>

namespace v8inject::methods {

struct LaunchContext {
    HANDLE                 process       = nullptr;
    DWORD                  pid           = 0;
    LPTHREAD_START_ROUTINE start_routine = nullptr;
    LPVOID                 argument      = nullptr;
    DWORD                  timeout_ms    = 10000;
};

struct LaunchResult {
    std::uintptr_t return_value = 0;
    std::optional<Error> error;
};

class ILaunchMethod {
public:
    virtual ~ILaunchMethod() = default;
    [[nodiscard]] virtual Method id() const noexcept = 0;
    [[nodiscard]] virtual LaunchResult launch(const LaunchContext& ctx) = 0;
};

[[nodiscard]] std::unique_ptr<ILaunchMethod> make_method(Method m);

}  // namespace v8inject::methods
