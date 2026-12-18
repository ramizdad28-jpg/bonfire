#[cfg(windows)]
use webview2_com::{Microsoft::Web::WebView2::Win32::*, SetPermissionStateCompletedHandler};
#[cfg(windows)]
use windows::core::{Interface, HSTRING};

fn trusted_origin(origin: &str) -> bool {
    matches!(origin, "http://tauri.localhost" | "https://tauri.localhost")
}

#[cfg(windows)]
#[tauri::command]
pub async fn reset_microphone_permission(window: tauri::WebviewWindow) -> Result<(), String> {
    let origin = window.url().map_err(|e| e.to_string())?.origin().ascii_serialization();
    if window.label() != "main" || !trusted_origin(&origin) {
        return Err("Сброс доступен только в окне Zareg.".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    window.with_webview(move |webview| {
        // COM must run on the WebView's UI thread. Only reset the app's microphone grant.
        let result = unsafe {
            reset_in_view(webview.controller(), &origin, tx)
        };
        if let Err(e) = result { eprintln!("WebView2 microphone reset: {}", e.code()); }
    }).map_err(|_| "Окно Zareg недоступно.")?;
    tokio::time::timeout(std::time::Duration::from_secs(8), rx)
        .await.map_err(|_| "WebView2 не ответил. Перезапусти Zareg.")?
        .map_err(|_| "Не удалось сбросить доступ. Обнови Microsoft Edge WebView2 и перезапусти Zareg.")?
}

#[cfg(windows)]
unsafe fn reset_in_view(
    controller: ICoreWebView2Controller, origin: &str,
    tx: tokio::sync::oneshot::Sender<Result<(), String>>,
) -> windows::core::Result<()> {
    let view: ICoreWebView2_13 = controller.CoreWebView2()?.cast()?;
    let profile: ICoreWebView2Profile4 = view.Profile()?.cast()?;
    let handler = SetPermissionStateCompletedHandler::create(Box::new(move |result| {
        let _ = tx.send(result.map_err(|_| "WebView2 не смог сбросить доступ к микрофону.".to_string()));
        Ok(())
    }));
    profile.SetPermissionState(
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        &HSTRING::from(origin),
        COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
        &handler,
    )
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn reset_microphone_permission() -> Result<(), String> {
    Err("Сброс доступен в Windows.".into())
}

#[test]
fn only_local_app_origins() {
    assert!(trusted_origin("http://tauri.localhost"));
    assert!(trusted_origin("https://tauri.localhost"));
    for other in ["https://tauri.localhost.example.org","http://localhost","null","https://tauri.localhost:444"] {
        assert!(!trusted_origin(other));
    }
}
