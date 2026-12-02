#include "v8inject/v8inject.hpp"

#include <psapi.h>
#include <windows.h>

#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <string>

namespace {

bool is_module_loaded(HANDLE proc, const wchar_t* base_name) {
    HMODULE mods[512] = {};
    DWORD   needed    = 0;
    if (!::EnumProcessModulesEx(proc, mods, sizeof(mods), &needed, LIST_MODULES_ALL)) {
        return false;
    }
    const DWORD count = needed / sizeof(HMODULE);
    for (DWORD i = 0; i < count; ++i) {
        wchar_t name[MAX_PATH] = {};
        if (::GetModuleBaseNameW(proc, mods[i], name, MAX_PATH) > 0) {
            if (_wcsicmp(name, base_name) == 0) return true;
        }
    }
    return false;
}

void require_true(bool cond, const char* msg) {
    if (!cond) {
        std::cerr << "FAIL: " << msg << std::endl;
        std::exit(1);
    }
}

}  // namespace

int main() {
    wchar_t self_buf[MAX_PATH * 4] = {};
    const DWORD self_len = ::GetModuleFileNameW(nullptr, self_buf, static_cast<DWORD>(std::size(self_buf)));
    require_true(self_len > 0, "GetModuleFileNameW(self)");
    const std::filesystem::path bin_dir  = std::filesystem::path(std::wstring_view(self_buf, self_len)).parent_path();
    const std::filesystem::path dll_path = bin_dir / L"v8host.dll";
    const std::filesystem::path cli_path = bin_dir / L"v8inject.exe";
    const std::filesystem::path tgt_path = bin_dir / L"mock_v8_target.exe";

    require_true(std::filesystem::exists(dll_path), "v8host.dll exists");
    require_true(std::filesystem::exists(cli_path), "v8inject.exe exists");
    require_true(std::filesystem::exists(tgt_path), "mock_v8_target.exe exists");

    // 1. Missing PID returns DESKTOP_NOT_RUNNING cleanly.
    {
        v8inject::InjectRequest bad{};
        bad.target.pid  = 99999999u;
        bad.dll_path    = dll_path;
        bad.script_utf8 = "{\"installed\":true}";
        const auto res = v8inject::eval_v8(bad);
        require_true(!res.success, "invalid PID fails");
        require_true(res.error.has_value() && res.error->stage == v8inject::Stage::LocateTarget, "LocateTarget stage");
    }

    // Spawn disposable mock_v8_target.exe.
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    std::wstring cmd = L"\"" + tgt_path.wstring() + L"\"";
    require_true(
        ::CreateProcessW(tgt_path.c_str(), cmd.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi) != FALSE,
        "spawn mock_v8_target.exe");

    struct CleanupTarget {
        PROCESS_INFORMATION pi;
        ~CleanupTarget() {
            ::TerminateProcess(pi.hProcess, 0);
            ::WaitForSingleObject(pi.hProcess, 2000);
            ::CloseHandle(pi.hThread);
            ::CloseHandle(pi.hProcess);
        }
    } guard{pi};

    // Give mock target a moment to enter its Integer::New loop.
    ::Sleep(60);

    // 2. First attach via CreateRemoteThread: skips worker isolate, evaluates on main isolate, unloads DLL.
    {
        v8inject::InjectRequest req{};
        req.target.pid      = pi.dwProcessId;
        req.dll_path        = dll_path;
        req.methods         = {v8inject::Method::CreateRemoteThread};
        req.module_hint     = "mock_v8_target.exe";
        req.script_utf8     = "{\"installed\":true,\"pass\":1}";
        req.exec_timeout_ms = 5000;
        req.unload_after    = true;

        const auto res = v8inject::eval_v8(req);
        if (!res.success) {
            std::cerr << "eval_v8 pass 1 error: "
                      << (res.error ? res.error->message : "unknown") << std::endl;
        }
        require_true(res.success, "eval_v8 pass 1 succeeded");
        require_true(res.payload_output == "{\"installed\":true,\"pass\":1}", "pass 1 JSON output matches");
        require_true(res.unloaded, "v8host.dll unloaded after pass 1");
        require_true(!is_module_loaded(pi.hProcess, L"v8host.dll"), "v8host.dll absent from module list");
    }

    // 3. Second attach to the SAME PID via NtCreateThreadEx: proves clean re-load & re-hook!
    {
        v8inject::InjectRequest req{};
        req.target.pid      = pi.dwProcessId;
        req.dll_path        = dll_path;
        req.methods         = {v8inject::Method::NtCreateThreadEx};
        req.module_hint     = "mock_v8_target.exe";
        req.script_utf8     = "{\"installed\":true,\"pass\":2}";
        req.exec_timeout_ms = 5000;
        req.unload_after    = true;

        const auto res = v8inject::eval_v8(req);
        require_true(res.success, "eval_v8 pass 2 (NtCreateThreadEx) succeeded");
        require_true(res.payload_output == "{\"installed\":true,\"pass\":2}", "pass 2 JSON output matches");
        require_true(res.unloaded, "v8host.dll unloaded after pass 2");
    }

    // 4. Compile error maps to EVALUATION_FAILED cleanly.
    {
        v8inject::InjectRequest req{};
        req.target.pid      = pi.dwProcessId;
        req.dll_path        = dll_path;
        req.module_hint     = "mock_v8_target.exe";
        req.script_utf8     = "__COMPILE_ERROR__";
        req.exec_timeout_ms = 5000;

        const auto res = v8inject::eval_v8(req);
        require_true(!res.success, "compile failure reported");
        require_true(res.error.has_value() && res.error->code == "EVALUATION_FAILED", "EVALUATION_FAILED code");
    }

    // 5. CLI --stdin JSON protocol end-to-end test.
    {
        SECURITY_ATTRIBUTES sa{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        HANDLE in_r = nullptr, in_w = nullptr, out_r = nullptr, out_w = nullptr;
        require_true(::CreatePipe(&in_r, &in_w, &sa, 0) != FALSE, "CreatePipe(stdin)");
        require_true(::CreatePipe(&out_r, &out_w, &sa, 0) != FALSE, "CreatePipe(stdout)");
        ::SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
        ::SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);

        STARTUPINFOW csi{};
        csi.cb         = sizeof(csi);
        csi.dwFlags    = STARTF_USESTDHANDLES;
        csi.hStdInput  = in_r;
        csi.hStdOutput = out_w;
        csi.hStdError  = out_w;
        PROCESS_INFORMATION cpi{};
        std::wstring cli_cmd = L"\"" + cli_path.wstring() + L"\" --stdin";
        require_true(
            ::CreateProcessW(cli_path.c_str(), cli_cmd.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &csi, &cpi) != FALSE,
            "spawn v8inject.exe --stdin");
        ::CloseHandle(in_r);
        ::CloseHandle(out_w);

        const std::string payload_json =
            "{\"pid\":" + std::to_string(pi.dwProcessId) +
            ",\"module\":\"mock_v8_target.exe\""
            ",\"timeoutMs\":5000"
            ",\"script\":\"{\\\"installed\\\":true,\\\"cli\\\":true}\"}";
        DWORD written = 0;
        ::WriteFile(in_w, payload_json.data(), static_cast<DWORD>(payload_json.size()), &written, nullptr);
        ::CloseHandle(in_w);

        std::string cli_out;
        char buf[512];
        DWORD got = 0;
        while (::ReadFile(out_r, buf, sizeof(buf), &got, nullptr) && got > 0) {
            cli_out.append(buf, got);
        }
        ::CloseHandle(out_r);
        ::WaitForSingleObject(cpi.hProcess, 10000);
        DWORD exit_code = 1;
        ::GetExitCodeProcess(cpi.hProcess, &exit_code);
        ::CloseHandle(cpi.hThread);
        ::CloseHandle(cpi.hProcess);

        if (exit_code != 0) {
            std::cerr << "CLI stdout/stderr: " << cli_out << std::endl;
        }
        require_true(exit_code == 0, "v8inject.exe --stdin exit code 0");
        require_true(cli_out.find("\"ok\":true") != std::string::npos, "CLI output ok:true");
        require_true(cli_out.find("\\\"cli\\\":true") != std::string::npos, "CLI output contains escaped script JSON");
    }

    std::cout << "All native V8 injection integration tests passed." << std::endl;
    return 0;
}
