#pragma once

#include "protocol.hpp"
#include "v8inject/v8inject.hpp"

#include <filesystem>
#include <optional>
#include <string>

namespace v8inject::core {

struct StagedJob {
    std::filesystem::path request_path;
    std::filesystem::path response_path;
};

[[nodiscard]] std::optional<Error> stage_job_files(
    DWORD pid,
    const InjectRequest& req,
    StagedJob& out);

[[nodiscard]] std::optional<Error> read_job_response(
    const std::filesystem::path& response_path,
    std::uint32_t& out_status,
    std::string& out_payload);

}  // namespace v8inject::core
