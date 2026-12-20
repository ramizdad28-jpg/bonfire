use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::os::windows::process::CommandExt;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};
static TRAY: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn tray_mode(enabled: bool) {
    TRAY.store(enabled, Ordering::Relaxed);
}

pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{
        menu::MenuBuilder,
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };
    let menu = MenuBuilder::new(app)
        .text("open", "Открыть Zareg")
        .text("quit", "Выйти")
        .build()?;
    let show = |a: &AppHandle| {
        if let Some(w) = a.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    };
    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Zareg")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |a, e| {
            if e.id.as_ref() == "quit" {
                a.exit(0)
            } else {
                show(a)
            }
        })
        .on_tray_icon_event(move |i, e| {
            if matches!(
                e,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show(i.app_handle())
            }
        })
        .build(app)?;
    if let Some(w) = app.get_webview_window("main") {
        let window = w.clone();
        w.on_window_event(move |e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                if TRAY.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.hide();
                } else if let Some(mini) = window.app_handle().get_webview_window("mini") {
                    let _ = mini.destroy();
                }
            }
        });
    }
    Ok(())
}

#[tauri::command]
pub fn startup(enabled: bool) -> Result<(), String> {
    let mut reg = std::process::Command::new(r"C:\Windows\System32\reg.exe");
    reg.creation_flags(0x08000000).args([
        if enabled { "add" } else { "delete" },
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
        "/v",
        "Zareg",
        "/f",
    ]);
    if enabled {
        let exe = std::env::current_exe().map_err(|_| "path")?;
        reg.args(["/t", "REG_SZ", "/d", &format!("\"{}\"", exe.display())]);
    }
    if reg.output().map_err(|_| "registry")?.status.success() {
        Ok(())
    } else {
        Err("Не удалось изменить автозапуск".into())
    }
}

#[tauri::command]
pub fn notify_desktop(body: String) -> Result<(), String> {
    use windows::{
        core::HSTRING,
        Data::Xml::Dom::XmlDocument,
        UI::Notifications::{ToastNotification, ToastNotificationManager},
    };
    let text = body
        .chars()
        .take(180)
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let run = || -> windows::core::Result<()> {
        let xml = XmlDocument::new()?;
        xml.LoadXml(&HSTRING::from(format!(r#"<toast><visual><binding template="ToastGeneric"><text>Zareg</text><text>{text}</text></binding></visual><audio silent="true"/></toast>"#)))?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from("com.ramveric.bonfire"))?
            .Show(&ToastNotification::CreateToastNotification(&xml)?)
    };
    run().map_err(|_| "toast".into())
}

const LIMIT: usize = 25 * 1024 * 1024;
#[tauri::command]
pub async fn media_bytes(path: String, token: String, small: bool) -> Result<String, String> {
    use reqwest::header::{CONNECTION, CONTENT_RANGE, RANGE};
    if !path.starts_with("/media/")
        || path.len() > 45
        || !path[7..]
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'.')
        || path[7..].matches('.').count() != 1
        || !path[7..].contains('.')
        || token.len() > 256
    {
        return Err("path".into());
    }
    let url = format!("{}{path}", super::server());
    let client = reqwest::Client::builder()
        .http1_only()
        .pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "network")?;
    let mut bytes = Vec::new();
    let mut size = None;
    let mut digest = String::new();
    let mut tries = 0;
    let mut tiny = small;
    loop {
        let start = bytes.len();
        let mut req = client
            .get(&url)
            .bearer_auth(&token)
            .header(CONNECTION, "close")
            .timeout(std::time::Duration::from_secs(if tiny { 12 } else { 35 }));
        if tiny {
            req = req.header(RANGE, format!("bytes={}-{}", start, start + 12287));
        }
        let result = async {
            let mut r = req.send().await.map_err(|_| "retry")?;
            if !r.status().is_success() {
                return Err("Нет доступа к файлу или исчерпан лимит");
            }
            if let Some(v) = r.headers().get("x-sha256") {
                digest = v.to_str().unwrap_or("").to_string();
            }
            if tiny {
                let h = r
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .ok_or("Сервер не поддерживает докачку")?;
                if r.status() != 206 || !h.starts_with(&format!("bytes {start}-")) {
                    return Err("range");
                }
                let n = h
                    .split('/')
                    .next_back()
                    .and_then(|x| x.parse::<usize>().ok())
                    .ok_or("size")?;
                if n > LIMIT || n <= start || size.is_some_and(|s| s != n) {
                    return Err("size");
                }
                size = Some(n);
            } else {
                size = r.content_length().map(|n| n as usize);
            }
            while let Some(chunk) = r.chunk().await.map_err(|_| "retry")? {
                if bytes.len() + chunk.len() > LIMIT
                    || (tiny && bytes.len() - start + chunk.len() > 12288)
                {
                    return Err("size");
                }
                bytes.extend_from_slice(&chunk);
            }
            if bytes.len() == start {
                return Err("retry");
            }
            Ok(())
        }
        .await;
        match result {
            Err("retry") if tries < 3 => {
                tries += 1;
                tiny = true;
                continue;
            }
            Err(e) => return Err(e.into()),
            Ok(()) => tries = 0,
        }
        if size.is_none() || size == Some(bytes.len()) {
            break;
        }
        tiny = true;
    }
    if !digest.is_empty() && format!("{:x}", Sha256::digest(&bytes)) != digest {
        return Err("Контрольная сумма не совпала".into());
    }
    Ok(STANDARD.encode(bytes))
}

#[tauri::command]
pub fn save_media(data: String, ext: String) -> Result<String, String> {
    use std::io::Write;
    let ext = match ext.as_str() {
        "png" | "webp" | "jpg" | "gif" | "webm" | "mp4" | "opus" => ext.as_str(),
        _ => "bin",
    };
    if data.len() > LIMIT * 4 / 3 + 8 {
        return Err("size".into());
    }
    let b = STANDARD.decode(data).map_err(|_| "invalid")?;
    let dir = std::path::PathBuf::from(std::env::var_os("USERPROFILE").ok_or("home")?)
        .join("Downloads")
        .join("Zareg");
    std::fs::create_dir_all(&dir).map_err(|_| "directory")?;
    let mut f = tempfile::Builder::new()
        .prefix("Zareg-")
        .suffix(&format!(".{ext}"))
        .tempfile_in(&dir)
        .map_err(|_| "file")?;
    f.write_all(&b).map_err(|_| "disk")?;
    let (_, path) = f.keep().map_err(|_| "save")?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn mini_call(app: AppHandle, open: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("mini") {
        if open {
            let _ = win.show();
            let _ = win.set_focus();
        } else {
            let _ = win.destroy();
        }
    } else if open {
        tauri::WebviewWindowBuilder::new(&app, "mini", tauri::WebviewUrl::App("mini.html".into()))
            .title("Zareg")
            .inner_size(350., 138.)
            .always_on_top(true)
            .resizable(false)
            .build()
            .map_err(|_| "Не удалось открыть мини-окно")?;
    }
    Ok(())
}
