#pragma once

#include <cstdint>

namespace v8host_proto {

inline constexpr std::uint32_t kJobRequestMagic    = 0x4A483856u;  // 'V8HJ'
inline constexpr std::uint32_t kJobResponseMagic   = 0x52483856u;  // 'V8HR'
inline constexpr std::uint32_t kJobProtocolVersion = 1u;

inline constexpr const char* kPayloadExportName = "V8HostExecute";

enum class PayloadStatus : std::uint32_t {
    Ok               = 0,
    BadRequest       = 1,
    NoV8Module       = 2,
    MissingV8Exports = 3,
    HookFailed       = 4,
    Timeout          = 5,
    CompileFailed    = 6,
    RunFailed        = 7,
    ExceptionCaught  = 8,
    ReadbackFailed   = 9,
};

#pragma pack(push, 1)
struct JobRequestHeader {
    std::uint32_t magic;          // kJobRequestMagic
    std::uint32_t version;        // kJobProtocolVersion
    std::uint32_t timeout_ms;     // max wait for Integer::New + V8 evaluation
    std::uint32_t module_len;     // UTF-8 byte length of module_hint (0 = auto)
    std::uint32_t response_wlen;  // wchar_t count of UTF-16 response file path (no NUL)
    std::uint32_t script_len;     // UTF-8 byte length of JavaScript source
};

struct JobResponseHeader {
    std::uint32_t magic;          // kJobResponseMagic
    std::uint32_t version;        // kJobProtocolVersion
    std::uint32_t status;         // PayloadStatus
    std::uint32_t payload_len;    // UTF-8 byte length of result or diagnostic error
};
#pragma pack(pop)

}  // namespace v8host_proto
