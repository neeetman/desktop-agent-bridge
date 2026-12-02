// v8host payload: injected into the Claude / Codex desktop (Electron) process.
//
// Replaces the Frida agent's trigger step. The old path waits for the desktop to
// make a napi_* callback before it can run code; that callback never fires while
// the desktop is idle or minimised to the tray, which is the "no Node-API
// callback" timeout. Here we instead hook the exported V8 Integer::New (which V8
// keeps calling a few times per second even when idle) and, on its first call,
// run a bootstrap script directly through the V8 C++ API, then unhook.
//
// V8 ABI for this build (confirmed empirically, x64):
//   * Indirect handles: a Local<T> is a handle-slot address; the slot holds a
//     full tagged pointer (pointer-compression cage base in the high bits).
//   * Static method returning a class by value: (out_ptr, args...)   [sret first]
//   * Member method returning a class by value: (this, out_ptr, args...)
//   * Member method returning bool: (this, args...) -> AL
//   The API `this` for a member call is the Local (the slot address), matching
//   v8::Utils::OpenHandle which reads *this.

#include <windows.h>
#include <MinHook.h>

// Mangled x64 export names (present on claude.exe and on Codex's chrome.dll).
static const char* kIntegerNew =
    "?New@Integer@v8@@SA?AV?$Local@VInteger@v8@@@2@PEAVIsolate@2@H@Z";
static const char* kGetCtx =
    "?GetCurrentContext@Isolate@v8@@QEAA?AV?$Local@VContext@v8@@@2@XZ";
static const char* kNewStr =
    "?NewFromUtf8@String@v8@@SA?AV?$MaybeLocal@VString@v8@@@2@PEAVIsolate@2@PEBDW4NewStringType@2@H@Z";
static const char* kCompile =
    "?Compile@Script@v8@@SA?AV?$MaybeLocal@VScript@v8@@@2@V?$Local@VContext@v8@@@2@V?$Local@VString@v8@@@2@PEAVScriptOrigin@2@@Z";
static const char* kRun =
    "?Run@Script@v8@@QEAA?AV?$MaybeLocal@VValue@v8@@@2@V?$Local@VContext@v8@@@2@@Z";
static const char* kBoolVal =
    "?BooleanValue@Value@v8@@QEBA_NPEAVIsolate@2@@Z";

using IntegerNew_t = void (*)(void* out, void* iso, int val);
using GetCtx_t     = void (*)(void* iso, void** out);
using NewStr_t     = void (*)(void** out, void* iso, const char* s, int type, int len);
using Compile_t    = void (*)(void** out, void* ctx, void* src, void* origin);
using Run_t        = void (*)(void* script, void** out, void* ctx);
using BoolVal_t    = bool (*)(void* value, void* iso);

static IntegerNew_t g_orig    = nullptr;
static GetCtx_t     g_getCtx  = nullptr;
static NewStr_t     g_newStr  = nullptr;
static Compile_t    g_compile = nullptr;
static Run_t        g_run     = nullptr;
static BoolVal_t    g_boolVal = nullptr;
static void*        g_hookAddr = nullptr;

static volatile LONG g_busy   = 0;
static volatile LONG g_done   = 0;
static volatile LONG g_result = -1;   // -1 none, 0/1 boolean value of the script

static void WriteProof(const char* text) {
  char tmp[MAX_PATH];
  DWORD n = GetTempPathA(MAX_PATH, tmp);
  if (n == 0 || n > MAX_PATH) return;
  char path[MAX_PATH + 64];
  wsprintfA(path, "%sv8host_proof_%lu.txt", tmp, GetCurrentProcessId());
  HANDLE h = CreateFileA(path, GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                         CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return;
  DWORD w = 0;
  WriteFile(h, text, lstrlenA(text), &w, nullptr);
  CloseHandle(h);
}

// Runs on the V8 main thread, inside the Integer::New detour (JS is executing,
// a context is entered, handle scopes are live). Compiles and runs "1<2" once.
static void ExecOnce(void* iso) {
  if (InterlockedCompareExchange(&g_busy, 1, 0) != 0) return;  // no re-entry
  if (g_done) { g_busy = 0; return; }

  void* ctx = nullptr;
  g_getCtx(iso, &ctx);
  if (!ctx) { g_busy = 0; return; }      // between contexts; a later call retries

  void* source = nullptr;
  g_newStr(&source, iso, "1<2", 1, -1);  // NewStringType=1, length=-1 (nul-terminated)
  if (!source) { g_busy = 0; return; }

  void* script = nullptr;
  g_compile(&script, ctx, source, nullptr);
  if (!script) { g_busy = 0; return; }

  void* value = nullptr;
  g_run(script, &value, ctx);
  if (!value) { g_busy = 0; return; }

  bool b = g_boolVal(value, iso);
  InterlockedExchange(&g_result, b ? 1 : 0);
  InterlockedExchange(&g_done, 1);
  g_busy = 0;
}

static void Detour_IntegerNew(void* out, void* iso, int val) {
  g_orig(out, iso, val);                 // never skip the original's effect
  if (!g_done && iso) ExecOnce(iso);
}

static DWORD WINAPI Bootstrap(LPVOID) {
  HMODULE mod = GetModuleHandleA("claude.exe");
  if (!mod) mod = GetModuleHandleA("chrome.dll");
  if (!mod) { WriteProof("error: no v8 module"); return 0; }

  g_getCtx   = reinterpret_cast<GetCtx_t>(GetProcAddress(mod, kGetCtx));
  g_newStr   = reinterpret_cast<NewStr_t>(GetProcAddress(mod, kNewStr));
  g_compile  = reinterpret_cast<Compile_t>(GetProcAddress(mod, kCompile));
  g_run      = reinterpret_cast<Run_t>(GetProcAddress(mod, kRun));
  g_boolVal  = reinterpret_cast<BoolVal_t>(GetProcAddress(mod, kBoolVal));
  g_hookAddr = reinterpret_cast<void*>(GetProcAddress(mod, kIntegerNew));
  if (!g_getCtx || !g_newStr || !g_compile || !g_run || !g_boolVal || !g_hookAddr) {
    WriteProof("error: missing v8 exports");
    return 0;
  }

  if (MH_Initialize() != MH_OK) { WriteProof("error: MH_Initialize"); return 0; }
  if (MH_CreateHook(g_hookAddr, reinterpret_cast<void*>(&Detour_IntegerNew),
                    reinterpret_cast<void**>(&g_orig)) != MH_OK) {
    WriteProof("error: MH_CreateHook");
    return 0;
  }
  if (MH_EnableHook(g_hookAddr) != MH_OK) { WriteProof("error: MH_EnableHook"); return 0; }
  WriteProof("armed: hook installed, waiting for first Integer::New");

  for (int i = 0; i < 600 && !g_done; ++i) Sleep(50);   // up to 30s

  MH_DisableHook(g_hookAddr);
  MH_RemoveHook(g_hookAddr);
  MH_Uninitialize();

  char buf[128];
  if (g_done)
    wsprintfA(buf, "ok: executed via Integer::New hook, boolval(1<2)=%ld, pid=%lu",
              g_result, GetCurrentProcessId());
  else
    wsprintfA(buf, "timeout: hook armed but Integer::New never fired, pid=%lu",
              GetCurrentProcessId());
  WriteProof(buf);
  return 0;
}

BOOL APIENTRY DllMain(HMODULE h, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    DisableThreadLibraryCalls(h);
    HANDLE t = CreateThread(nullptr, 0, Bootstrap, nullptr, 0, nullptr);
    if (t) CloseHandle(t);
  }
  return TRUE;
}
