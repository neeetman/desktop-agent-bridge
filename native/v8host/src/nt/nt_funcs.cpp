#include "nt/nt_funcs.hpp"

namespace v8inject::nt {

namespace {

template <typename Fn>
Fn resolve_ntdll(const char* name) noexcept {
    static HMODULE ntdll = ::GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) return nullptr;
    return reinterpret_cast<Fn>(::GetProcAddress(ntdll, name));
}

}  // namespace

NtCreateThreadEx_t get_NtCreateThreadEx() noexcept {
    static auto fn = resolve_ntdll<NtCreateThreadEx_t>("NtCreateThreadEx");
    return fn;
}

NtResumeProcess_t get_NtResumeProcess() noexcept {
    static auto fn = resolve_ntdll<NtResumeProcess_t>("NtResumeProcess");
    return fn;
}

}  // namespace v8inject::nt
