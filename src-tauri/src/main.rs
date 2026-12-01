#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use futures_util::StreamExt;
use serde::Serialize;
use serde_json::Value;
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};

const PORT: u16 = 8765;

#[derive(Default)]
struct AppState {
    server: Mutex<Option<Child>>,
    loaded: Mutex<String>,
    cancel: AtomicBool,
    stop: AtomicBool,
}

#[derive(Serialize, Clone)]
struct Progress {
    id: String,
    downloaded: u64,
    total: u64,
    phase: String,
}

#[derive(Serialize)]
struct ModelInfo {
    name: String,
    size: u64,
}

#[derive(Serialize)]
struct Status {
    engine_installed: bool,
    server_running: bool,
    loaded_model: String,
    models: Vec<ModelInfo>,
    data_dir: String,
    ram_total: u64,
    ram_free: u64,
}

#[derive(Serialize)]
struct RepoFile {
    name: String,
    size: u64,
}

// ---------- עזרים ----------

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

fn sub_dir(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let d = data_dir(app)?.join(name);
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

fn find_file(dir: &Path, name: &str) -> Option<PathBuf> {
    for entry in fs::read_dir(dir).ok()? {
        let p = entry.ok()?.path();
        if p.is_dir() {
            if let Some(f) = find_file(&p, name) {
                return Some(f);
            }
        } else if p
            .file_name()
            .map(|n| n.to_string_lossy().eq_ignore_ascii_case(name))
            .unwrap_or(false)
        {
            return Some(p);
        }
    }
    None
}

fn net_err(e: &reqwest::Error) -> String {
    use std::error::Error;
    let mut m = e.to_string();
    let mut src = e.source();
    while let Some(x) = src {
        m.push_str(&format!(" ← {x}"));
        src = x.source();
    }
    m
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent("dicta-summarizer/0.3")
        .connect_timeout(Duration::from_secs(20))
        .build()
        .expect("http client")
}

fn emit(app: &AppHandle, id: &str, downloaded: u64, total: u64, phase: &str) {
    let _ = app.emit(
        "progress",
        Progress {
            id: id.to_string(),
            downloaded,
            total,
            phase: phase.to_string(),
        },
    );
}

/// אם הסוף של הטקסט חוזר על קטע שכבר הופיע, חותכים אחרי ההופעה הראשונה
fn cut_loop(t: &str) -> Option<String> {
    let chars: Vec<char> = t.chars().collect();
    let n = chars.len();
    if n < 500 {
        return None;
    }
    let tail: String = chars[n - 120..].iter().collect();
    let head: String = chars[..n - 120].iter().collect();
    head.find(&tail).map(|i| head[..i + tail.len()].to_string())
}

fn kill_server(state: &AppState) {
    if let Some(mut c) = state.server.lock().unwrap().take() {
        let _ = c.kill();
        let _ = c.wait();
    }
    state.loaded.lock().unwrap().clear();
}

fn server_alive(state: &AppState) -> bool {
    let mut g = state.server.lock().unwrap();
    match g.as_mut() {
        Some(c) => matches!(c.try_wait(), Ok(None)),
        None => false,
    }
}

/// הורדה עם התקדמות, ועם המשך מהנקודה שבה נקטעה (קובץ .part)
async fn download(
    app: &AppHandle,
    state: &AppState,
    id: &str,
    phase: &str,
    url: &str,
    dest: &Path,
) -> Result<(), String> {
    state.cancel.store(false, Ordering::SeqCst);
    let part = PathBuf::from(format!("{}.part", dest.display()));
    let existing = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);

    let mut req = client().get(url);
    if existing > 0 {
        req = req.header("Range", format!("bytes={}-", existing));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("שגיאת רשת: {}", net_err(&e)))?;
    let code = resp.status().as_u16();

    if code == 416 {
        // הקובץ כבר הורד במלואו
        fs::rename(&part, dest).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let (mut downloaded, append) = match code {
        206 => (existing, true),
        c if (200..300).contains(&c) => (0u64, false),
        c => return Err(format!("השרת החזיר שגיאה {c}")),
    };
    let total = resp.content_length().map(|l| l + downloaded).unwrap_or(0);

    let mut file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(&part)
        .map_err(|e| format!("לא ניתן לכתוב לדיסק: {e}"))?;

    let mut stream = resp.bytes_stream();
    let mut last_emit = 0u64;
    while let Some(chunk) = stream.next().await {
        if state.cancel.load(Ordering::SeqCst) {
            return Err("ההורדה הופסקה. אפשר להמשיך אותה מאוחר יותר".into());
        }
        let c = chunk.map_err(|e| format!("ההורדה נקטעה: {}", net_err(&e)))?;
        file.write_all(&c).map_err(|e| e.to_string())?;
        downloaded += c.len() as u64;
        if downloaded - last_emit > 512 * 1024 {
            last_emit = downloaded;
            emit(app, id, downloaded, total, phase);
        }
    }
    drop(file);
    emit(app, id, downloaded, total.max(downloaded), phase);
    fs::rename(&part, dest).map_err(|e| e.to_string())?;
    Ok(())
}

fn extract_zip(zip_path: &Path, out: &Path) -> Result<(), String> {
    let f = fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut za = zip::ZipArchive::new(f).map_err(|e| e.to_string())?;
    for i in 0..za.len() {
        let mut e = za.by_index(i).map_err(|e| e.to_string())?;
        let Some(rel) = e.enclosed_name() else {
            continue;
        };
        let target = out.join(rel);
        if e.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        } else {
            if let Some(p) = target.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            let mut o = fs::File::create(&target).map_err(|e| e.to_string())?;
            std::io::copy(&mut e, &mut o).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn docx_text(p: &Path) -> Result<String, String> {
    use quick_xml::{events::Event, Reader};

    let f = fs::File::open(p).map_err(|e| format!("לא ניתן לפתוח את הקובץ: {e}"))?;
    let mut za = zip::ZipArchive::new(f).map_err(|_| "הקובץ אינו מסמך Word תקין".to_string())?;
    let mut xml = String::new();
    za.by_name("word/document.xml")
        .map_err(|_| "הקובץ אינו מסמך Word תקין".to_string())?
        .read_to_string(&mut xml)
        .map_err(|e| e.to_string())?;

    let mut r = Reader::from_str(&xml);
    let mut out = String::new();
    let mut in_t = false;
    loop {
        match r.read_event() {
            Ok(Event::Start(e)) => {
                if e.name().as_ref() == b"w:t" {
                    in_t = true;
                }
            }
            Ok(Event::End(e)) => match e.name().as_ref() {
                b"w:t" => in_t = false,
                b"w:p" => out.push('\n'),
                _ => {}
            },
            Ok(Event::Empty(e)) => match e.name().as_ref() {
                b"w:tab" => out.push('\t'),
                b"w:br" => out.push('\n'),
                _ => {}
            },
            Ok(Event::Text(t)) => {
                if in_t {
                    if let Ok(s) = t.unescape() {
                        out.push_str(&s);
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("שגיאה בקריאת המסמך: {e}")),
            _ => {}
        }
    }
    Ok(out)
}

// ---------- פקודות ----------

#[tauri::command]
fn get_status(app: AppHandle, state: State<'_, AppState>) -> Result<Status, String> {
    let engine = find_file(&sub_dir(&app, "engine")?, "llama-server.exe").is_some();
    let mut models = vec![];
    if let Ok(rd) = fs::read_dir(sub_dir(&app, "models")?) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.to_lowercase().ends_with(".gguf") {
                models.push(ModelInfo {
                    name,
                    size: e.metadata().map(|m| m.len()).unwrap_or(0),
                });
            }
        }
    }
    let running = server_alive(&state);
    let loaded = if running {
        state.loaded.lock().unwrap().clone()
    } else {
        String::new()
    };
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    Ok(Status {
        ram_total: sys.total_memory(),
        ram_free: sys.available_memory(),
        engine_installed: engine,
        server_running: running,
        loaded_model: loaded,
        models,
        data_dir: data_dir(&app)?.display().to_string(),
    })
}

#[tauri::command]
async fn search_models(query: String) -> Result<Value, String> {
    let r = client()
        .get("https://huggingface.co/api/models")
        .query(&[
            ("search", query.as_str()),
            ("filter", "gguf"),
            ("limit", "30"),
            ("sort", "downloads"),
            ("direction", "-1"),
        ])
        .send()
        .await
        .map_err(|e| format!("שגיאת רשת: {}", net_err(&e)))?
        .error_for_status()
        .map_err(|e| e.to_string())?;
    r.json::<Value>().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_repo_files(repo: String) -> Result<Vec<RepoFile>, String> {
    let url = format!("https://huggingface.co/api/models/{repo}/tree/main");
    let v: Value = client()
        .get(url)
        .send()
        .await
        .map_err(|e| format!("שגיאת רשת: {}", net_err(&e)))?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let mut out = vec![];
    for it in v.as_array().cloned().unwrap_or_default() {
        let path = it["path"].as_str().unwrap_or("");
        if path.to_lowercase().ends_with(".gguf") {
            let size = it["lfs"]["size"]
                .as_u64()
                .or(it["size"].as_u64())
                .unwrap_or(0);
            out.push(RepoFile {
                name: path.to_string(),
                size,
            });
        }
    }
    out.sort_by_key(|f| f.size);
    Ok(out)
}

#[tauri::command]
async fn download_model(
    app: AppHandle,
    state: State<'_, AppState>,
    repo: String,
    file: String,
) -> Result<String, String> {
    let name = file.replace('/', "__");
    let dest = sub_dir(&app, "models")?.join(&name);
    if dest.exists() {
        return Ok(name);
    }
    let url = format!("https://huggingface.co/{repo}/resolve/main/{file}");
    download(&app, state.inner(), "model", "מוריד מודל", &url, &dest).await?;
    Ok(name)
}

#[tauri::command]
fn cancel_download(state: State<'_, AppState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn delete_model(app: AppHandle, state: State<'_, AppState>, name: String) -> Result<(), String> {
    if *state.loaded.lock().unwrap() == name {
        kill_server(&state);
    }
    let p = sub_dir(&app, "models")?.join(&name);
    fs::remove_file(p).map_err(|e| e.to_string())
}

fn find_bundled(app: &AppHandle, variant: &str) -> Option<PathBuf> {
    fn walk(dir: &Path, variant: &str) -> Option<PathBuf> {
        for e in fs::read_dir(dir).ok()?.flatten() {
            let p = e.path();
            if p.is_dir() {
                if p.file_name().map(|n| n == variant).unwrap_or(false)
                    && p.join("llama-server.exe").exists()
                {
                    return Some(p);
                }
                if let Some(f) = walk(&p, variant) {
                    return Some(f);
                }
            }
        }
        None
    }
    walk(&app.path().resource_dir().ok()?, variant)
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for e in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let (from, to) = (e.path(), dst.join(e.file_name()));
        if from.is_dir() {
            copy_dir(&from, &to)?;
        } else {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// מחזיר (גרסה, כתובת הורדה). קודם החבילה שבמאגר הזה, ואז llama.cpp עצמו
async fn resolve_engine(variant: &str) -> Result<(String, String), String> {
    // דרך 1: החבילה שמצורפת לריליס של התוכנה (כתובת קבועה, בלי ניחושים)
    let own = format!(
        "https://github.com/u88-1/---/releases/latest/download/llama-engine-{variant}-x64.zip"
    );
    if let Ok(h) = client().get(&own).header("Range", "bytes=0-0").send().await {
        if h.status().is_success() {
            return Ok(("מאגר התוכנה".to_string(), own));
        }
    }
    // דרך 2: רשימת הגרסאות של llama.cpp. "latest" שם כבר לא מצביע על בנייה עם קבצים,
    // ולכן עוברים על כמה גרסאות אחרונות ובוחרים את הראשונה שיש בה חבילת Windows
    let rels: Value = client()
        .get("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15")
        .send()
        .await
        .map_err(|e| format!("שגיאת רשת: {}", net_err(&e)))?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let suffix = format!("-bin-win-{variant}-x64.zip");
    for r in rels.as_array().cloned().unwrap_or_default() {
        for a in r["assets"].as_array().cloned().unwrap_or_default() {
            let n = a["name"].as_str().unwrap_or("");
            if n.starts_with("llama-") && n.ends_with(&suffix) {
                if let Some(u) = a["browser_download_url"].as_str() {
                    return Ok((r["tag_name"].as_str().unwrap_or("").to_string(), u.to_string()));
                }
            }
        }
    }
    Err("לא נמצאה חבילת Windows למנוע. אפשר להוריד אותה ידנית מדף llama.cpp ולהשתמש ב\"יש לי כבר קובץ מנוע\"".into())
}

#[tauri::command]
async fn install_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    variant: String,
) -> Result<String, String> {
    kill_server(&state);

    // מנוע שמצורף להתקנה: ללא הורדה
    if let Some(src) = find_bundled(&app, &variant) {
        emit(&app, "engine", 0, 0, "מתקין את המנוע שמצורף לתוכנה");
        let out = data_dir(&app)?.join("engine");
        let _ = fs::remove_dir_all(&out);
        let o = out.clone();
        tokio::task::spawn_blocking(move || copy_dir(&src, &o))
            .await
            .map_err(|e| e.to_string())??;
        if find_file(&out, "llama-server.exe").is_some() {
            return Ok("מצורף לתוכנה".to_string());
        }
    }

    let (tag, url) = resolve_engine(&variant).await?;

    let zip_path = data_dir(&app)?.join("engine.zip");
    let _ = fs::remove_file(&zip_path);
    download(&app, state.inner(), "engine", "מוריד מנוע", &url, &zip_path).await?;

    emit(&app, "engine", 0, 0, "מחלץ קבצים");
    let out = data_dir(&app)?.join("engine");
    let _ = fs::remove_dir_all(&out);
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let (z, o) = (zip_path.clone(), out.clone());
    tokio::task::spawn_blocking(move || extract_zip(&z, &o))
        .await
        .map_err(|e| e.to_string())??;
    let _ = fs::remove_file(&zip_path);

    if find_file(&out, "llama-server.exe").is_none() {
        return Err("llama-server.exe לא נמצא בחבילה שהורדה".into());
    }
    Ok(tag)
}

#[tauri::command]
async fn start_server(
    app: AppHandle,
    state: State<'_, AppState>,
    model: String,
    ctx: u32,
    gpu_layers: i32,
) -> Result<(), String> {
    kill_server(&state);
    let exe = find_file(&sub_dir(&app, "engine")?, "llama-server.exe")
        .ok_or("המנוע עדיין לא הותקן")?;
    let model_path = sub_dir(&app, "models")?.join(&model);
    if !model_path.exists() {
        return Err("קובץ המודל לא נמצא".into());
    }

    let log = fs::File::create(data_dir(&app)?.join("server.log")).map_err(|e| e.to_string())?;
    let log2 = log.try_clone().map_err(|e| e.to_string())?;
    let (port, ctx_s, ngl) = (PORT.to_string(), ctx.to_string(), gpu_layers.to_string());

    let mut cmd = Command::new(&exe);
    cmd.current_dir(exe.parent().unwrap_or(Path::new(".")))
        .arg("-m")
        .arg(&model_path)
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            port.as_str(),
            "-c",
            ctx_s.as_str(),
            "-ngl",
            ngl.as_str(),
            "-np",
            "1",
            "--jinja",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log2));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let child = cmd.spawn().map_err(|e| format!("הפעלת המנוע נכשלה: {e}"))?;
    *state.server.lock().unwrap() = Some(child);

    for _ in 0..1200 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let exited = {
            let mut g = state.server.lock().unwrap();
            match g.as_mut() {
                Some(c) => c.try_wait().ok().flatten(),
                None => return Err("הטעינה בוטלה".into()),
            }
        };
        if let Some(st) = exited {
            state.server.lock().unwrap().take();
            return Err(format!(
                "המנוע נסגר ({st}). ייתכן שחסר זיכרון, או שיש להקטין את גודל ההקשר / שכבות GPU. פרטים בקובץ server.log"
            ));
        }
        let health = client()
            .get(format!("http://127.0.0.1:{PORT}/health"))
            .timeout(Duration::from_secs(2))
            .send()
            .await;
        if let Ok(r) = health {
            if r.status().is_success() {
                *state.loaded.lock().unwrap() = model;
                return Ok(());
            }
        }
    }
    kill_server(&state);
    Err("טעינת המודל ארכה יותר מדי".into())
}

#[tauri::command]
fn stop_server(state: State<'_, AppState>) {
    kill_server(&state);
}

#[tauri::command]
async fn import_engine_zip(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    kill_server(&state);
    let out = data_dir(&app)?.join("engine");
    let _ = fs::remove_dir_all(&out);
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let (z, o) = (PathBuf::from(path), out.clone());
    tokio::task::spawn_blocking(move || extract_zip(&z, &o))
        .await
        .map_err(|e| e.to_string())??;
    if find_file(&out, "llama-server.exe").is_none() {
        let _ = fs::remove_dir_all(&out);
        return Err("בקובץ שנבחר אין llama-server.exe. יש לבחור חבילת llama.cpp ל-Windows (קובץ zip)".into());
    }
    Ok(())
}

#[tauri::command]
async fn import_model_file(app: AppHandle, path: String) -> Result<String, String> {
    let src = PathBuf::from(&path);
    let name = src
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or("נתיב לא תקין")?;
    if !name.to_lowercase().ends_with(".gguf") {
        return Err("יש לבחור קובץ בפורמט GGUF".into());
    }
    let dest = sub_dir(&app, "models")?.join(&name);
    tokio::task::spawn_blocking(move || fs::copy(&src, &dest).map(|_| ()).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())??;
    Ok(name)
}

#[tauri::command]
fn cancel_chat(state: State<'_, AppState>) {
    state.stop.store(true, Ordering::SeqCst);
}

#[tauri::command]
async fn chat(
    app: AppHandle,
    state: State<'_, AppState>,
    system: String,
    user: String,
    max_tokens: u32,
    stream: bool,
    temperature: Option<f64>,
    repeat_penalty: Option<f64>,
) -> Result<String, String> {
    state.stop.store(false, Ordering::SeqCst);
    let c = reqwest::Client::builder()
        .timeout(Duration::from_secs(3600))
        .build()
        .map_err(|e| e.to_string())?;
    let body = serde_json::json!({
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user }
        ],
        "temperature": temperature.unwrap_or(0.3),
        "top_p": 0.9,
        "repeat_penalty": repeat_penalty.unwrap_or(1.12),
        "max_tokens": max_tokens,
        "stream": stream
    });
    let r = c
        .post(format!("http://127.0.0.1:{PORT}/v1/chat/completions"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("אין תקשורת עם המודל. האם הוא טעון? ({e})"))?;
    if !r.status().is_success() {
        let t = r.text().await.unwrap_or_default();
        return Err(format!("שגיאת מודל: {t}"));
    }

    let mut text = String::new();
    if !stream {
        let v: Value = r.json().await.map_err(|e| e.to_string())?;
        text = v["choices"][0]["message"]["content"].as_str().unwrap_or("").to_string();
        if let Some(c) = cut_loop(&text) {
            text = c;
        }
    } else {
        let mut n_tok = 0u32;
        let mut looped = false;
        let mut s = r.bytes_stream();
        let mut buf: Vec<u8> = vec![];
        while let Some(chunk) = s.next().await {
            if state.stop.load(Ordering::SeqCst) || looped {
                break; // סגירת החיבור עוצרת את היצירה במנוע
            }
            let chunk = chunk.map_err(|e| format!("החיבור למודל נקטע: {e}"))?;
            buf.extend_from_slice(&chunk);
            while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                if looped {
                    break;
                }
                let line: Vec<u8> = buf.drain(..=pos).collect();
                let line = String::from_utf8_lossy(&line).trim().to_string();
                if let Some(data) = line.strip_prefix("data:") {
                    let data = data.trim();
                    if data == "[DONE]" {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(data) {
                        if let Some(t) = v["choices"][0]["delta"]["content"].as_str() {
                            text.push_str(t);
                            let _ = app.emit("token", t.to_string());
                            n_tok += 1;
                            if n_tok % 16 == 0 {
                                if let Some(c) = cut_loop(&text) {
                                    text = c;
                                    looped = true;
                                }
                            }
                        }
                    }
                }
            }
        }
        if looped {
            let _ = app.emit("loop", true);
        }
    }
    if let Some(i) = text.find("</think>") {
        text = text[i + 8..].to_string();
    }
    Ok(text.trim().to_string())
}

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<Value, String> {
    let v: Value = client()
        .get("https://api.github.com/repos/u88-1/---/releases/latest")
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "current": app.package_info().version.to_string(),
        "latest": v["tag_name"],
        "url": v["html_url"]
    }))
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://github.com/u88-1/")
        || url.starts_with("https://github.com/ggml-org/llama.cpp/")
        || url.starts_with("https://huggingface.co/")) {
        return Err("כתובת לא מורשית".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url.as_str()])
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn read_document(path: String) -> Result<String, String> {
    let p = Path::new(&path);
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "docx" => docx_text(p),
        "txt" | "md" => fs::read_to_string(p).map_err(|e| e.to_string()),
        _ => Err("סוג קובץ לא נתמך. יש להשתמש ב-docx או txt (קובץ doc ישן יש לשמור קודם כ-docx)".into()),
    }
}

#[tauri::command]
fn save_text(path: String, content: String) -> Result<(), String> {
    fs::write(path, content).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_docx(path: String, content: String) -> Result<(), String> {
    use zip::write::SimpleFileOptions;
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let mut body = String::new();
    for line in content.lines() {
        if line.trim().is_empty() {
            body.push_str("<w:p/>");
        } else {
            body.push_str(&format!(
                "<w:p><w:pPr><w:bidi/></w:pPr><w:r><w:rPr><w:rFonts w:ascii=\"Arial\" w:hAnsi=\"Arial\" w:cs=\"Arial\"/><w:rtl/><w:sz w:val=\"26\"/><w:szCs w:val=\"26\"/></w:rPr><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>",
                esc(line)
            ));
        }
    }
    let doc = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body>{body}</w:body></w:document>"
    );
    let ct = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"#;
    let rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#;

    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut z = zip::ZipWriter::new(file);
    let o = SimpleFileOptions::default();
    for (name, data) in [
        ("[Content_Types].xml", ct.to_string()),
        ("_rels/.rels", rels.to_string()),
        ("word/document.xml", doc),
    ] {
        z.start_file(name, o).map_err(|e| e.to_string())?;
        z.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
    }
    z.finish().map_err(|e| e.to_string())?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            get_status,
            search_models,
            list_repo_files,
            download_model,
            cancel_download,
            delete_model,
            install_engine,
            start_server,
            stop_server,
            chat,
            import_engine_zip,
            import_model_file,
            cancel_chat,
            check_update,
            open_url,
            read_document,
            save_text,
            save_docx
        ])
        .build(tauri::generate_context!())
        .expect("שגיאה בבניית היישום")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                let st = app.state::<AppState>();
                kill_server(&st);
            }
        });
}
