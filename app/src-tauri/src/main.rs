// Bonfire — окно голосового чата. Весь интерфейс и голос живут в веб-части (ui/),
// здесь только то, чего браузер не умеет: клавиша «нажми и говори» поверх игр,
// открытие ссылок в браузере и обновление приложения.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod vault;
mod desktop;
mod activity;
mod microphone;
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
// A fresh HTTP/1.1 connection per response avoids reusing a stalled stream.
// No caller-controlled URLs, redirects or error bodies containing credentials.
#[tauri::command]
async fn relay(token: String, payload: String) -> Result<String, String> {
    if token.len()>256 || payload.len()>100_000 { return Err("size".into()); }
    let poll = payload == r#"{"op":"poll"}"#;
    let client = reqwest::Client::builder()
        .http1_only().pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(8))
        .timeout(std::time::Duration::from_secs(if poll {32} else {14}))
        .build().map_err(|_| "client")?;
    let mut res = client.post(format!("{}/api/relay",server()))
        .bearer_auth(token).header("Content-Type","application/json")
        .header("Connection","close").body(payload).send().await.map_err(|_| "network")?;
    if !res.status().is_success() {return Err(res.status().as_u16().to_string());}
    let mut bytes=Vec::new();
    while let Some(chunk)=res.chunk().await.map_err(|_|"network")? {
        if bytes.len()+chunk.len()>12288 {return Err("size".into());}
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|_|"encoding".into())
}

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
    #[serde(skip_serializing)]
    url: String,
}

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("bonfire/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())
}

fn valid_version(v: &str) -> bool {
    v.split('.').count() == 3 && v.split('.').all(|p| p.parse::<u32>().is_ok_and(|n| n.to_string() == p))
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
        .map_err(|e| e.without_url().to_string())?
        .json()
        .await
        .map_err(|e| e.without_url().to_string())?;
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
    Ok((valid_version(&rel.version) && parse(&rel.version) > parse(VERSION)).then_some(rel))
}

/// Скачать установщик из релиза на GitHub, проверить подпись и открыть установщик.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    let rel = latest().await?;
    let prefix = format!("https://github.com/{REPO}/releases/download/");
    if !valid_version(&rel.version) || parse(&rel.version) <= parse(VERSION) || rel.url != format!("{prefix}v{}/{SETUP}", rel.version) {
        return Err("подозрительный адрес обновления, отменяю".into());
    }
    let data = http()?
        .get(&rel.url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.without_url().to_string())?
        .bytes()
        .await
        .map_err(|e| e.without_url().to_string())?;
    if data.len() < 1_000_000 || &data[..2] != b"MZ" {
        return Err("установщик пришёл повреждённым, попробуй ещё раз".into());
    }
    let sig = http()?.get(format!("{}.sig", rel.url)).send().await.and_then(|r| r.error_for_status())
        .map_err(|_| "Не удалось получить подпись Zareg")?.text().await.map_err(|e| e.to_string())?;
    check_signature(include_str!("../update.pub"), &rel.version, &data, &sig)?;
    use std::io::Write;
    let mut tmp = tempfile::Builder::new().prefix("verified-").suffix(".exe").tempfile()
        .map_err(|e| e.to_string())?;
    tmp.write_all(&data).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    let (_, setup) = tmp.keep().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Hold a read-only share until Windows has opened the verified executable.
        let mut locked = std::fs::OpenOptions::new().read(true).share_mode(1).open(&setup)
            .map_err(|e| e.to_string())?;
        let mut saved = Vec::new();
        std::io::Read::read_to_end(&mut locked, &mut saved).map_err(|e| e.to_string())?;
        if saved.as_slice() != data.as_ref() { return Err("Установщик изменён".into()); }
        std::process::Command::new(&setup).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    return Err("Требуется Windows".into());
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn protect_login(key: String) -> Result<String, String> {
    if key.len() != 51 || !key.starts_with("bf-") || !key.as_bytes()[3..].iter().all(u8::is_ascii_hexdigit) {
        return Err("Неверный формат ключа".into());
    }
    vault::seal(&key)
}
#[tauri::command]
fn restore_login(cipher: String) -> Result<String, String> {
    vault::open(&cipher)
}

fn check_signature(key: &str, version: &str, body: &[u8], signature: &str) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine};
    use ed25519_dalek::{Signature, VerifyingKey};
    let pk: [u8;32] = B64.decode(key.trim()).map_err(|_| "public key")?.try_into().map_err(|_| "public key")?;
    let sig = Signature::from_slice(&B64.decode(signature.trim()).map_err(|_| "signature")?).map_err(|_| "signature")?;
    let mut message = format!("Bonfire-Setup.exe\n{version}\n").into_bytes();
    message.extend_from_slice(body);
    VerifyingKey::from_bytes(&pk).map_err(|_| "public key")?.verify_strict(&message, &sig)
        .map_err(|_| "Неверная подпись Zareg. Установка отменена.".into())
}

#[cfg(test)]
#[test]
fn signed_version_and_payload() {
    use base64::{engine::general_purpose::STANDARD as B64, Engine};
    use ed25519_dalek::{Signer, SigningKey};
    let sk = SigningKey::from_bytes(&[7;32]);
    let key = B64.encode(sk.verifying_key().as_bytes());
    let sig = B64.encode(sk.sign(b"Bonfire-Setup.exe\n1.2.3\npayload").to_bytes());
    assert!(check_signature(&key,"1.2.3",b"payload",&sig).is_ok());
    assert!(check_signature(&key,"1.2.4",b"payload",&sig).is_err());
    assert!(check_signature(&key,"1.2.3",b"bad",&sig).is_err());
    assert!(check_signature(&key,"1.2.3",b"payload","").is_err());
}

#[cfg(all(test, windows))]
#[test]
fn windows_profile_login_and_archive_roundtrip() {
    // No network access or real account. Use the same command paths as the UI.
    let sample = format!("bf-{}", "0".repeat(48));
    let login = protect_login(sample.clone()).unwrap();
    assert!(login.starts_with("dpapi:v1:"));
    assert_eq!(restore_login(login.clone()).unwrap(), sample);
    assert!(vault::cache_open(login).is_err());
    let row = r#"{"channel":"test","text":"Тестовый черновик"}"#.to_string();
    let cache = vault::cache_seal(row.clone()).unwrap();
    assert_eq!(vault::cache_open(cache).unwrap(), row);
    assert!(protect_login("invalid".to_owned()).is_err());
    assert_eq!(env!("CARGO_PKG_NAME"), "bonfire");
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
            desktop::setup(app)?;
            activity::start();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![desktop::mini_call,vault::cache_seal,vault::cache_open,activity::playing,activity::duck_music,desktop::tray_mode,desktop::startup,desktop::notify_desktop,desktop::media_bytes,desktop::save_media,microphone::reset_microphone_permission, protect_login, restore_login, relay, set_ptt, server, version, open_url, check_update, install_update])
        .build(tauri::generate_context!())
        .expect("не удалось запустить Zareg")
        .run(|_,event|if matches!(event, tauri::RunEvent::Exit){activity::shutdown()});
}