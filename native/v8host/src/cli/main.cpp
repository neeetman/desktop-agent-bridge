#include "v8inject/v8inject.hpp"

#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <string_view>
#include <windows.h>

namespace {

std::string wide_to_utf8(std::wstring_view ws) {
    if (ws.empty()) return {};
    const int n = ::WideCharToMultiByte(
        CP_UTF8, 0, ws.data(), static_cast<int>(ws.size()), nullptr, 0, nullptr, nullptr);
    if (n <= 0) return {};
    std::string out(static_cast<std::size_t>(n), '\0');
    ::WideCharToMultiByte(
        CP_UTF8, 0, ws.data(), static_cast<int>(ws.size()), out.data(), n, nullptr, nullptr);
    return out;
}

std::wstring utf8_to_wide(std::string_view s) {
    if (s.empty()) return {};
    const int n = ::MultiByteToWideChar(
        CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) return {};
    std::wstring out(static_cast<std::size_t>(n), L'\0');
    ::MultiByteToWideChar(
        CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n);
    return out;
}

std::string json_escape(std::string_view s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b";  break;
            case '\f': out += "\\f";  break;
            case '\n': out += "\\n";  break;
            case '\r': out += "\\r";  break;
            case '\t': out += "\\t";  break;
            default:
                if (c < 0x20) {
                    char buf[8] = {};
                    std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    return out;
}

// Minimal flat JSON object reader for structured stdin payloads:
// {"pid":123,"dllPath":"...","script":"...","module":"...","timeoutMs":45000,"resume":false,"unload":true}
class FlatJsonReader {
public:
    explicit FlatJsonReader(std::string_view src) : s_(src) {}

    bool parse(std::map<std::string, std::string>& fields) {
        skip_ws();
        if (!consume('{')) return false;
        skip_ws();
        if (consume('}')) return true;
        while (true) {
            skip_ws();
            std::string key;
            if (!parse_string(key)) return false;
            skip_ws();
            if (!consume(':')) return false;
            skip_ws();
            std::string val;
            if (!parse_value(val)) return false;
            fields[std::move(key)] = std::move(val);
            skip_ws();
            if (consume(',')) continue;
            if (consume('}')) return true;
            return false;
        }
    }

private:
    void skip_ws() {
        while (pos_ < s_.size() && std::isspace(static_cast<unsigned char>(s_[pos_]))) ++pos_;
    }

    bool consume(char ch) {
        if (pos_ < s_.size() && s_[pos_] == ch) {
            ++pos_;
            return true;
        }
        return false;
    }

    static void append_utf8_codepoint(std::string& out, std::uint32_t cp) {
        if (cp <= 0x7Fu) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FFu) {
            out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        } else if (cp <= 0xFFFFu) {
            out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        } else {
            out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        }
    }

    bool parse_hex4(std::uint32_t& out) {
        if (pos_ + 4 > s_.size()) return false;
        out = 0;
        for (int i = 0; i < 4; ++i) {
            const char c = s_[pos_++];
            out <<= 4;
            if (c >= '0' && c <= '9') out |= static_cast<std::uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') out |= static_cast<std::uint32_t>(10 + c - 'a');
            else if (c >= 'A' && c <= 'F') out |= static_cast<std::uint32_t>(10 + c - 'A');
            else return false;
        }
        return true;
    }

    bool parse_string(std::string& out) {
        if (!consume('"')) return false;
        out.clear();
        while (pos_ < s_.size()) {
            const char c = s_[pos_++];
            if (c == '"') return true;
            if (c != '\\') {
                out.push_back(c);
                continue;
            }
            if (pos_ >= s_.size()) return false;
            const char esc = s_[pos_++];
            switch (esc) {
                case '"':  out.push_back('"');  break;
                case '\\': out.push_back('\\'); break;
                case '/':  out.push_back('/');  break;
                case 'b':  out.push_back('\b'); break;
                case 'f':  out.push_back('\f'); break;
                case 'n':  out.push_back('\n'); break;
                case 'r':  out.push_back('\r'); break;
                case 't':  out.push_back('\t'); break;
                case 'u': {
                    std::uint32_t u1 = 0;
                    if (!parse_hex4(u1)) return false;
                    if (u1 >= 0xD800u && u1 <= 0xDBFFu &&
                        pos_ + 2 <= s_.size() && s_[pos_] == '\\' && s_[pos_ + 1] == 'u') {
                        pos_ += 2;
                        std::uint32_t u2 = 0;
                        if (!parse_hex4(u2)) return false;
                        const std::uint32_t cp = 0x10000u + (((u1 - 0xD800u) << 10) | (u2 - 0xDC00u));
                        append_utf8_codepoint(out, cp);
                    } else {
                        append_utf8_codepoint(out, u1);
                    }
                    break;
                }
                default:
                    return false;
            }
        }
        return false;
    }

    bool parse_value(std::string& out) {
        if (pos_ >= s_.size()) return false;
        if (s_[pos_] == '"') return parse_string(out);
        const std::size_t start = pos_;
        while (pos_ < s_.size() && s_[pos_] != ',' && s_[pos_] != '}' &&
               !std::isspace(static_cast<unsigned char>(s_[pos_]))) {
            ++pos_;
        }
        if (pos_ == start) return false;
        out.assign(s_.substr(start, pos_ - start));
        return true;
    }

    std::string_view s_;
    std::size_t      pos_ = 0;
};

std::string read_file_bytes(const std::filesystem::path& p) {
    std::ifstream in(p, std::ios::binary);
    if (!in) return {};
    std::ostringstream ss;
    ss << in.rdbuf();
    return ss.str();
}

void emit_result(const v8inject::InjectResult& r) {
    char base_hex[32] = {};
    std::snprintf(base_hex, sizeof(base_hex), "0x%llx", static_cast<unsigned long long>(r.remote_module_base));
    if (r.success) {
        std::cout << "{\"ok\":true"
                  << ",\"pid\":" << r.resolved_pid
                  << ",\"processName\":\"" << json_escape(wide_to_utf8(r.resolved_process_name)) << "\""
                  << ",\"method\":\"" << v8inject::to_string(r.method_used) << "\""
                  << ",\"moduleBase\":\"" << base_hex << "\""
                  << ",\"unloaded\":" << (r.unloaded ? "true" : "false")
                  << ",\"output\":\"" << json_escape(r.payload_output) << "\"}"
                  << std::endl;
    } else {
        const auto err = r.error.value_or(v8inject::Error{});
        std::cout << "{\"ok\":false"
                  << ",\"pid\":" << r.resolved_pid
                  << ",\"stage\":\"" << v8inject::to_string(err.stage) << "\""
                  << ",\"code\":\"" << json_escape(err.code) << "\""
                  << ",\"error\":\"" << json_escape(err.message) << "\""
                  << ",\"win32Error\":" << err.win32_error
                  << ",\"ntStatus\":" << err.nt_status << "}"
                  << std::endl;
    }
}

}  // namespace

int main(int argc, char** argv) {
    v8inject::InjectRequest req{};
    bool stdin_mode  = false;
    bool dll_only    = false;
    DWORD resume_only_pid = 0;

    for (int i = 1; i < argc; ++i) {
        const std::string_view arg = argv[i];
        auto next_val = [&](const char* flag) -> std::string_view {
            if (i + 1 >= argc) {
                std::cout << "{\"ok\":false,\"code\":\"BAD_ARGUMENTS\",\"error\":\"Missing value for " << flag << "\"}" << std::endl;
                std::exit(2);
            }
            return argv[++i];
        };
        if (arg == "--stdin") {
            stdin_mode = true;
        } else if (arg == "--dll-only") {
            dll_only = true;
        } else if (arg == "--resume-pid") {
            resume_only_pid = static_cast<DWORD>(std::strtoul(std::string(next_val("--resume-pid")).c_str(), nullptr, 10));
        } else if (arg == "--pid") {
            req.target.pid = static_cast<DWORD>(std::strtoul(std::string(next_val("--pid")).c_str(), nullptr, 10));
        } else if (arg == "--process") {
            req.target.process_name = utf8_to_wide(next_val("--process"));
        } else if (arg == "--dll") {
            req.dll_path = utf8_to_wide(next_val("--dll"));
        } else if (arg == "--script") {
            req.script_utf8 = std::string(next_val("--script"));
        } else if (arg == "--script-file") {
            req.script_utf8 = read_file_bytes(utf8_to_wide(next_val("--script-file")));
        } else if (arg == "--module") {
            req.module_hint = std::string(next_val("--module"));
        } else if (arg == "--work-dir") {
            req.work_dir = utf8_to_wide(next_val("--work-dir"));
        } else if (arg == "--timeout-ms") {
            req.exec_timeout_ms = static_cast<DWORD>(std::strtoul(std::string(next_val("--timeout-ms")).c_str(), nullptr, 10));
        } else if (arg == "--method") {
            if (auto m = v8inject::parse_method(next_val("--method"))) {
                req.methods.push_back(*m);
            }
        } else if (arg == "--resume") {
            req.resume_process = true;
        } else if (arg == "--no-unload") {
            req.unload_after = false;
        }
    }

    if (resume_only_pid != 0) {
        if (auto err = v8inject::resume_target_process(resume_only_pid)) {
            std::cout << "{\"ok\":false,\"code\":\"" << json_escape(err->code)
                      << "\",\"error\":\"" << json_escape(err->message) << "\"}" << std::endl;
            return 1;
        }
        std::cout << "{\"ok\":true,\"pid\":" << resume_only_pid << "}" << std::endl;
        return 0;
    }

    if (stdin_mode) {
        std::ostringstream ss;
        ss << std::cin.rdbuf();
        const std::string stdin_text = ss.str();
        std::map<std::string, std::string> fields;
        FlatJsonReader reader(stdin_text);
        if (!reader.parse(fields)) {
            std::cout << "{\"ok\":false,\"code\":\"BAD_ARGUMENTS\",\"error\":\"Invalid JSON on stdin\"}" << std::endl;
            return 2;
        }
        if (auto it = fields.find("pid"); it != fields.end() && it->second != "null" && !it->second.empty()) {
            req.target.pid = static_cast<DWORD>(std::strtoul(it->second.c_str(), nullptr, 10));
        }
        if (auto it = fields.find("processName"); it != fields.end() && !it->second.empty() && it->second != "null") {
            req.target.process_name = utf8_to_wide(it->second);
        }
        if (auto it = fields.find("dllPath"); it != fields.end() && !it->second.empty()) {
            req.dll_path = utf8_to_wide(it->second);
        }
        if (auto it = fields.find("script"); it != fields.end()) {
            req.script_utf8 = it->second;
        }
        if (auto it = fields.find("scriptFile"); it != fields.end() && !it->second.empty() && it->second != "null") {
            req.script_utf8 = read_file_bytes(utf8_to_wide(it->second));
        }
        if (auto it = fields.find("module"); it != fields.end() && it->second != "null") {
            req.module_hint = it->second;
        }
        if (auto it = fields.find("workDir"); it != fields.end() && !it->second.empty() && it->second != "null") {
            req.work_dir = utf8_to_wide(it->second);
        }
        if (auto it = fields.find("timeoutMs"); it != fields.end() && !it->second.empty() && it->second != "null") {
            req.exec_timeout_ms = static_cast<DWORD>(std::strtoul(it->second.c_str(), nullptr, 10));
        }
        if (auto it = fields.find("loadTimeoutMs"); it != fields.end() && !it->second.empty() && it->second != "null") {
            req.load_timeout_ms = static_cast<DWORD>(std::strtoul(it->second.c_str(), nullptr, 10));
        }
        if (auto it = fields.find("method"); it != fields.end() && !it->second.empty() && it->second != "null") {
            if (auto m = v8inject::parse_method(it->second)) req.methods.push_back(*m);
        }
        if (auto it = fields.find("resume"); it != fields.end()) {
            req.resume_process = (it->second == "true" || it->second == "1");
        }
        if (auto it = fields.find("unload"); it != fields.end()) {
            req.unload_after = !(it->second == "false" || it->second == "0");
        }
    }

    if (req.dll_path.empty()) {
        wchar_t self_exe[MAX_PATH * 4] = {};
        const DWORD len = ::GetModuleFileNameW(nullptr, self_exe, static_cast<DWORD>(std::size(self_exe)));
        if (len > 0) {
            req.dll_path = std::filesystem::path(std::wstring_view(self_exe, len)).parent_path() / L"v8host.dll";
        }
    }

    const v8inject::InjectResult res = dll_only ? v8inject::inject_dll(req) : v8inject::eval_v8(req);
    emit_result(res);
    return res.success ? 0 : 1;
}
