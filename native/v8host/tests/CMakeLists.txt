add_executable(mock_v8_target
    mock_v8_target.cpp
)

target_link_options(mock_v8_target PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/DEF:${CMAKE_CURRENT_SOURCE_DIR}/mock_v8_target.def>
)

target_compile_definitions(mock_v8_target PRIVATE
    WIN32_LEAN_AND_MEAN
    NOMINMAX
    UNICODE
    _UNICODE
)

target_compile_options(mock_v8_target PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/W4 /permissive- /utf-8>
)

set_target_properties(mock_v8_target PROPERTIES OUTPUT_NAME "mock_v8_target")

add_executable(v8inject_test
    v8inject_test.cpp
)

target_compile_definitions(v8inject_test PRIVATE
    WIN32_LEAN_AND_MEAN
    NOMINMAX
    UNICODE
    _UNICODE
)

target_compile_options(v8inject_test PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/W4 /permissive- /utf-8>
)

target_link_libraries(v8inject_test PRIVATE
    v8inject_core
    psapi
)

add_dependencies(v8inject_test v8host v8inject mock_v8_target)

add_test(NAME v8inject_integration COMMAND v8inject_test)
