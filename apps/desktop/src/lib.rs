mod ai_import;
mod drops;
mod engine;
mod export;
mod export_midi;
mod flac;
mod import;
mod mcp;
mod midi;
mod midi_edit;
mod midi_take;
mod midi_track;
mod panel;
mod play;
mod plugins;
mod popout;
mod send;
mod sync;
mod visualizer;

use tauri::Manager;

/// `band-sheets.exe mcp` (#218): the MCP stdio transport, passed to the
/// running app. Never starts the app's window.
pub fn mcp_bridge() {
    mcp::bridge();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            app.manage(sync::state(app.handle())?);
            app.manage(midi::state(app.handle())?);
            app.manage(engine::state(
                app.path().app_config_dir().ok(),
                app.path().app_local_data_dir().ok(),
            ));
            let engine = app.state::<engine::Engine>().inner().clone();
            app.state::<midi::Midi>().takes().play_on(engine);
            app.manage(std::sync::Arc::new(plugins::state(
                app.path().app_config_dir().ok(),
            )));
            let imports = std::sync::Arc::new(import::state(app.path().app_local_data_dir().ok()));
            app.manage(ai_import::Asks::new(imports.clone()));
            app.manage(imports);
            app.manage(mcp::state(app.handle()));
            app.manage(std::sync::Arc::new(export::state(
                app.path().app_config_dir().ok(),
                app.path().app_local_data_dir().ok(),
            )));
            app.manage(midi_edit::state(app.path().app_local_data_dir().ok()));
            app.manage(drops::Drops::default());
            app.manage(panel::state(app.path().app_config_dir().ok()));
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && let tauri::WindowEvent::DragDrop(event) = event
            {
                drops::window_event(window.app_handle(), event);
            }
            if window.label() == "main"
                && matches!(event, tauri::WindowEvent::CloseRequested { .. })
            {
                panel::main_closing(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            sync::sync_settings,
            sync::sync_set_root,
            sync::sync_songs,
            sync::sync_list,
            sync::sync_open,
            sync::sync_close,
            sync::sync_pull,
            sync::sync_import_text,
            sync::sync_import_edit,
            sync::sync_adopt_own,
            sync::sync_send,
            sync::sync_mark_sketch,
            sync::sync_promote_sketch,
            sync::sync_unsend,
            sync::sync_inbox,
            sync::sync_revert,
            sync::sync_decide,
            sync::sync_my_proposals,
            sync::sync_my_results,
            sync::sync_choose,
            sync::sync_register,
            sync::sync_save,
            sync::sync_view_text,
            sync::sync_mainline_text,
            sync::sync_conflicts,
            sync::sync_status,
            sync::sync_set_profile,
            sync::sync_set_include_own,
            sync::sync_devices,
            sync::sync_register_own,
            sync::sync_unregister_own,
            sync::sync_pick_folder,
            midi::midi_devices,
            midi::midi_mappings,
            midi::midi_learn,
            midi::midi_learn_cancel,
            midi::midi_clear,
            midi::midi_next_action,
            midi::midi_inputs,
            midi::midi_play_open,
            midi::midi_play_next,
            midi::midi_play_close,
            midi::midi_monitor,
            midi::midi_kit,
            midi::midi_set_kit,
            mcp::mcp_status,
            ai_import::mcp_import_next,
            ai_import::mcp_import_song,
            ai_import::mcp_import_allow,
            ai_import::mcp_import_store,
            ai_import::mcp_import_draft,
            ai_import::mcp_import_end,
            ai_import::mcp_import_attention,
            engine::engine_start,
            engine::engine_restart,
            engine::engine_status,
            engine::engine_call,
            engine::engine_devices,
            engine::engine_audio_settings,
            engine::engine_set_audio,
            engine::engine_set_send,
            engine::engine_send_bridge,
            engine::engine_pick_bridge,
            engine::engine_record_start,
            engine::engine_insert_state,
            engine::engine_set_track_input,
            engine::engine_set_track_midi,
            engine::engine_record_stop,
            engine::engine_measure_latency,
            engine::engine_monitor_input,
            engine::engine_peaks,
            engine::engine_clip_level,
            engine::engine_midi_notes,
            engine::engine_recorded_midi,
            engine::engine_midi_merge,
            midi_edit::midi_edit_open,
            midi_edit::midi_edit_change,
            midi_edit::midi_edit_save,
            midi_edit::midi_edit_saved,
            midi_edit::midi_edit_close,
            midi_edit::midi_track_kit,
            drops::import_drops,
            import::import_pick,
            import::import_start,
            import::import_status,
            import::import_cancel,
            import::import_store,
            import::import_midi_seconds,
            import::import_discard,
            export::export_target,
            export::export_pick,
            export::export_stems_target,
            export::export_pick_stems,
            export::export_start,
            export::export_set_target,
            export::export_pick_set,
            export::export_lacks,
            export::export_start_set,
            export::export_status,
            export::export_cancel,
            export::export_dismiss,
            export::export_reveal,
            export_midi::export_midi,
            export_midi::export_midi_reveal,
            plugins::plugins_status,
            plugins::plugins_scan,
            plugins::plugins_retry,
            plugins::plugins_add_path,
            plugins::plugins_remove_path,
            popout::popout_open,
            popout::popout_close,
            popout::popout_is_open,
            popout::popout_settings,
            popout::popout_set_on_top,
            popout::popout_set_fullscreen,
            visualizer::visualizer_open,
            visualizer::visualizer_settings,
            visualizer::visualizer_set_on_top,
            visualizer::visualizer_set_fullscreen,
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
