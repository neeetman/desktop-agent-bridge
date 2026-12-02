// Disposable mock V8 host process for offline CTest verification.
// Exports the exact mangled x64 V8 symbols with matching sret/member ABI and
// ticks Integer::New on both a worker isolate and the main isolate.

#include <windows.h>

#include <atomic>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace {

struct MockIsolate {
    bool is_main = false;
    int  evals   = 0;
};

struct MockSlot {
    std::string text;
};

static MockIsolate g_mainIso{true, 0};
static MockIsolate g_workerIso{false, 0};
static MockSlot    g_ctxSlot{"context"};
static std::mutex  g_slotMutex;
static std::vector<std::unique_ptr<MockSlot>> g_slots;

void* make_slot(std::string s) {
    std::lock_guard<std::mutex> lock(g_slotMutex);
    g_slots.push_back(std::make_unique<MockSlot>(std::move(s)));
    return g_slots.back().get();
}

}  // namespace

extern "C" {

__declspec(noinline) void Mock_Integer_New(void** out, void* iso, int val) {
    // Give MinHook plenty of prologue bytes (>= 14 bytes on x64).
    volatile int sink = val + (iso ? 1 : 0);
    if (out) *out = reinterpret_cast<void*>(static_cast<std::uintptr_t>(0x1000 + sink));
}

bool Mock_Isolate_InContext(void* iso) {
    return iso != nullptr;
}

void Mock_Isolate_GetCurrentContext(void* iso, void** out) {
    if (out) *out = iso ? &g_ctxSlot : nullptr;
}

void Mock_String_NewFromUtf8(void** out, void* iso, const char* s, int /*type*/, int len) {
    if (!out || !iso || !s) return;
    const std::size_t n = len >= 0 ? static_cast<std::size_t>(len) : std::strlen(s);
    *out = make_slot(std::string(s, n));
}

void Mock_Script_Compile(void** out, void* ctx, void* src, void* /*origin*/) {
    if (!out || !ctx || !src) return;
    auto* slot = static_cast<MockSlot*>(src);
    if (slot->text == "__COMPILE_ERROR__") {
        *out = nullptr;
        return;
    }
    *out = make_slot(slot->text);
}

void Mock_Script_Run(void* script, void** out, void* ctx) {
    if (!script || !out || !ctx) return;
    auto* slot = static_cast<MockSlot*>(script);
    if (slot->text == "__RUN_ERROR__") {
        *out = nullptr;
        return;
    }
    *out = make_slot(slot->text);
}

std::size_t Mock_String_Utf8Length(void* value, void* iso) {
    if (!value || !iso) return 0;
    auto* m_iso = static_cast<MockIsolate*>(iso);
    if (!m_iso->is_main) {
        static const std::string kWorkerSkip = "{\"installed\":false,\"reason\":\"not main thread\"}";
        return kWorkerSkip.size();
    }
    auto* slot = static_cast<MockSlot*>(value);
    return slot->text.size();
}

std::size_t Mock_String_WriteUtf8(void* value, void* iso, char* buf, std::size_t cap, int /*options*/, std::size_t* nchars) {
    if (!value || !iso || !buf || cap == 0) return 0;
    auto* m_iso = static_cast<MockIsolate*>(iso);
    std::string payload;
    if (!m_iso->is_main) {
        payload = "{\"installed\":false,\"reason\":\"not main thread\"}";
    } else {
        m_iso->evals++;
        payload = static_cast<MockSlot*>(value)->text;
    }
    const std::size_t to_copy = payload.size() < (cap - 1) ? payload.size() : (cap - 1);
    std::memcpy(buf, payload.data(), to_copy);
    buf[to_copy] = '\0';
    if (nchars) *nchars = to_copy;
    return to_copy;
}

void Mock_TryCatch_Ctor(void* self, void* iso) {
    if (self) std::memset(self, 0, 48);
    (void)iso;
}

void Mock_TryCatch_Dtor(void* /*self*/) {}

bool Mock_TryCatch_HasCaught(const void* /*self*/) {
    return false;
}

}  // extern "C"

int main() {
    using ExportedIntegerNew = void (*)(void**, void*, int);
    HMODULE self = ::GetModuleHandleW(nullptr);
    auto fn = reinterpret_cast<ExportedIntegerNew>(
        ::GetProcAddress(self, "?New@Integer@v8@@SA?AV?$Local@VInteger@v8@@@2@PEAVIsolate@2@H@Z"));
    if (!fn) return 2;

    // Run for up to 20s; parent test terminates us as soon as assertions pass.
    for (int tick = 0; tick < 2000; ++tick) {
        void* slot = nullptr;
        // Worker isolate fires first on every tick to verify worker-isolate skipping!
        fn(&slot, &g_workerIso, tick);
        ::Sleep(5);
        fn(&slot, &g_mainIso, tick);
        ::Sleep(5);
    }
    return 0;
}
