{
  "targets": [
    {
      "target_name": "dinoforge-pty",
      "sources": [ "src/dinoforge_pty.cpp" ],
      "cflags_cc": [ "-std=c++20", "-Wall", "-Wextra", "-Werror", "-fPIC" ],
      "defines": [ "NAPI_VERSION=8", "NODE_GYP_MODULE_NAME=dinoforge_pty" ]
    }
  ]
}
