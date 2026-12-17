// Bonfire — окно голосового чата. Весь интерфейс и голос живут в веб-части (ui/),
// здесь только то, чего браузер не умеет: клавиша «нажми и говори» поверх игр,
// открытие ссылок в браузере и обновление приложения.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const REPO: &str = "ramizdad28-jpg/bonfire";
const SETUP: &str = "Bonfire-Setup.exe";

#[derive(Default)]
struct Ptt {
    vk: Arc<AtomicU32>,
}

/// Какую клавишу слушать (виртуальный код Windows; 0 — не слушать).
#[tauri::command]
fn set_ptt(vk: u32, st: State<'_, Ptt>) {
    st.vk.store(vk, Ordering::SeqCst);
}

/// Опрашиваем состояние клавиши, а не перехватываем её: так она продолжает работать в игре
/// и в других программах, а приложение узнаёт о нажатии даже из полноэкранной игры.
fn ptt_thread(app: AppHandle, vk: Arc<AtomicU32>) {
    std::thread::spawn(move || {
        let mut down = false;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(12));
            let code = vk.load(Ordering::Relaxed);
            let now = code != 0 && key_down(code);
            if now != down {
                down = now;
                let _ = app.emit("ptt", down);
            }
        }
    });
}

#[cfg(windows)]
fn key_down(vk: u32) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 }
}

#[cfg(not(windows))]
fn key_down(_vk: u32) -> bool {
    false
}

/// Адрес сервера Bonfire, вшитый при сборке (server.txt).
#[tauri::command]
fn server() -> &'static str {
    include_str!("../server.txt").trim()
}

#[tauri::command]
fn version() -> &'static str {
    VERSION
}

/// Открыть ссылку из чата в обычном браузере.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("открываю только веб-ссылки".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &url])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open").arg(&url).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize, Clone)]
struct Release {
    version: String,
    url: String,
}

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("bonfire/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())
}

fn parse(v: &str) -> Vec<u64> {
    v.trim_start_matches('v').split('.').map(|p| p.parse().unwrap_or(0)).collect()
}

async fn latest() -> Result<Release, String> {
    let r: serde_json::Value = http()?
        .get(format!("https://api.github.com/repos/{REPO}/releases/latest"))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let version = r["tag_name"].as_str().ok_or("нет версии")?.trim_start_matches('v').to_string();
    let url = r["assets"]
        .as_array()
        .and_then(|a| a.iter().find(|x| x["name"] == SETUP))
        .and_then(|x| x["browser_download_url"].as_str())
        .ok_or("нет установщика в релизе")?
        .to_string();
    Ok(Release { version, url })
}

/// Есть ли версия новее этой.
#[tauri::command]
async fn check_update() -> Result<Option<Release>, String> {
    let rel = latest().await?;
    Ok((parse(&rel.version) > parse(VERSION)).then_some(rel))
}

/// Скачать установщик из релиза на GitHub, поставить тихо и перезапуститься.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    let rel = latest().await?;
    let prefix = format!("https://github.com/{REPO}/releases/download/");
    if !rel.url.starts_with(&prefix) {
        return Err("подозрительный адрес обновления, отменяю".into());
    }
    let data = http()?
        .get(&rel.url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;
    if data.len() < 1_000_000 || &data[..2] != b"MZ" {
        return Err("установщик пришёл повреждённым, попробуй ещё раз".into());
    }
    let setup = std::env::temp_dir().join(format!("Bonfire-Setup-{}.exe", rel.version));
    std::fs::write(&setup, &data).map_err(|e| e.to_string())?;
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let script = format!(
        "Start-Sleep -Seconds 2; Start-Process -Wait -FilePath '{}' -ArgumentList '/S'; Start-Process -FilePath '{}'",
        setup.display().to_string().replace('\'', "''"),
        me.display().to_string().replace('\'', "''")
    );
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| format!("не удалось запустить установщик: {e}"))?;
    }
    #[cfg(not(windows))]
    let _ = script;
    app.exit(0);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        // Второй запуск показывает уже открытое окно.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .manage(Ptt::default())
        .setup(|app| {
            let vk = app.state::<Ptt>().vk.clone();
            ptt_thread(app.handle().clone(), vk);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![set_ptt, server, version, open_url, check_update, install_update])
        .run(tauri::generate_context!())
        .expect("не удалось запустить Bonfire");
}
