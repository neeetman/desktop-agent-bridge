#pragma once

#include <filesystem>
#include <utility>
#include <windows.h>

namespace v8inject::util {

class ScopedHandle {
public:
    ScopedHandle() noexcept = default;
    explicit ScopedHandle(HANDLE h) noexcept : h_(h) {}
    ScopedHandle(const ScopedHandle&)            = delete;
    ScopedHandle& operator=(const ScopedHandle&) = delete;

    ScopedHandle(ScopedHandle&& other) noexcept : h_(other.h_) { other.h_ = nullptr; }
    ScopedHandle& operator=(ScopedHandle&& other) noexcept {
        if (this != &other) {
            reset(other.h_);
            other.h_ = nullptr;
        }
        return *this;
    }
    ~ScopedHandle() { reset(); }

    [[nodiscard]] HANDLE get() const noexcept { return h_; }
    [[nodiscard]] bool   valid() const noexcept {
        return h_ != nullptr && h_ != INVALID_HANDLE_VALUE;
    }
    explicit operator bool() const noexcept { return valid(); }

    HANDLE release() noexcept { return std::exchange(h_, nullptr); }
    void   reset(HANDLE h = nullptr) noexcept {
        if (valid()) ::CloseHandle(h_);
        h_ = h;
    }

private:
    HANDLE h_ = nullptr;
};

class ScopedRemoteMem {
public:
    ScopedRemoteMem() noexcept = default;
    ScopedRemoteMem(HANDLE proc, LPVOID p) noexcept : proc_(proc), p_(p) {}
    ScopedRemoteMem(const ScopedRemoteMem&)            = delete;
    ScopedRemoteMem& operator=(const ScopedRemoteMem&) = delete;

    ScopedRemoteMem(ScopedRemoteMem&& o) noexcept : proc_(o.proc_), p_(o.p_) {
        o.proc_ = nullptr;
        o.p_    = nullptr;
    }
    ScopedRemoteMem& operator=(ScopedRemoteMem&& o) noexcept {
        if (this != &o) {
            free();
            proc_   = o.proc_;
            p_      = o.p_;
            o.proc_ = nullptr;
            o.p_    = nullptr;
        }
        return *this;
    }
    ~ScopedRemoteMem() { free(); }

    [[nodiscard]] LPVOID get() const noexcept { return p_; }
    [[nodiscard]] bool   valid() const noexcept { return p_ != nullptr; }
    explicit operator bool() const noexcept { return valid(); }

    LPVOID release() noexcept {
        auto p = p_;
        p_     = nullptr;
        proc_  = nullptr;
        return p;
    }

private:
    void free() noexcept {
        if (p_ && proc_) ::VirtualFreeEx(proc_, p_, 0, MEM_RELEASE);
        p_    = nullptr;
        proc_ = nullptr;
    }
    HANDLE proc_ = nullptr;
    LPVOID p_    = nullptr;
};

class ScopedLocalModule {
public:
    ScopedLocalModule() noexcept = default;
    explicit ScopedLocalModule(HMODULE m) noexcept : m_(m) {}
    ScopedLocalModule(const ScopedLocalModule&)            = delete;
    ScopedLocalModule& operator=(const ScopedLocalModule&) = delete;
    ~ScopedLocalModule() {
        if (m_) ::FreeLibrary(m_);
    }

    [[nodiscard]] HMODULE get() const noexcept { return m_; }
    explicit operator bool() const noexcept { return m_ != nullptr; }

private:
    HMODULE m_ = nullptr;
};

class ScopedMutexLock {
public:
    ScopedMutexLock() noexcept = default;
    ScopedMutexLock(HANDLE mutex, bool acquired) noexcept
        : mutex_(mutex), acquired_(acquired) {}
    ScopedMutexLock(const ScopedMutexLock&)            = delete;
    ScopedMutexLock& operator=(const ScopedMutexLock&) = delete;

    ScopedMutexLock(ScopedMutexLock&& o) noexcept
        : mutex_(o.mutex_), acquired_(o.acquired_) {
        o.mutex_    = nullptr;
        o.acquired_ = false;
    }
    ~ScopedMutexLock() {
        if (acquired_ && mutex_) ::ReleaseMutex(mutex_);
        if (mutex_) ::CloseHandle(mutex_);
    }

    [[nodiscard]] bool acquired() const noexcept { return acquired_; }

private:
    HANDLE mutex_    = nullptr;
    bool   acquired_ = false;
};

class ScopedFileDelete {
public:
    ScopedFileDelete() noexcept = default;
    explicit ScopedFileDelete(std::filesystem::path p) noexcept : path_(std::move(p)) {}
    ScopedFileDelete(const ScopedFileDelete&)            = delete;
    ScopedFileDelete& operator=(const ScopedFileDelete&) = delete;
    ~ScopedFileDelete() {
        if (!path_.empty()) ::DeleteFileW(path_.c_str());
    }

    void disarm() noexcept { path_.clear(); }

private:
    std::filesystem::path path_;
};

}  // namespace v8inject::util
