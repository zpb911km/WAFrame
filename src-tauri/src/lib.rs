use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;
#[cfg(target_os = "android")]
use tauri::Manager;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tasks_plugin())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init());

    // 卡片窗口 / 站点权限只有 Android 侧有实现。桌面不注册这些命令 ——
    // 前端 invoke 过来会得到 "command not found"，由调用方的 catch 兜住。
    #[cfg(target_os = "android")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        open_task,
        site_permissions,
        revoke_site_permission,
        pin_shortcut,
        pick_image
    ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
