fn main() {
    // 【必须】把前端产物目录登记进变更监听。
    //
    // 为什么非加不可：tauri-build 自己只对 `tauri.conf.json` 和 `capabilities/`
    // 发 rerun-if-changed，**不含 frontendDist**。而前端资源是在 build script 里
    // 生成到 OUT_DIR 的（按内容哈希命名）。于是会出现这个致命组合：
    //   改前端 → build script 不重跑 → OUT_DIR 里的资源包还是旧的
    //   → 即使 `touch src/lib.rs` 强制重编 lib.rs，宏引用的仍是那份旧资源包
    //   → **打进 exe 的永远是老前端**，且「构建成功、现象不变」，极难排查。
    //
    // 踩坑记录（2026-09-19）：AI 面板各项改动两小时没进过 exe，
    // 页面报「无法访问此界面」（资源包与 HTML 的文件哈希对不上）。
    println!("cargo:rerun-if-changed=../dist");
    println!("cargo:rerun-if-changed=../dist/assets");
    println!("cargo:rerun-if-changed=../vite.config.js");

    tauri_build::build()
}
