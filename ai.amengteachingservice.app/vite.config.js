import { defineConfig } from "vite";
import { resolve } from "node:path";

const root = import.meta.dirname;
const host = process.env.TAURI_DEV_HOST;

// AI 面板独立成程序（2026-10-25 从 board 拆出）。
// 🔴 刻意不清空 dist：与 board 同一个理由 —— 本环境的 Node 删除操作被安全删除
//    shim 接管，它在中文路径下会把路径编码搞乱，回收站调用失败后 fail-closed，
//   构建会直接挂掉。产物文件名带 hash，不清空也不会互相覆盖错。
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1422,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host ? { protocol: "ws", host, port: 1423 } : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "chrome110",
    sourcemap: false,
    emptyOutDir: false,
    rollupOptions: {
      input: {
        index: resolve(root, "index.html"),
      },
    },
  },
});
