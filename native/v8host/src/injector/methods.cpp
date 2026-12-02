#include "injector/methods.hpp"

#include "nt/nt_funcs.hpp"
#include "util/scoped.hpp"

#include <windows.h>

namespace v8inject::methods {

namespace {

LaunchResult wait_for_thread(HANDLE thread, DWORD timeout_ms) {
    const DWORD wait = ::WaitForSingleObject(thread, timeout_ms);
    if (wait == WAIT_TIMEOUT) {
        return {0, Error{Stage::WaitRemote, "ATTACHMENT_TIMEOUT", "Remote bootstrap thread timed out", 0, 0}};
    }
    if (wait != WAIT_OBJECT_0) {
        return {0, Error{Stage::WaitRemote, "ATTACHMENT_ERROR", "WaitForSingleObject failed", ::GetLastError(), 0}};
    }
    DWORD exit_code = 0;
    if (!::GetExitCodeThread(thread, &exit_code)) {
        return {0, Error{Stage::WaitRemote, "ATTACHMENT_ERROR", "GetExitCodeThread failed", ::GetLastError(), 0}};
    }
    return {static_cast<std::uintptr_t>(exit_code), std::nullopt};
}

class CreateRemoteThreadMethod final : public ILaunchMethod {
public:
    Method id() const noexcept override { return Method::CreateRemoteThread; }

    LaunchResult launch(const LaunchContext& ctx) override {
        util::ScopedHandle thread{
            ::CreateRemoteThread(ctx.process, nullptr, 0, ctx.start_routine, ctx.argument, 0, nullptr)
        };
        if (!thread) {
            const DWORD err = ::GetLastError();
            return {0, Error{
                Stage::LaunchRemote,
                err == ERROR_ACCESS_DENIED ? "ACCESS_DENIED" : "ATTACHMENT_ERROR",
                "CreateRemoteThread failed",
                err,
                0,
            }};
        }
        return wait_for_thread(thread.get(), ctx.timeout_ms);
    }
};

class NtCreateThreadExMethod final : public ILaunchMethod {
public:
    Method id() const noexcept override { return Method::NtCreateThreadEx; }

    LaunchResult launch(const LaunchContext& ctx) override {
        auto fn = nt::get_NtCreateThreadEx();
        if (!fn) {
            return {0, Error{Stage::ResolveRoutine, "ATTACHMENT_ERROR", "NtCreateThreadEx unavailable", 0, 0}};
        }
        HANDLE thread_raw = nullptr;
        const LONG st = fn(
            &thread_raw,
            THREAD_ALL_ACCESS,
            nullptr,
            ctx.process,
            reinterpret_cast<PVOID>(ctx.start_routine),
            ctx.argument,
            0UL,
            0,
            0,
            0,
            nullptr);
        if (st < 0 || !thread_raw) {
            return {0, Error{
                Stage::LaunchRemote,
                "ATTACHMENT_ERROR",
                "NtCreateThreadEx failed",
                ::GetLastError(),
                st,
            }};
        }
        util::ScopedHandle thread{thread_raw};
        return wait_for_thread(thread.get(), ctx.timeout_ms);
    }
};

}  // namespace

std::unique_ptr<ILaunchMethod> make_method(Method m) {
    switch (m) {
        case Method::CreateRemoteThread:
            return std::make_unique<CreateRemoteThreadMethod>();
        case Method::NtCreateThreadEx:
            return std::make_unique<NtCreateThreadExMethod>();
        case Method::QueueUserAPC:
            return nullptr;
    }
    return nullptr;
}

}  // namespace v8inject::methods
