// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `band-sheets.exe mcp`: an AI client's stdio connection (#218).
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        band_sheets_lib::mcp_bridge();
        return;
    }
    band_sheets_lib::run();
}
