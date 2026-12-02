cmake_minimum_required(VERSION 3.20)
project(v8host LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(minhook CONFIG REQUIRED)

# Payload: loaded into the Claude/Codex desktop process. Hooks the exported V8
# Integer::New, and on its first call (while JS is running) compiles and runs a
# bootstrap script through the V8 C++ API, then unhooks. Replaces the Frida
# agent's "wait for a napi callback" step, which does not fire while idle.
add_library(v8host SHARED src/payload.cpp)
target_link_libraries(v8host PRIVATE minhook::minhook)
set_target_properties(v8host PROPERTIES OUTPUT_NAME "v8host")

# Loading the payload into the desktop process reuses the bridge's existing
# attach mechanism; this project builds the payload only.
