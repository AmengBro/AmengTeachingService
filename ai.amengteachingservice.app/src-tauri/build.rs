fn main() {
    // 【必须】把前端产物目录登记进变更监听。
    // 理由同 board（2026-09-19 踩坑）：tauri-build 自己只对 tauri.conf.json 和
    // capabilities/ 发 rerun-if-changed，**不含 frontendDist**。前端资源是在
    // build script 里生成到 OUT_DIR 的（按内容哈希命名），不登记就会出现
    // 「改前端 → build script 不重跑 → 打进 exe 的永远是老前端」，
    // 且构建成功、现象不变，极难排查。
    println!("cargo:rerun-if-changed=../dist");
    println!("cargo:rerun-if-changed=../dist/assets");
    println!("cargo:rerun-if-changed=../vite.config.js");

    tauri_build::build()
}
