//! 真实 NTFS junction 路径解析探针（12-19）。
//!
//! 运行：`cargo test --release --test verify_path_links -- --nocapture`
//!
//! 覆盖 `amengboard_lib::real_path`：
//! 1. 已存在目录经过 junction → 解析到真实目标，且**不带 `\\?\` 前缀**；
//! 2. 尚不存在的深层数据目录 → 解析最近存在的祖先（穿过 junction）再拼回剩余层级；
//! 3. 带 `..` 的不存在路径 → 词法折叠后再解析；
//! 4. 普通路径 → 保持真实路径，无 verbatim 前缀。
//!
//! junction 用 `cmd /C mklink /J` 创建：NTFS 上不需要管理员权限（symlink 需要，故不测）。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn mk_junction(link: &Path, target: &Path) -> bool {
    Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[test]
fn junction_and_nonexistent_descendants_resolve_to_real_path() {
    let base: PathBuf = std::env::temp_dir().join(format!(
        "ameng_realpath_test_{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&base);
    let real_app = base
        .join("real")
        .join("versions")
        .join("board.amengteachingservice.app");
    let install = base.join("install");
    fs::create_dir_all(real_app.join("data")).unwrap();
    fs::create_dir_all(&install).unwrap();

    // 安装根里的稳定本体目录名是指向版本目录的 junction（安装器常见做法）
    let app_link = install.join("board.amengteachingservice.app");
    if !mk_junction(&app_link, &real_app) {
        eprintln!("跳过：当前环境无法创建 junction（需要 NTFS）");
        let _ = fs::remove_dir_all(&base);
        return;
    }

    let real_base = if let Ok(c) = fs::canonicalize(&base) {
        let s = c.to_string_lossy();
        PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string())
    } else {
        base.clone()
    };
    let real_app_target = real_base
        .join("real")
        .join("versions")
        .join("board.amengteachingservice.app");

    // 1) 已存在的目录：解开 junction
    let got = amengboard_lib::real_path(&app_link.join("data"));
    assert_eq!(got, real_app_target.join("data"));
    assert!(
        !got.to_string_lossy().starts_with(r"\\?\"),
        "不应带 verbatim 前缀：{}",
        got.display()
    );

    // 2) 尚不存在的深层数据目录：穿过 junction 解析祖先再拼后缀
    let raw_data = app_link
        .join("atsdata")
        .join("board.amengteachingservice.app")
        .join("logs");
    let got = amengboard_lib::real_path(&raw_data);
    assert_eq!(
        got,
        real_app_target
            .join("atsdata")
            .join("board.amengteachingservice.app")
            .join("logs")
    );
    assert!(
        !got.to_string_lossy().starts_with(r"\\?\"),
        "不应带 verbatim 前缀：{}",
        got.display()
    );

    // 3) 带 `..` 的不存在路径：词法折叠后再解析
    let raw_dotdot = app_link.join("data").join("..").join("newdir").join("x");
    let got = amengboard_lib::real_path(&raw_dotdot);
    assert_eq!(got, real_app_target.join("newdir").join("x"));
    assert!(!got.to_string_lossy().contains(".."));

    // 4) 普通路径：解析结果等于自身且无 verbatim 前缀
    let plain = real_base.join("data");
    fs::create_dir_all(&plain).unwrap();
    let got = amengboard_lib::real_path(&plain);
    assert_eq!(got, plain);
    assert!(
        !got.to_string_lossy().starts_with(r"\\?\"),
        "不应带 verbatim 前缀：{}",
        got.display()
    );

    // 清理：先摘 junction（remove_dir 只删链接本身，不删目标），再删临时根
    let _ = fs::remove_dir(&app_link);
    let _ = fs::remove_dir_all(&base);
}
