//! Portable preview. No login, network, update, startup or game activity commands.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod microphone;
#[allow(dead_code)]
mod desktop;

// Required by desktop.rs. The media proxy is not registered in the preview.
fn server() -> &'static str { "" }

#[tauri::command]
fn version() -> &'static str { "1.1 Preview" }

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            desktop::mini_call,
            microphone::reset_microphone_permission,
            version
        ])
        .run(tauri::generate_context!())
        .expect("Не удалось открыть тестовую версию Zareg");
}
