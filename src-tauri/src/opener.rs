//! 用系统默认浏览器打开外链，避免 WebView 直接跳转后丢失应用界面。

#[cfg(any(
    target_os = "windows",
    target_os = "macos",
    all(unix, not(target_os = "macos"), not(target_os = "android"))
))]
use std::process::Command;

/// 只接受 http/https，其余协议原样拒绝。
/// Android 走 Kotlin 桥（AndroidMedia.openExternal），不会调用这里。
#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("only http(s) links can be opened externally".to_string());
    }
    open_in_browser(&url)
}

#[cfg(target_os = "windows")]
fn open_in_browser(url: &str) -> Result<(), String> {
    // 参数独立传给 rundll32，不经过 cmd 解析，URL 里的 & 等字符不会被当成命令
    Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
fn open_in_browser(url: &str) -> Result<(), String> {
    Command::new("open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(all(unix, not(target_os = "macos"), not(target_os = "android")))]
fn open_in_browser(url: &str) -> Result<(), String> {
    Command::new("xdg-open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(not(any(
    target_os = "windows",
    target_os = "macos",
    all(unix, not(target_os = "macos"), not(target_os = "android"))
)))]
fn open_in_browser(_url: &str) -> Result<(), String> {
    Err("opening external links is not supported on this platform".to_string())
}
