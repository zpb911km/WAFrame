use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;
#[cfg(target_os = "android")]
use tauri::Manager;
#[cfg(not(target_os = "android"))]
use std::path::PathBuf;
#[cfg(not(target_os = "android"))]
use std::hash::{Hash, Hasher};
#[cfg(not(target_os = "android"))]
use tauri::{Manager as DesktopManager, WebviewWindowBuilder};

/// 持有 Kotlin 侧 TaskPlugin 的句柄（仅 Android）
#[cfg(target_os = "android")]
pub struct TasksHandle<R: tauri::Runtime>(pub PluginHandle<R>);

#[cfg(target_os = "android")]
fn tasks_plugin<R: tauri::Runtime>() -> TauriPlugin<R> {
    PluginBuilder::new("waframe-tasks")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.zpb.waframe", "TaskPlugin")?;
            app.manage(TasksHandle(handle));
            Ok(())
        })
        .build()
}

#[cfg(not(target_os = "android"))]
fn tasks_plugin<R: tauri::Runtime>() -> TauriPlugin<R> {
    PluginBuilder::new("waframe-tasks").build()
}

/// 打开一个 webapp 任务窗口（Android: 系统任务视图里的一张独立卡片）
#[cfg(target_os = "android")]
#[tauri::command]
fn open_task(
    state: tauri::State<'_, TasksHandle<tauri::Wry>>,
    app: String,
    new_card: bool,
) -> Result<(), String> {
    state
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "openTask",
            serde_json::json!({ "app": app, "newCard": new_card }),
        )
        .map(|_| ())
        .map_err(|e| format!("{e:?}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
fn site_permissions(
    state: tauri::State<'_, TasksHandle<tauri::Wry>>,
    app: String,
) -> Result<serde_json::Value, String> {
    state
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "sitePermissions",
            serde_json::json!({ "app": app }),
        )
        .map_err(|e| format!("{e:?}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
fn revoke_site_permission(
    state: tauri::State<'_, TasksHandle<tauri::Wry>>,
    app: String,
    feature: String,
) -> Result<(), String> {
    state
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "revokeSitePermission",
            serde_json::json!({ "app": app, "feature": feature }),
        )
        .map(|_| ())
        .map_err(|e| format!("{e:?}"))
}

/// 「固定到桌面」：pin 快捷方式（iconBase64 可选：手绘 PNG / 栅格化 favicon）
#[cfg(target_os = "android")]
#[tauri::command]
fn pin_shortcut(
    state: tauri::State<'_, TasksHandle<tauri::Wry>>,
    app: String,
    name: String,
    icon_base64: Option<String>,
) -> Result<(), String> {
    state
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "pinShortcut",
            serde_json::json!({ "app": app, "name": name, "iconBase64": icon_base64 }),
        )
        .map(|_| ())
        .map_err(|e| format!("{e:?}"))
}

/// 打开系统图片选择器，返回选中图片的 data URL（取消返回空字符串）
#[cfg(target_os = "android")]
#[tauri::command]
fn pick_image(state: tauri::State<'_, TasksHandle<tauri::Wry>>) -> Result<serde_json::Value, String> {
    state
        .0
        .run_mobile_plugin::<serde_json::Value>("pickImage", serde_json::json!({}))
        .map_err(|e| format!("{e:?}"))
}

// ── 桌面：卡片窗口（WebviewWindow + 自定义 protocol）─────────────────────

/// MIME 类型映射
#[cfg(not(target_os = "android"))]
fn mime_type(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()).as_deref() {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("eot") => "application/vnd.ms-fontobject",
        Some("mp3") => "audio/mpeg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("webp") => "image/webp",
        _ => "application/octet-stream",
    }
}

/// percent-decode: %E5%AD%A6 → 学
fn percent_decode(input: &str) -> String {
    let mut result = Vec::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(byte) = u8::from_str_radix(
                std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""),
                16,
            ) {
                result.push(byte);
                i += 3;
                continue;
            }
        }
        result.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&result).into_owned()
}

/// waframe:// 自定义 protocol：把 webapps 目录暴露给桌面卡片窗口
#[cfg(not(target_os = "android"))]
fn webapp_protocol(
    _ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let uri = request.uri().to_string();
    eprintln!("[waframe-protocol] request uri: {}", uri);

    // 兼容多种 URI 格式：waframe://localhost/path, waframe://localhost./path, waframe://path
    let path = uri
        .strip_prefix("waframe://localhost/")
        .or_else(|| uri.strip_prefix("waframe://localhost./"))
        .or_else(|| uri.strip_prefix("waframe://"))
        .unwrap_or(&uri)
        .trim_start_matches('/')
        .split('?')
        .next()
        .unwrap_or("");

    // URL-decode: 408%E5%AD%A6%E4%B9%A0.html → 408学习.html
    let path = percent_decode(path);

    eprintln!("[waframe-protocol] decoded path: {}", path);

    if path.is_empty() {
        return tauri::http::Response::builder()
            .status(404)
            .body(b"empty path".to_vec())
            .unwrap();
    }

    let webapps_root = dirs::document_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("webapps");

    let mut file_path = webapps_root.join(path);

    // 目录 → index.html
    if file_path.is_dir() {
        file_path = file_path.join("index.html");
    }

    // 路径穿越防护
    let canonical = match file_path.canonicalize() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[waframe-protocol] canonicalize failed: {:?}", e);
            return tauri::http::Response::builder()
                .status(404)
                .body(Vec::new())
                .unwrap();
        }
    };
    let canonical_root = match webapps_root.canonicalize() {
        Ok(c) => c,
        Err(_) => {
            return tauri::http::Response::builder()
                .status(500)
                .body(Vec::new())
                .unwrap();
        }
    };
    if !canonical.starts_with(&canonical_root) {
        return tauri::http::Response::builder()
            .status(403)
            .body(Vec::new())
            .unwrap();
    }

    match std::fs::read(&canonical) {
        Ok(bytes) => {
            eprintln!("[waframe-protocol] serving {} ({} bytes)", canonical.display(), bytes.len());
            tauri::http::Response::builder()
                .header("Content-Type", mime_type(&canonical))
                .header("Access-Control-Allow-Origin", "*")
                .body(bytes)
                .unwrap()
        }
        Err(e) => {
            eprintln!("[waframe-protocol] read failed: {:?}", e);
            tauri::http::Response::builder()
                .status(404)
                .body(Vec::new())
                .unwrap()
        }
    }
}

/// 桌面版 open_task：用 WebviewWindowBuilder 开独立卡片窗口
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn open_task(handle: tauri::AppHandle, app: String, new_card: bool) -> Result<(), String> {
    // label 只允许 [a-zA-Z0-9/_:.-]，非法字符替换为 '-'；加 hash 后缀保证唯一
    let sanitized: String = app
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '/' | ':' | '_') { c } else { '-' })
        .collect();
    let mut hasher = std::hash::DefaultHasher::new();
    app.hash(&mut hasher);
    let h = hasher.finish();
    let label = format!("webapp-{}-{:x}", sanitized, h);

    // 已有窗口 → focus
    if !new_card {
        if let Some(window) = handle.get_webview_window(&label) {
            window.set_focus().map_err(|e| e.to_string())?;
            return Ok(());
        }
    }

    // 构建 URL：单文件直接加载，目录应用加载 index.html
    let url_str = if app.ends_with(".html") || app.ends_with(".htm") {
        format!("waframe://localhost/{}", app)
    } else {
        format!("waframe://localhost/{}/index.html", app)
    };
    eprintln!("[open_task] building window with url: {}", url_str);

    let parsed = url_str.parse::<tauri::Url>().map_err(|e| format!("url parse error: {}", e))?;

    WebviewWindowBuilder::new(&handle, &label, tauri::WebviewUrl::External(parsed))
        .title(&app)
        .inner_size(420.0, 800.0)
        .build()
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tasks_plugin())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init());

    // 桌面：注册 waframe:// 自定义 protocol，把 webapps 目录暴露给卡片窗口
    #[cfg(not(target_os = "android"))]
    let builder = builder.register_uri_scheme_protocol("waframe", webapp_protocol);

    // 卡片窗口 / 站点权限只有 Android 侧有实现。桌面只注册 open_task，
    // 其余命令前端 invoke 会得到 "command not found"，由调用方的 catch 兜住。
    #[cfg(target_os = "android")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        open_task,
        site_permissions,
        revoke_site_permission,
        pin_shortcut,
        pick_image
    ]);

    #[cfg(not(target_os = "android"))]
    let builder = builder.invoke_handler(tauri::generate_handler![open_task]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
