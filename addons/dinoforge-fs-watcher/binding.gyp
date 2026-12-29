{
  "targets": [
    {
      "target_name": "dinoforge-fs-watcher",
      "sources": [ "src/dinoforge_fs_watcher.cpp" ],
      "cflags_cc": [ "-std=c++20", "-Wall", "-Wextra", "-Werror", "-fPIC" ],
      "defines": [ "NAPI_VERSION=8", "NODE_GYP_MODULE_NAME=dinoforge_fs_watcher" ]
    }
  ]
}
