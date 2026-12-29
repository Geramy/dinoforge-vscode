{
  "targets": [
    {
      "target_name": "spdlog",
      "sources": [ "src/spdlog_addon.cpp" ],
      "cflags_cc": [ "-std=c++20", "-Wall", "-Wextra", "-Werror", "-fPIC" ],
      "defines": [ "NAPI_VERSION=8", "NODE_GYP_MODULE_NAME=spdlog" ]
    }
  ]
}
