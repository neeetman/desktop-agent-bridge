#pragma once

#include <windows.h>

namespace v8inject::nt {

using NtCreateThreadEx_t = LONG(NTAPI*)(
    PHANDLE            ThreadHandle,
    ACCESS_MASK        DesiredAccess,
    PVOID              ObjectAttributes,
    HANDLE             ProcessHandle,
    PVOID              StartRoutine,
    PVOID              Argument,
    ULONG              CreateFlags,
    SIZE_T             ZeroBits,
    SIZE_T             StackSize,
    SIZE_T             MaximumStackSize,
    PVOID              AttributeList);

using NtResumeProcess_t = LONG(NTAPI*)(HANDLE ProcessHandle);

NtCreateThreadEx_t get_NtCreateThreadEx() noexcept;
NtResumeProcess_t  get_NtResumeProcess() noexcept;

}  // namespace v8inject::nt
