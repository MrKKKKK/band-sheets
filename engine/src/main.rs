// No console window in release builds (the app reads the pipes; the desktop
// also starts it with CREATE_NO_WINDOW).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! `ice-engine`: started by the desktop app (Tauri sidecar). JSON-RPC on
//! stdin / stdout, one message per line; logs on stderr. It exits when
//! stdin closes, so it never outlives the app.

use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ice_engine::mix::Shared;
use ice_engine::server::{Reply, Server};

fn write_line(out: &Mutex<std::io::Stdout>, value: &serde_json::Value) {
    let mut out = out.lock().unwrap_or_else(|e| e.into_inner());
    if writeln!(out, "{value}").and_then(|()| out.flush()).is_err() {
        // The app is gone.
        std::process::exit(0);
    }
}

fn main() {
    let (tx, rx) = rtrb::RingBuffer::<ice_engine::mix::Command>::new(1024);
    let shared = Arc::new(Shared::default());

    #[cfg(feature = "device")]
    let (_stream, server) = match ice_engine::device::open(rx, shared.clone()) {
        Ok((stream, info)) => (Some(stream), Server::new(Some(tx), shared, info)),
        Err(e) => {
            let info = ice_engine::server::DeviceInfo {
                error: Some(e),
                ..Default::default()
            };
            (None, Server::new(None, shared, info))
        }
    };
    #[cfg(not(feature = "device"))]
    let server = {
        drop((tx, rx));
        let info = ice_engine::server::DeviceInfo {
            error: Some("built without the device feature".into()),
            ..Default::default()
        };
        Server::new(None, shared, info)
    };

    let server = Arc::new(Mutex::new(server));
    let out = Arc::new(Mutex::new(std::io::stdout()));

    {
        let (server, out) = (server.clone(), out.clone());
        std::thread::spawn(move || {
            loop {
                let hz = server.lock().unwrap_or_else(|e| e.into_inner()).meters_hz();
                if hz == 0 {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
                std::thread::sleep(Duration::from_secs_f64(1.0 / f64::from(hz)));
                let meters = server.lock().unwrap_or_else(|e| e.into_inner()).meters();
                write_line(&out, &meters);
            }
        });
    }

    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .handle(line.trim());
        match reply {
            Reply::Answer(v) => write_line(&out, &v),
            Reply::Nothing => {}
            Reply::Shutdown(v) => {
                write_line(&out, &v);
                std::process::exit(0);
            }
            Reply::Crash => std::process::abort(),
            Reply::Hang => {
                // Holding the server keeps the meters thread from sending.
                let _held = server.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    std::thread::sleep(Duration::from_secs(3600));
                }
            }
        }
    }
}
