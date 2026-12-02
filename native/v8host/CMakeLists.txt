cmake_minimum_required(VERSION 3.21)

project(v8host
    VERSION     0.2.0
    DESCRIPTION "Desktop Agent Bridge native V8 bootstrap host and loader"
    LANGUAGES   CXX
)

if(NOT WIN32)
    message(FATAL_ERROR "v8host targets Windows x64 only.")
endif()

if(CMAKE_SIZEOF_VOID_P EQUAL 4)
    message(FATAL_ERROR "v8host supports x64 only.")
endif()

set(CMAKE_CXX_STANDARD          20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS        OFF)

foreach(cfg "" _DEBUG _RELEASE _RELWITHDEBINFO _MINSIZEREL)
    set(CMAKE_RUNTIME_OUTPUT_DIRECTORY${cfg} ${CMAKE_BINARY_DIR}/bin)
    set(CMAKE_LIBRARY_OUTPUT_DIRECTORY${cfg} ${CMAKE_BINARY_DIR}/bin)
    set(CMAKE_ARCHIVE_OUTPUT_DIRECTORY${cfg} ${CMAKE_BINARY_DIR}/lib)
endforeach()

find_package(minhook CONFIG REQUIRED)

# ---- 1. Payload DLL loaded into the Electron host process -------------------
add_library(v8host SHARED
    src/payload.cpp
)

target_include_directories(v8host PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/src
)

target_compile_definitions(v8host PRIVATE
    WIN32_LEAN_AND_MEAN
    NOMINMAX
    UNICODE
    _UNICODE
)

target_compile_options(v8host PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/W4 /permissive- /utf-8>
)

target_link_libraries(v8host PRIVATE
    minhook::minhook
)

set_target_properties(v8host PROPERTIES OUTPUT_NAME "v8host")

# ---- 2. Loader static library (reusable by CLI and C++ tests) ---------------
add_library(v8inject_core STATIC
    src/injector/v8inject.cpp
    src/injector/ipc_job.cpp
    src/injector/target.cpp
    src/injector/methods.cpp
    src/nt/nt_funcs.cpp
)

target_include_directories(v8inject_core
    PUBLIC
        ${CMAKE_CURRENT_SOURCE_DIR}/include
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/src
)

target_compile_definitions(v8inject_core PUBLIC
    WIN32_LEAN_AND_MEAN
    NOMINMAX
    UNICODE
    _UNICODE
)

target_compile_options(v8inject_core PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/W4 /permissive- /utf-8>
)

target_link_libraries(v8inject_core PUBLIC
    psapi
)

# ---- 3. CLI executable invoked by Python/Node attach coordinator ------------
add_executable(v8inject
    src/cli/main.cpp
)

target_include_directories(v8inject PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/src
)

target_compile_options(v8inject PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/W4 /permissive- /utf-8>
)

target_link_libraries(v8inject PRIVATE
    v8inject_core
)

set_target_properties(v8inject PROPERTIES OUTPUT_NAME "v8inject")

# ---- 4. Self-contained offline CTest suite ----------------------------------
enable_testing()
option(V8HOST_BUILD_TESTS "Build mock V8 host and integration tests" ON)
if(V8HOST_BUILD_TESTS AND EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/tests/CMakeLists.txt")
    add_subdirectory(tests)
endif()
