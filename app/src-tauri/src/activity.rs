use std::{
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use windows::{
    core::Interface,
    Win32::{Media::Audio::*, System::Com::*},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
    System::Diagnostics::ToolHelp::*,
};

// Only matched public game titles ever leave this module.
fn processes(mut visit: impl FnMut(u32, &str)) {
    unsafe {
        let h = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if h == INVALID_HANDLE_VALUE {
            return;
        }
        let mut p: PROCESSENTRY32W = std::mem::zeroed();
        p.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(h, &mut p);
        while ok != 0 {
            let end = p
                .szExeFile
                .iter()
                .position(|x| *x == 0)
                .unwrap_or(p.szExeFile.len());
            visit(
                p.th32ProcessID,
                &String::from_utf16_lossy(&p.szExeFile[..end]).to_ascii_lowercase(),
            );
            ok = Process32NextW(h, &mut p);
        }
        CloseHandle(h);
    }
}
fn title(name: &str) -> Option<&'static str> {
    Some(match name {
        "fallenofthewild-win64-shipping.exe" | "fallenofthewild.exe" => "Fallen of the Wild",
        "cs2.exe" => "Counter-Strike 2",
        "dota2.exe" => "Dota 2",
        "gta5.exe" | "gta5_enhanced.exe" => "GTA V",
        "fortniteclient-win64-shipping.exe" => "Fortnite",
        "valorant-win64-shipping.exe" => "Valorant",
        "minecraft.windows.exe" => "Minecraft",
        "robloxplayerbeta.exe" => "Roblox",
        "rustclient.exe" => "Rust",
        "eldenring.exe" => "Elden Ring",
        "cyberpunk2077.exe" => "Cyberpunk 2077",
        "rdr2.exe" => "Red Dead Redemption 2",
        "terraria.exe" => "Terraria",
        "rocketleague.exe" => "Rocket League",
        "r5apex.exe" => "Apex Legends",
        "tslgame.exe" => "PUBG",
        "phasmophobia.exe" => "Phasmophobia",
        "lethal company.exe" => "Lethal Company",
        "helldivers2.exe" => "Helldivers 2",
        "baldursgate3.exe" | "bg3_dx11.exe" | "bg3.exe" => "Baldur’s Gate 3",
        "repo.exe" => "R.E.P.O.",
        "left4dead2.exe" => "Left 4 Dead 2",
        "eurotrucks2.exe" => "Euro Truck Simulator 2",
        _ => return None,
    })
}
#[tauri::command]
pub fn playing() -> Option<&'static str> {
    let mut game = None;
    processes(|_, name| {
        if game.is_none() {
            game = title(name)
        }
    });
    game
}

// An opt-in, expiring lease. Change music app sessions only, never system volume.
static UNTIL: AtomicU64 = AtomicU64::new(0);
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
#[tauri::command]
pub fn duck_music(active: bool) {
    UNTIL.store(if active { now() + 12 } else { 0 }, Ordering::Relaxed);
}
fn music_sessions() -> windows::core::Result<HashMap<u32, ISimpleAudioVolume>> {
    let mut apps = Vec::new();
    processes(|pid, n| {
        if matches!(
            n,
            "spotify.exe"
                | "yandex music.exe"
                | "music.ui.exe"
                | "applemusic.exe"
                | "aimp.exe"
                | "foobar2000.exe"
                | "musicbee.exe"
        ) {
            apps.push(pid)
        }
    });
    let mut result = HashMap::new();
    unsafe {
        let d: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let device = d.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
        let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
        let list = manager.GetSessionEnumerator()?;
        for i in 0..list.GetCount()? {
            let session = list.GetSession(i)?;
            let Ok(ctrl) = session.cast::<IAudioSessionControl2>() else {
                continue;
            };
            let Ok(pid) = ctrl.GetProcessId() else {
                continue;
            };
            if apps.contains(&pid) {
                if let Ok(level) = ctrl.cast::<ISimpleAudioVolume>() {
                    result.insert(pid, level);
                }
            }
        }
    }
    Ok(result)
}
static WORKER: std::sync::OnceLock<std::sync::Mutex<Option<std::thread::JoinHandle<()>>>> =
    std::sync::OnceLock::new();
static EXIT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn shutdown() {
    EXIT.store(true, Ordering::Relaxed);
    if let Some(Some(thread)) = WORKER
        .get()
        .and_then(|v| v.lock().ok().map(|mut g| g.take()))
    {
        thread.thread().unpark();
        let _ = thread.join();
    }
}
pub fn start() {
    let handle = std::thread::spawn(|| {
        if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
            return;
        }
        let mut saved = HashMap::new();
        loop {
            let exit = EXIT.load(Ordering::Relaxed);
            if !exit && UNTIL.load(Ordering::Relaxed) > now() {
                for (pid, level) in music_sessions().unwrap_or_default() {
                    if saved.contains_key(&pid) {
                        continue;
                    }
                    unsafe {
                        if let Ok(v) = level.GetMasterVolume() {
                            if level.SetMasterVolume(v * 0.28, std::ptr::null()).is_ok() {
                                saved.insert(pid, (level, v));
                            }
                        }
                    }
                }
            } else {
                for (_, (level, v)) in saved.drain() {
                    unsafe {
                        if level
                            .GetMasterVolume()
                            .is_ok_and(|cur| (cur - v * 0.28).abs() < 0.001)
                        {
                            let _ = level.SetMasterVolume(v, std::ptr::null());
                        }
                    }
                }
            }
            if exit {
                break;
            }
            std::thread::park_timeout(std::time::Duration::from_secs(2));
        }
    });
    let _ = WORKER.set(std::sync::Mutex::new(Some(handle)));
}
#[test]
fn match_games_only() {
    assert_eq!(title("cs2.exe"), Some("Counter-Strike 2"));
    assert!(title("notepad.exe").is_none());
}
