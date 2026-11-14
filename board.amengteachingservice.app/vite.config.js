import { defineConfig } from "vite";
import { resolve } from "node:path";

const root = import.meta.dirname;
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "chrome110",
    sourcemap: false,
    // 刻意不清空 dist：本环境的 Node 删除操作被安全删除 shim 接管，
    // 它在中文路径（I:\Data-数据区\...）下会把路径编码搞乱，
    // 回收站调用失败后又是 fail-closed，构建会直接挂掉。
    // 产物文件名带 hash，不清空也不会互相覆盖错，代价只是旧文件会累积。
    emptyOutDir: false,
    rollupOptions: {
      input: {
        index: resolve(root, "index.html"),
        ink: resolve(root, "ink.html"),
        dock: resolve(root, "dock.html"),
        settings: resolve(root, "settings.html"),
        exitorb: resolve(root, "exitorb.html"),
        speechsetup: resolve(root, "speech-setup.html"),
        pptpager: resolve(root, "pptpager.html"),
        // PPT 等待小窗（2026-10-11 新增）：进入放映时那句「正在连接演示软件…」
        pptwait: resolve(root, "pptwait.html"),
      },
    },
  },
});
