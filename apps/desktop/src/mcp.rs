//! The MCP server (issue #218): AI clients on this PC (Claude Code, Gemini
//! CLI, …) read songs and write drafts through the core's
//! `band_sheets_core::mcp`, over the songs this app has open or finds in the
//! sync folder (`sync::Sync`).
//!
//! - **HTTP** on `http://127.0.0.1:37321/mcp` only (MCP "Streamable HTTP",
//!   answers as plain JSON, no event streams). A request must name
//!   127.0.0.1 / localhost in `Host` (DNS rebinding), carry no `Origin` (a
//!   web page) and send JSON. It runs while the app runs. When that port
//!   cannot be bound (on one PC 47000–48000 could not be, with no owner
//!   shown), the server takes any free port instead; the port in use is
//!   written to `mcp.port` in the app config folder (next to `sync.json`).
//! - **stdio**: `band-sheets.exe mcp` ([`bridge`]) passes each line between
//!   the client and that endpoint (the port read from `mcp.port` for every
//!   line), so the songs stay in the one app process (a device id is never
//!   used by two processes). Without the app running it answers every
//!   request with an error saying so.
//! - Sessions: `initialize` gets an `Mcp-Session-Id`, which names the client
//!   in the access log ([`Mcp::status`]); an unknown one is a 404 (the app
//!   restarted), after which the bridge sets the session up again itself.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use band_sheets_core::DraftWritten;
use band_sheets_core::mcp::{
    self, Activity, Backend, DraftRequest, ImportAnswer, ImportRequest, SongInfo, SongRead,
};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use crate::ai_import::{Asks, WAIT, song_name};
use crate::sync::Sync;

/// The port tried first; any free one when it cannot be bound.
pub const PORT: u16 = 37321;
/// Tauri's `identifier` (tauri.conf.json): the app config folder's name, for
/// the bridge, which runs without Tauri.
const IDENTIFIER: &str = "io.github.mrkkkkk.band-sheets";
/// The port in use, in the app config folder.
const PORT_FILE: &str = "mcp.port";
const PATH: &str = "/mcp";
const MAX_HEAD: usize = 16 * 1024;
const MAX_BODY: usize = 8 * 1024 * 1024;
const RECENT: usize = 50;
const IO_TIMEOUT: Duration = Duration::from_secs(30);

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// One line of 「最近のアクセス」.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    pub at: u64,
    pub client: String,
    pub text: String,
    pub failed: bool,
}

/// `mcp_status`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub running: bool,
    /// Why it is not running (no port could be bound).
    pub error: Option<String>,
    /// Running on another port than [`PORT`] (it was taken), so the URL
    /// changes from launch to launch.
    pub note: Option<String>,
    pub url: String,
    /// The stdio command: this exe and `mcp`.
    pub command: String,
    pub args: Vec<String>,
    /// For 「設定をコピー」: the `mcpServers` entry Claude Code and Gemini
    /// CLI both read.
    pub config: String,
    pub recent: Vec<Access>,
}

/// What the log says a message did, in Japanese.
fn activity_text(activity: &Activity) -> (String, bool) {
    match activity {
        Activity::Connected { .. } => ("つながりました".into(), false),
        Activity::ListedSongs => ("曲の一覧を読む".into(), false),
        Activity::ReadSong { title, song } => {
            let name = if title.is_empty() { song } else { title };
            (format!("「{name}」を読む"), false)
        }
        Activity::WroteDraft {
            song,
            song_title,
            title,
            blocks,
        } => {
            let name = if song_title.is_empty() {
                song
            } else {
                song_title
            };
            (
                format!("「{name}」の下書き「{title}」を作成（{blocks} か所）"),
                false,
            )
        }
        Activity::Failed { tool, reason } => (format!("{tool} が失敗：{reason}"), true),
    }
}

/// A parsed HTTP request.
#[derive(Debug, Default)]
struct Request {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

#[derive(Debug, PartialEq)]
struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Response {
    fn empty(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    fn json(status: u16, value: &Value) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: serde_json::to_vec(value).expect("serializes"),
        }
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        _ => "Error",
    }
}

fn read_request(stream: &mut impl Read) -> Result<Request, u16> {
    let mut reader = BufReader::new(stream);
    let mut head = Vec::new();
    loop {
        let before = head.len();
        let n = reader.read_until(b'\n', &mut head).map_err(|_| 400u16)?;
        if n == 0 {
            return Err(400);
        }
        if head.len() > MAX_HEAD {
            return Err(413);
        }
        let line = &head[before..];
        if line == b"\r\n" || line == b"\n" {
            break;
        }
    }
    let head = String::from_utf8(head).map_err(|_| 400u16)?;
    let mut lines = head.lines();
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("").to_string();
    let target = first.next().unwrap_or("");
    let path = target.split('?').next().unwrap_or("").to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let length: usize = match headers.get("content-length") {
        Some(v) => v.parse().map_err(|_| 400u16)?,
        None => 0,
    };
    if length > MAX_BODY {
        return Err(413);
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).map_err(|_| 400u16)?;
    Ok(Request {
        method,
        path,
        headers,
        body,
    })
}

fn write_response(stream: &mut impl Write, r: &Response) -> std::io::Result<()> {
    let mut out = format!("HTTP/1.1 {} {}\r\n", r.status, reason(r.status));
    for (k, v) in &r.headers {
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        r.body.len()
    ));
    stream.write_all(out.as_bytes())?;
    stream.write_all(&r.body)?;
    stream.flush()
}

/// Whether `host` (the `Host` header) names this PC on `port`.
fn local_host(host: &str, port: u16) -> bool {
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|h| host.eq_ignore_ascii_case(&format!("{h}:{port}")))
}

/// The server's state: sessions and the access log.
#[derive(Default)]
pub struct Server {
    /// Session id → client name.
    sessions: Mutex<HashMap<String, String>>,
    recent: Mutex<VecDeque<Access>>,
}

impl Server {
    fn log(&self, client: &str, activity: &Activity) {
        let (text, failed) = activity_text(activity);
        let client = match (client, activity) {
            (_, Activity::Connected { client, .. }) if !client.is_empty() => client.clone(),
            ("", _) => "AI".into(),
            (c, _) => c.to_string(),
        };
        self.note(client, text, failed);
    }

    fn note(&self, client: String, text: String, failed: bool) {
        if let Ok(mut recent) = self.recent.lock() {
            recent.push_front(Access {
                at: now_ms(),
                client,
                text,
                failed,
            });
            recent.truncate(RECENT);
        }
    }

    fn recent(&self) -> Vec<Access> {
        self.recent
            .lock()
            .map(|r| r.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Answers one HTTP request on `port` through `backend`.
    fn respond(&self, req: &Request, port: u16, backend: &mut impl Backend) -> Response {
        let host = req.headers.get("host").map_or("", String::as_str);
        if !local_host(host, port) || req.headers.contains_key("origin") {
            return Response::empty(403);
        }
        if req.path != PATH {
            return Response::empty(404);
        }
        if req.method != "POST" {
            let mut r = Response::empty(405);
            r.headers.push(("Allow".into(), "POST".into()));
            return r;
        }
        let json = req
            .headers
            .get("content-type")
            .is_some_and(|t| t.to_ascii_lowercase().starts_with("application/json"));
        if !json {
            return Response::empty(415);
        }
        let Ok(message) = serde_json::from_slice::<Value>(&req.body) else {
            return Response::json(400, &mcp::parse_error());
        };
        let initialize = message.get("method").and_then(Value::as_str) == Some("initialize");
        let session = req.headers.get("mcp-session-id");
        let client = match session {
            Some(id) if !initialize => {
                match self.sessions.lock().ok().and_then(|s| s.get(id).cloned()) {
                    Some(client) => client,
                    None => return Response::empty(404),
                }
            }
            _ => String::new(),
        };
        let answer = mcp::handle(&message, &client, backend);
        let mut new_session = None;
        if let Some(activity) = &answer.activity {
            if let Activity::Connected { client: name, .. } = activity {
                let id = session_id();
                if let Ok(mut s) = self.sessions.lock() {
                    s.insert(id.clone(), name.clone());
                }
                new_session = Some(id);
            }
            self.log(&client, activity);
        }
        let mut r = match answer.reply {
            Some(reply) => Response::json(200, &reply),
            None => Response::empty(202),
        };
        if let Some(id) = new_session {
            r.headers.push(("Mcp-Session-Id".into(), id));
        }
        r
    }
}

fn session_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("randomness");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Serves one connection.
fn serve(mut stream: TcpStream, server: &Server, port: u16, backend: &mut impl Backend) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let response = match read_request(&mut stream) {
        Ok(req) => server.respond(&req, port, backend),
        Err(status) => Response::empty(status),
    };
    let _ = write_response(&mut stream, &response);
}

/// The app's songs as the server's backend.
struct AppBackend<'a> {
    sync: &'a Sync,
    asks: &'a Asks,
    server: &'a Server,
}

impl Backend for AppBackend<'_> {
    fn list_songs(&mut self) -> Result<Vec<SongInfo>, String> {
        self.sync.mcp_songs()
    }
    fn read_song(&mut self, song: &str) -> Result<SongRead, String> {
        self.sync.mcp_read(song)
    }
    fn write_draft(
        &mut self,
        client: &str,
        draft: &DraftRequest,
    ) -> Result<(DraftWritten, String), String> {
        let client = if client.is_empty() { "AI" } else { client };
        self.sync.mcp_draft(client, draft, now_ms())
    }
    fn takes_imports(&self) -> bool {
        self.asks.listens()
    }
    fn import_audio(
        &mut self,
        client: &str,
        request: &ImportRequest,
    ) -> Result<ImportAnswer, String> {
        let title = self.sync.mcp_read(&request.song)?.title;
        let id = self.asks.ask(client, &title, request)?;
        // Logged when asked, with the files' places: the answer can be long
        // in coming.
        let name = song_name(&title, &request.song);
        let files = request.files.join("、");
        let client = if client.is_empty() { "AI" } else { client };
        let text = format!("「{name}」に音声ファイルを読み込む許可を求める：{files}");
        self.server.note(client.into(), text, false);
        self.asks.wait(id, WAIT)
    }
    fn import_status(&mut self, request: u32) -> Result<ImportAnswer, String> {
        self.asks.wait(request, WAIT)
    }
}

/// Serves one connection (on its own thread).
type Handler = dyn Fn(TcpStream, &Server, u16) + Send + std::marker::Sync;

/// The server as the app holds it.
pub struct Mcp {
    server: Arc<Server>,
    error: Option<String>,
    note: Option<String>,
    port: u16,
}

impl Mcp {
    /// Starts listening on 127.0.0.1 on the first of `ports` that can be
    /// bound (0 = any free port); each connection is served on its own
    /// thread by `handler`.
    fn start(ports: &[u16], handler: Arc<Handler>) -> Self {
        let server = Arc::new(Server::default());
        let first = ports.first().copied().unwrap_or(0);
        let mut failed = Vec::new();
        for &port in ports {
            let listener = match TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port))) {
                Ok(listener) => listener,
                Err(e) => {
                    failed.push(format!("{port}: {e}"));
                    continue;
                }
            };
            let port = listener.local_addr().map_or(port, |a| a.port());
            let shared = server.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    let (server, handler) = (shared.clone(), handler.clone());
                    std::thread::spawn(move || handler(stream, &server, port));
                }
            });
            let note = (port != first && first != 0).then(|| {
                format!(
                    "ポート {first} を使えなかったため、ポート {port} で動いています。\
                     URL は起動のたびに変わることがあります（stdio の設定はそのまま使えます）。"
                )
            });
            return Self {
                server,
                error: None,
                note,
                port,
            };
        }
        Self {
            server,
            error: Some(format!(
                "ポートを使えません（{}）。ほかのアプリが使っていないか確かめてください。",
                failed.join(" / ")
            )),
            note: None,
            port: first,
        }
    }

    /// A line of the access log the app writes itself.
    pub fn note(&self, client: &str, text: String, failed: bool) {
        self.server.note(client.into(), text, failed);
    }

    pub fn status(&self) -> McpStatus {
        let exe = std::env::current_exe()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| "band-sheets.exe".into());
        let config = serde_json::to_string_pretty(&serde_json::json!({
            "mcpServers": { "band-sheets": { "command": exe, "args": ["mcp"] } }
        }))
        .expect("serializes");
        McpStatus {
            running: self.error.is_none(),
            error: self.error.clone(),
            note: self.note.clone(),
            url: format!("http://127.0.0.1:{}{PATH}", self.port),
            command: exe,
            args: vec!["mcp".into()],
            config,
            recent: self.server.recent(),
        }
    }
}

/// Records the port in use (`None`: not running) for the bridge.
fn write_port(dir: &Path, port: Option<u16>) -> std::io::Result<()> {
    let path = dir.join(PORT_FILE);
    let Some(port) = port else {
        return match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        };
    };
    std::fs::create_dir_all(dir)?;
    let temp = dir.join(format!("{PORT_FILE}.tmp"));
    std::fs::write(&temp, port.to_string())?;
    std::fs::rename(&temp, &path)
}

/// The port the app wrote, if any.
fn read_port(dir: &Path) -> Option<u16> {
    let text = std::fs::read_to_string(dir.join(PORT_FILE)).ok()?;
    text.trim().parse().ok().filter(|&p| p != 0)
}

/// The app config folder as the bridge finds it (Tauri's `app_config_dir`).
fn config_dir() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join(IDENTIFIER))
}

/// Starts the server over the app's songs (the managed `Sync`): on [`PORT`],
/// else any free port.
pub fn state(app: &AppHandle) -> Mcp {
    let handle = app.clone();
    let mcp = Mcp::start(
        &[PORT, 0],
        Arc::new(move |stream, server, port| {
            if let (Some(sync), Some(asks)) =
                (handle.try_state::<Sync>(), handle.try_state::<Asks>())
            {
                let mut backend = AppBackend {
                    sync: sync.inner(),
                    asks: asks.inner(),
                    server,
                };
                serve(stream, server, port, &mut backend);
            }
        }),
    );
    match app.path().app_config_dir() {
        Ok(dir) => {
            let port = mcp.error.is_none().then_some(mcp.port);
            if let Err(e) = write_port(&dir, port) {
                log::warn!("mcp: cannot write {PORT_FILE}: {e}");
            }
        }
        Err(e) => log::warn!("mcp: no config folder: {e}"),
    }
    mcp
}

#[tauri::command(async)]
pub fn mcp_status(mcp: State<'_, Mcp>) -> McpStatus {
    mcp.status()
}

/// What the bridge answers while the app is not running.
const NOT_RUNNING: &str = "The band-sheets desktop app is not running. Start it, then try again \
    (band-sheets のデスクトップアプリを起動してから、もう一度試してください).";

/// An HTTP answer as the bridge reads it.
struct Reply {
    status: u16,
    session: Option<String>,
    body: Vec<u8>,
}

/// POSTs one message to the app's endpoint.
fn post(port: u16, message: &Value, session: Option<&str>) -> std::io::Result<Reply> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2))?;
    stream.set_read_timeout(Some(Duration::from_secs(120)))?;
    let body = serde_json::to_vec(message).expect("serializes");
    let mut head = format!(
        "POST {PATH} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n\
         Accept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(id) = session {
        head.push_str(&format!("Mcp-Session-Id: {id}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(&body)?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| std::io::Error::other("no HTTP head"))?;
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| std::io::Error::other("no HTTP status"))?;
    let session = head.lines().find_map(|line| {
        let (k, v) = line.split_once(':')?;
        k.trim()
            .eq_ignore_ascii_case("mcp-session-id")
            .then(|| v.trim().to_string())
    });
    Ok(Reply {
        status,
        session,
        body: raw[split + 4..].to_vec(),
    })
}

/// The bridge's state between lines.
#[derive(Default)]
struct Bridge {
    session: Option<String>,
    /// The client's `initialize`, to set a session up again when the app
    /// restarted (404).
    init: Option<Value>,
}

impl Bridge {
    fn send(&mut self, port: u16, message: &Value) -> std::io::Result<Reply> {
        let reply = post(port, message, self.session.as_deref())?;
        if reply.status == 404
            && self.session.is_some()
            && let Some(init) = self.init.clone()
        {
            self.session = None;
            let again = post(port, &init, None)?;
            self.session = again.session;
            let ready =
                serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
            post(port, &ready, self.session.as_deref())?;
            return post(port, message, self.session.as_deref());
        }
        Ok(reply)
    }

    /// The line to write back for one line read (`None`: nothing).
    fn line(&mut self, port: u16, line: &str) -> Option<String> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Some(mcp::parse_error().to_string());
        };
        if message.get("method").and_then(Value::as_str) == Some("initialize") {
            self.init = Some(message.clone());
            self.session = None;
        }
        let failed = |why: &str| mcp::unavailable(&message, why).map(|v| v.to_string());
        match self.send(port, &message) {
            Err(_) => failed(NOT_RUNNING),
            Ok(reply) => {
                if reply.session.is_some() {
                    self.session = reply.session;
                }
                match reply.status {
                    200 => match serde_json::from_slice::<Value>(&reply.body) {
                        Ok(value) => Some(value.to_string()),
                        Err(_) => failed("the app sent an answer that is not JSON"),
                    },
                    202 => None,
                    status => failed(&format!("the app answered HTTP {status}")),
                }
            }
        }
    }
}

/// `port` is asked for every line: the app may have restarted on another.
fn bridge_on(port: impl Fn() -> u16, input: impl BufRead, mut output: impl Write) {
    let mut bridge = Bridge::default();
    for line in input.lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        if let Some(out) = bridge.line(port(), line.trim())
            && writeln!(output, "{out}")
                .and_then(|()| output.flush())
                .is_err()
        {
            break;
        }
    }
}

/// `band-sheets.exe mcp`: the stdio transport, one JSON-RPC message per
/// line, passed to the running app's endpoint.
pub fn bridge() {
    let dir = config_dir();
    let port = || dir.as_deref().and_then(read_port).unwrap_or(PORT);
    bridge_on(port, std::io::stdin().lock(), std::io::stdout().lock());
}

#[cfg(test)]
mod tests {
    use super::*;
    use band_sheets_core::{BlockChange, ChangeKind};
    use serde_json::json;

    struct Fake;

    impl Backend for Fake {
        fn list_songs(&mut self) -> Result<Vec<SongInfo>, String> {
            Ok(vec![])
        }
        fn read_song(&mut self, song: &str) -> Result<SongRead, String> {
            Ok(SongRead {
                id: song.into(),
                title: "曲A".into(),
                revision: "r".into(),
                text: "{title: 曲A}\n".into(),
            })
        }
        fn write_draft(
            &mut self,
            _client: &str,
            _draft: &DraftRequest,
        ) -> Result<(DraftWritten, String), String> {
            let written = DraftWritten {
                writer: "d1.ai-1".into(),
                blocks: vec![BlockChange {
                    id: "b".into(),
                    kind: ChangeKind::Changed,
                    text: Some("x".into()),
                }],
            };
            Ok((written, "曲A".into()))
        }
    }

    fn fake_server() -> Mcp {
        Mcp::start(
            &[0],
            Arc::new(|stream, server, port| serve(stream, server, port, &mut Fake)),
        )
    }

    fn raw(port: u16, request: &str) -> u16 {
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        s.write_all(request.as_bytes()).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out.split_whitespace().nth(1).unwrap().parse().unwrap()
    }

    #[test]
    fn only_json_posts_from_this_pc_are_served() {
        let mcp = fake_server();
        let p = mcp.port;
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let post = |host: &str, extra: &str, kind: &str, body: &str| {
            format!(
                "POST /mcp HTTP/1.1\r\nHost: {host}\r\nContent-Type: {kind}\r\n{extra}Content-Length: {}\r\n\r\n{body}",
                body.len()
            )
        };
        let me = format!("127.0.0.1:{p}");
        assert_eq!(raw(p, &post(&me, "", "application/json", body)), 200);
        let local = format!("localhost:{p}");
        assert_eq!(raw(p, &post(&local, "", "application/json", body)), 200);
        // DNS rebinding: another name for this address.
        let other = format!("evil.example:{p}");
        assert_eq!(raw(p, &post(&other, "", "application/json", body)), 403);
        // A web page (browsers always send Origin).
        let page = "Origin: https://evil.example\r\n";
        assert_eq!(raw(p, &post(&me, page, "application/json", body)), 403);
        assert_eq!(raw(p, &post(&me, "", "text/plain", body)), 415);
        assert_eq!(raw(p, &post(&me, "", "application/json", "{nope")), 400);
        let get = format!("GET /mcp HTTP/1.1\r\nHost: {me}\r\n\r\n");
        assert_eq!(raw(p, &get), 405);
        let elsewhere = format!("GET /other HTTP/1.1\r\nHost: {me}\r\n\r\n");
        assert_eq!(raw(p, &elsewhere), 404);
        let note = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        assert_eq!(raw(p, &post(&me, "", "application/json", note)), 202);
    }

    fn lines(port: u16, bridge: &mut Bridge, input: &[Value]) -> Vec<Value> {
        input
            .iter()
            .filter_map(|m| bridge.line(port, &m.to_string()))
            .map(|l| serde_json::from_str(&l).unwrap())
            .collect()
    }

    fn init(id: i64) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": { "name": "test-client", "version": "1" } } })
    }

    #[test]
    fn the_bridge_carries_a_session_and_the_log_names_the_client() {
        let mcp = fake_server();
        let mut bridge = Bridge::default();
        let read = json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": { "name": "read_song", "arguments": { "song": "s1" } } });
        let out = lines(
            mcp.port,
            &mut bridge,
            &[
                init(1),
                json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
                json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
                read.clone(),
            ],
        );
        assert_eq!(out.len(), 3, "the notification gets no line");
        assert_eq!(out[0]["result"]["serverInfo"]["name"], "band-sheets");
        assert_eq!(out[2]["result"]["structuredContent"]["title"], "曲A");
        let recent = mcp.status().recent;
        assert_eq!(recent[0].text, "「曲A」を読む");
        assert_eq!(recent[0].client, "test-client");
        assert_eq!(recent[1].text, "つながりました");

        // The app restarted (sessions forgotten): the bridge sets one up again.
        mcp.server.sessions.lock().unwrap().clear();
        let out = lines(mcp.port, &mut bridge, &[read]);
        assert_eq!(out[0]["result"]["structuredContent"]["title"], "曲A");
        assert_eq!(mcp.status().recent[0].client, "test-client");
    }

    #[test]
    fn an_ai_asks_for_audio_files_and_gets_a_draft() {
        use crate::import::tests::{engine, media};
        use crate::import::{Imports, Step};
        let dir = std::env::temp_dir().join(format!("bs-mcp-import-{}", now_ms()));
        let root = dir.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let sync = Arc::new(Sync::new(dir.join("config").join("sync.json")).unwrap());
        sync.set_root(Some(root.clone())).unwrap();
        sync.open("song-1", false).unwrap();
        sync.with("song-1", |p| p.edit(|s| s.import_text("{title: 曲A}\n")))
            .unwrap();
        sync.with("song-1", |p| p.adopt_own()).unwrap();
        sync.save("song-1").unwrap();
        let imports = Arc::new(Imports::new(engine(), Some(dir.join("work"))));
        let asks = Arc::new(Asks::new(imports.clone()));
        let (s, a) = (sync.clone(), asks.clone());
        let mcp = Mcp::start(
            &[0],
            Arc::new(move |stream, server, port| {
                let mut backend = AppBackend {
                    sync: &s,
                    asks: &a,
                    server,
                };
                serve(stream, server, port, &mut backend);
            }),
        );
        let mut bridge = Bridge::default();
        let burst = media("burst.ogg");
        let mut import = json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {
            "name": "import_audio",
            "arguments": { "song": "song-1", "files": ["C:/m/burst.ogg"], "title": "歌" } } });
        import["params"]["arguments"]["files"][0] = json!(burst.canonicalize().map_or_else(
            |_| burst.display().to_string(),
            |p| {
                p.display()
                    .to_string()
                    .trim_start_matches(r"\\?\")
                    .to_string()
            }
        ));
        // No page yet: the tool is not there.
        let out = lines(mcp.port, &mut bridge, &[init(1), import.clone()]);
        assert_eq!(out[1]["error"]["code"], -32602);

        let page = {
            let (asks, sync, imports) = (asks.clone(), sync.clone(), imports.clone());
            let first = asks.next(None, Duration::ZERO).seq;
            std::thread::spawn(move || {
                let ask = asks.next(Some(first), Duration::from_secs(20)).ask.unwrap();
                assert_eq!((&*ask.client, &*ask.song_title), ("test-client", "曲A"));
                assert_eq!(ask.files[0].name, "burst.ogg");
                let batch = asks.allow(ask.id).unwrap().batch;
                while !matches!(
                    imports.status(batch).unwrap().files[0].step,
                    Step::Read { .. }
                ) {
                    std::thread::sleep(Duration::from_millis(10));
                }
                asks.store(ask.id, &[0], |work| sync.put_blob_file(work))
                    .unwrap();
                asks.draft(ask.id, vec!["burst.ogg".into()], vec![], |ask| {
                    let read = sync.mcp_read(&ask.song)?;
                    let draft = DraftRequest {
                        song: ask.song.clone(),
                        revision: read.revision,
                        text: format!("{}{{x_track: a1 | burst | audio}}\n", read.text),
                        title: ask.title.clone(),
                    };
                    Ok(sync.mcp_draft(&ask.client, &draft, 5)?.0.writer)
                })
                .unwrap();
            })
        };
        let out = lines(mcp.port, &mut bridge, &[import]);
        page.join().unwrap();
        let said = &out[0]["result"]["structuredContent"];
        assert_eq!(said["state"], "done", "{out:?}");
        assert_eq!(said["imported"], json!(["burst.ogg"]));
        assert_eq!(std::fs::read_dir(root.join("blobs")).unwrap().count(), 1);
        let inbox = sync
            .with("song-1", band_sheets_core::report::inbox)
            .unwrap();
        assert_eq!(inbox[0].draft.as_ref().unwrap().client, "test-client");
        let asked = &mcp.status().recent[0];
        assert!(
            asked.text.contains("許可を求める") && asked.text.contains("burst.ogg"),
            "{asked:?}"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn without_the_app_the_bridge_says_to_start_it() {
        // A port nobody listens on.
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let mut bridge = Bridge::default();
        let out = lines(port, &mut bridge, &[init(1)]);
        assert_eq!(out[0]["id"], 1);
        assert!(
            out[0]["error"]["message"]
                .as_str()
                .unwrap()
                .contains("not running")
        );
        let mut output = Vec::new();
        bridge_on(|| port, "not json\n\n".as_bytes(), &mut output);
        let reply: Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(reply["error"]["code"], -32700);
    }

    #[test]
    fn a_taken_port_gives_way_to_a_free_one() {
        let first = fake_server();
        let second = Mcp::start(&[first.port, 0], Arc::new(|_, _, _| {}));
        let status = second.status();
        assert!(status.running);
        assert_ne!(second.port, first.port);
        assert!(status.note.unwrap().contains(&first.port.to_string()));
        assert!(status.url.contains(&second.port.to_string()));

        let only = Mcp::start(&[first.port], Arc::new(|_, _, _| {}));
        let status = only.status();
        assert!(!status.running);
        assert!(status.error.unwrap().contains(&first.port.to_string()));
        assert!(status.config.contains("\"mcp\""));
        assert!(first.status().note.is_none());
    }

    #[test]
    fn the_bridge_finds_the_port_the_app_wrote() {
        let dir = std::env::temp_dir().join(format!("bs-mcp-port-{}", now_ms()));
        assert_eq!(read_port(&dir), None);
        write_port(&dir, Some(52345)).unwrap();
        assert_eq!(read_port(&dir), Some(52345));
        write_port(&dir, None).unwrap();
        assert_eq!(read_port(&dir), None);
        write_port(&dir, None).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();

        // The bridge's folder is Tauri's app config folder.
        let conf: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], IDENTIFIER);
        assert!(config_dir().unwrap().ends_with(IDENTIFIER));
    }
}
