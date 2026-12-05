#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod runtime_setup;
mod extras;
mod browser_setup;

use rand::{rngs::OsRng, RngCore};
use serde::Serialize;
use serde_json::Value;
use std::{
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::Duration,
};
use tauri::{path::BaseDirectory, Manager, State};

const API_HOST: &str = "127.0.0.1";
const API_PORT: u16 = 8765;

#[derive(Default)]
struct AgentState {
    child: Mutex<Option<Child>>,
    token: Mutex<Option<String>>,
    ai_child: Mutex<Option<Child>>,
    closing: std::sync::atomic::AtomicBool,
}


fn terminate_owned_child(child: &mut Child) {
    // Keep the Child handle alive while addressing this exact owned PID.
    #[cfg(windows)]
    if matches!(child.try_wait(), Ok(None)) {
        use std::os::windows::process::CommandExt;
        let taskkill = PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()))
            .join("System32").join("taskkill.exe");
        let _ = Command::new(taskkill).args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(0x08000000).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

impl AgentState {
    fn shutdown(&self) {
        self.closing.store(true, std::sync::atomic::Ordering::SeqCst);
        for slot in [&self.ai_child, &self.child] {
            let mut guard = slot.lock().unwrap_or_else(|error| error.into_inner());
            if let Some(mut child) = guard.take() { terminate_owned_child(&mut child); }
        }
        *self.token.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
}

impl Drop for AgentState {
    fn drop(&mut self) {
        if let Ok(slot) = self.ai_child.get_mut() {
            if let Some(mut child) = slot.take() {
                terminate_owned_child(&mut child);
            }
        }
        if let Ok(child_slot) = self.child.get_mut() {
            if let Some(mut child) = child_slot.take() {
                terminate_owned_child(&mut child);
            }
        }
    }
}

#[derive(Serialize)]
struct Dashboard {
    running: bool,
    resources: Value,
    tasks: Vec<Value>,
    events: Vec<Value>,
    browser_tabs: Vec<Value>,
    browser_audit: Value,
    browser_audit_job: Value,
    permissions: Vec<Value>,
}

fn api_get(token: &str, path: &str) -> Result<Value, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .map_err(|error| format!("Не удалось создать HTTP-клиент: {error}"))?
        .get(format!("http://{API_HOST}:{API_PORT}{path}"))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .map_err(|error| format!("Локальный агент недоступен: {error}"))?
        .error_for_status()
        .map_err(|error| format!("Ошибка локального API: {error}"))?
        .json::<Value>()
        .map_err(|error| format!("Некорректный ответ локального API: {error}"))
}

fn api_post_json(token: &str, path: &str, payload: Value, timeout: Duration) -> Result<Value, String> {
    let response = reqwest::blocking::Client::builder()
        .timeout(timeout)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Не удалось создать HTTP-клиент".to_string())?
        .post(format!("http://{API_HOST}:{API_PORT}{path}"))
        .header("Authorization", format!("Bearer {token}"))
        .json(&payload)
        .send()
        .map_err(|_| "Локальный агент недоступен. Результат не подтверждён".to_string())?;
    let status = response.status();
    let body = response.json::<Value>().map_err(|_| "Некорректный ответ локального API".to_string())?;
    if !status.is_success() {
        let code = body.get("error").and_then(Value::as_str).unwrap_or("google_sheets_request_failed");
        return Err(match code {
            "windows_credential_store_unavailable" => "Хранилище секретов Windows недоступно. Токены не будут сохранены в обычных файлах.".to_string(),
            "invalid_google_oauth_client_id" => "Проверьте формат Google OAuth Desktop Client ID.".to_string(),
            "google_sheets_not_connected" => "Сначала подключите Google Sheets.".to_string(),
            "google_reauthorization_required" => "[google_reauthorization_required] Доступ Google истёк или был отозван. Подключите Google Sheets заново.".to_string(),
            "google_api_disabled" => "[google_api_disabled] В проекте Google Cloud, из которого взят Client ID, не включён Google Sheets API. Откройте console.cloud.google.com → «API и сервисы» → «Библиотека» → Google Sheets API → «Включить», подождите пару минут и повторите.".to_string(),
            "google_no_access" => "[google_no_access] У подключённого аккаунта Google нет доступа к этой таблице. Подключите Google тем аккаунтом, которым таблица открывается в браузере, или попросите владельца выдать доступ.".to_string(),
            "google_sheet_not_found" => "[google_sheet_not_found] Таблица не найдена. Передайте вкладку инвентаризации заново через расширение.".to_string(),
            "google_rate_limited" => "[google_rate_limited] Google временно ограничил число запросов. Подождите минуту и продолжите проверку.".to_string(),
            "google_network_unavailable" => "[google_network_unavailable] Нет связи с Google. Проверьте интернет, прокси или VPN.".to_string(),
            "google_request_failed" => "[google_request_failed] Google вернул ошибку. Повторите позже; если не проходит — переподключите Google Sheets.".to_string(),
            "invalid_spreadsheet_id" => "Некорректный ID таблицы Google Sheets.".to_string(),
            "invalid_spreadsheet_range" => "Проверьте диапазон ячеек (например, Orders!A1:Z100).".to_string(),
            "browser_audit_already_active" => "Проверка уже ожидает запуска или выполняется.".to_string(),
            "inventa_batch_complete" => "[inventa_batch_complete] Заказов для проверки не осталось. Уже пройденные позиции и строки со статусом «Найден» пропускаются.".to_string(),
            "no_safe_audit_candidates" | "no_unambiguous_order_with_cargo_and_date" => "Не найдены заказы с однозначным грузоместом. Проверьте выбранный лист и заголовки таблицы.".to_string(),
            "sheet_date_not_verified" => "[sheet_date_not_verified] День и месяц взяты из названия листа, но год не определён по его данным.".to_string(),
            "inventa_writeback_select_sheet" => "Выберите конкретный лист ИНВенты для записи отметок.".to_string(),
            "inventa_writeback_ambiguous_columns_status" => "В рабочем блоке несколько колонок «Статус». Проверьте заголовки выбранного листа.".to_string(),
            "inventa_writeback_ambiguous_columns_partner" => "В рабочем блоке несколько равнозначных колонок грузоместа. Проверьте заголовки выбранного листа.".to_string(),
            "inventa_writeback_ambiguous_columns_order_id" => "В рабочем блоке несколько равнозначных колонок ID заказа. Проверьте заголовки выбранного листа.".to_string(),
            "inventa_writeback_ambiguous_columns" => "Не удалось однозначно определить рабочие колонки ИНВенты.".to_string(),
            "invalid_inventory_date" => "Выберите корректную дату инвентаризации.".to_string(),
            "inventa_batch_cursor_changed" => "Позиция очереди изменилась. Повторите запрос после обновления состояния.".to_string(),
            "audit_job_unavailable" => "Очередь проверки браузера временно недоступна.".to_string(),
            _ => format!("Google Sheets: {code}"),
        });
    }
    Ok(body)
}

fn agent_directory() -> Result<PathBuf, String> {
    if let Ok(path) = std::env::var("MALENIA_AGENT_DIR") {
        return Ok(PathBuf::from(path));
    }
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../agent");
    if path.exists() {
        Ok(path)
    } else {
        Err("Не найдена папка Python-агента. Укажи MALENIA_AGENT_DIR.".to_string())
    }
}

#[tauri::command]
fn start_agent(app: tauri::AppHandle, state: State<'_, AgentState>) -> Result<String, String> {
    let mut child_guard = state.child.lock().map_err(|_| "Ошибка состояния агента".to_string())?;
    if state.closing.load(std::sync::atomic::Ordering::SeqCst) { return Err("Приложение закрывается".into()); }
    if let Some(child) = child_guard.as_mut() {
        if child.try_wait().map_err(|error| error.to_string())?.is_none() {
            return Ok("Агент уже запущен".to_string());
        }
        *child_guard = None;
    }

    if std::net::TcpStream::connect((API_HOST, API_PORT)).is_ok() {
        return Err("Порт 8765 занят другим процессом. Если Malenia уже открыта, перейди в её окно. Иначе останови свой отдельно запущенный агент; чужие процессы не завершаются автоматически.".to_string());
    }

    let mut random = [0_u8; 32];
    OsRng.fill_bytes(&mut random);
    let token = random.iter().map(|byte| format!("{byte:02x}")).collect::<String>();

    let packaged_agent = app
        .path()
        .resolve("resources/malenia-agent/malenia-agent.exe", BaseDirectory::Resource)
        .ok()
        .filter(|path| path.is_file());

    let mut command = if let Some(agent_path) = packaged_agent {
        Command::new(agent_path)
    } else {
        #[cfg(debug_assertions)]
        {
            let agent_dir = agent_directory()?;
            let python = std::env::var("MALENIA_PYTHON")
                .unwrap_or_else(|_| "python".to_string());
            let mut command = Command::new(python);
            command
                .arg("-m")
                .arg("malenia")
                .env("PYTHONPATH", &agent_dir)
                .current_dir(&agent_dir);
            command
        }
        #[cfg(not(debug_assertions))]
        {
            return Err(
                "Не найден встроенный Malenia Agent. Переустанови приложение.".to_string()
            );
        }
    };

    command
        .arg("--host")
        .arg(API_HOST)
        .arg("--port")
        .arg(API_PORT.to_string())
        .env("PYTHONUNBUFFERED", "1")
        .env("MALENIA_API_TOKEN", &token)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }

    let child = command
        .spawn()
        .map_err(|error| format!("Не удалось запустить Python Agent. Проверь Python 3.11+ и PATH: {error}"))?;

    *child_guard = Some(child);
    drop(child_guard);

    for _ in 0..30 {
        thread::sleep(Duration::from_millis(200));
        {
            let mut guard = state.child.lock().map_err(|_| "Ошибка состояния агента".to_string())?;
            if let Some(child) = guard.as_mut() {
                if child.try_wait().map_err(|error| error.to_string())?.is_some() {
                    *guard = None;
                    return Err("Malenia Agent завершился при запуске. Проверь порт 8765 и установку приложения.".to_string());
                }
            }
        }
        let ready = reqwest::blocking::Client::new()
            .get(format!("http://{API_HOST}:{API_PORT}/v1/resources"))
            .header("Authorization", format!("Bearer {token}"))
            .timeout(Duration::from_millis(500))
            .send()
            .map(|response| response.status().is_success())
            .unwrap_or(false);
        if ready {
            let compatible = api_get(&token, "/v1/runtime").map(|runtime| {
                runtime.get("release").and_then(Value::as_str) == Some(env!("CARGO_PKG_VERSION"))
                    && runtime.get("protocol").and_then(Value::as_u64) == Some(1)
                    && runtime.get("capabilities").and_then(Value::as_array)
                        .map(|items| ["task_idempotency", "explicit_knowledge", "knowledge_only", "public_search", "google_sheets_editor_approval"].iter().all(|cap| items.iter().any(|item| item.as_str() == Some(*cap))))
                        .unwrap_or(false)
            }).unwrap_or(false);
            if !compatible {
                if let Ok(mut guard) = state.child.lock() {
                    if let Some(mut child) = guard.take() { terminate_owned_child(&mut child); }
                }
                return Err("Обнаружены файлы агента другой версии. Закройте Малению и повторите установку обновления".to_string());
            }
            *state.token.lock().map_err(|_| "Ошибка состояния токена".to_string())? = Some(token);
            return Ok("Локальный агент запущен".to_string());
        }
    }

    if let Ok(mut guard) = state.child.lock() {
        if let Some(mut child) = guard.take() {
            terminate_owned_child(&mut child);
        }
    }
    Err("Агент не ответил за 6 секунд. Проверь Python и порт 8765.".to_string())
}

#[tauri::command]
fn stop_agent(state: State<'_, AgentState>) -> Result<String, String> {
    let mut child_guard = state.child.lock().map_err(|_| "Ошибка состояния агента".to_string())?;
    if let Some(mut child) = child_guard.take() {
        terminate_owned_child(&mut child);
    }
    *state.token.lock().map_err(|_| "Ошибка состояния токена".to_string())? = None;
    Ok("Локальный агент остановлен".to_string())
}

#[tauri::command]
fn get_dashboard(state: State<'_, AgentState>) -> Result<Dashboard, String> {
    let token = state.token.lock().map_err(|_| "Ошибка состояния токена".to_string())?
        .clone().ok_or_else(|| "Агент не запущен".to_string())?;

    let resources = api_get(&token, "/v1/resources")?.get("resources").cloned().unwrap_or(Value::Null);
    let tasks = api_get(&token, "/v1/tasks?limit=30")?.get("tasks").and_then(Value::as_array).cloned().unwrap_or_default();
    let events = api_get(&token, "/v1/events?limit=30")?.get("events").and_then(Value::as_array).cloned().unwrap_or_default();
    let browser_tabs = api_get(&token, "/v1/browser/tabs?limit=20")?.get("tabs").and_then(Value::as_array).cloned().unwrap_or_default();

    let permissions = api_get(&token, "/v1/permissions")?.get("permissions").and_then(Value::as_array).cloned().unwrap_or_default();
    let browser_audit = api_get(&token, "/v1/browser/audit-summary")?
        .get("audit").cloned().unwrap_or(Value::Null);

    let browser_audit_job = current_browser_audit_job(&token)?;
    Ok(Dashboard { running: true, resources, tasks, events, browser_tabs, browser_audit, browser_audit_job, permissions })
}

fn current_browser_audit_job(token: &str) -> Result<Value, String> {
    Ok(api_get(token, "/v1/browser/audit-job")?.get("job").cloned().unwrap_or(Value::Null))
}

/// Poll only the current job without loading the rest of the dashboard.
#[tauri::command]
async fn get_browser_audit_job(state: State<'_, AgentState>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Ошибка состояния токена".to_string())?
        .clone().ok_or_else(|| "Агент не запущен".to_string())?;
    tauri::async_runtime::spawn_blocking(move || current_browser_audit_job(&token))
        .await.map_err(|_| "Не удалось получить состояние задачи".to_string())?
}

#[tauri::command]
fn cancel_browser_audit(state: State<'_, AgentState>, job_id: Option<String>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    api_post_json(&token, "/v1/browser/audit-cancel", job_id.map(|id| serde_json::json!({"job_id":id})).unwrap_or_else(|| serde_json::json!({})), Duration::from_secs(10))
}

#[tauri::command]
fn request_browser_audit(state: State<'_, AgentState>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите локального агента".to_string())?;
    api_post_json(&token, "/v1/browser/audit-request", serde_json::json!({}),
        Duration::from_secs(5))
}

#[tauri::command]
fn remove_shared_browser_tab(state: State<'_, AgentState>, tab_id: String) -> Result<Value, String> {
    // Never allow user-provided path segments to alter the local API endpoint.
    let valid_id = tab_id.len() == 36 && tab_id.chars().enumerate().all(|(index, ch)| {
        if matches!(index, 8 | 13 | 18 | 23) { ch == '-' } else { ch.is_ascii_hexdigit() }
    });
    if !valid_id { return Err("Некорректный идентификатор вкладки".to_string()); }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите локального агента".to_string())?;
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(5))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Не удалось создать HTTP-клиент".to_string())?
        .delete(format!("http://{API_HOST}:{API_PORT}/v1/browser/tabs/{tab_id}"))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .map_err(|_| "Локальный агент недоступен".to_string())?
        .error_for_status()
        .map_err(|error| format!("Не удалось убрать вкладку из Малении: {error}"))?
        .json::<Value>()
        .map_err(|_| "Некорректный ответ локального агента".to_string())
}

#[tauri::command]
fn create_task(state: State<'_, AgentState>, title: String, description: String, request_id: Option<String>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Ошибка состояния токена".to_string())?
        .clone().ok_or_else(|| "Сначала запусти агента".to_string())?;
    if title.trim().is_empty() || title.chars().count() > 200 {
        return Err("Название задачи должно содержать от 1 до 200 символов".to_string());
    }
    if description.chars().count() > 2000 {
        return Err("Описание не должно превышать 2000 символов".to_string());
    }

    reqwest::blocking::Client::new()
        .post(format!("http://{API_HOST}:{API_PORT}/v1/tasks"))
        .header("Authorization", format!("Bearer {token}"))
        .json(&serde_json::json!({"title": title.trim(), "description": description, "request_id": request_id}))
        .timeout(Duration::from_secs(3))
        .send().map_err(|error| error.to_string())?
        .error_for_status().map_err(|error| error.to_string())?
        .json::<Value>().map_err(|error| error.to_string())
}

#[tauri::command]
fn cancel_task(state: State<'_, AgentState>, task_id: String) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Ошибка состояния токена".to_string())?
        .clone().ok_or_else(|| "Агент не запущен".to_string())?;
    let valid_uuid_shape = task_id.len() == 36 && task_id.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-');
    if !valid_uuid_shape {
        return Err("Некорректный идентификатор задачи".to_string());
    }

    reqwest::blocking::Client::new()
        .post(format!("http://{API_HOST}:{API_PORT}/v1/tasks/{task_id}/cancel"))
        .header("Authorization", format!("Bearer {token}"))
        .timeout(Duration::from_secs(3))
        .send().map_err(|error| error.to_string())?
        .error_for_status().map_err(|error| error.to_string())?
        .json::<Value>().map_err(|error| error.to_string())
}

#[tauri::command]
fn decide_permission(
    state: State<'_, AgentState>, permission_id: String, binding: String, decision: String,
) -> Result<Value, String> {
    if permission_id.len() != 36
        || !permission_id.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-')
        || binding.len() != 64
        || !binding.chars().all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch))
        || !matches!(decision.as_str(), "allow" | "deny" | "revoke")
    {
        return Err("Некорректное решение по разрешению".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Агент не запущен".to_string())?;
    let response = reqwest::blocking::Client::new()
        .post(format!("http://{API_HOST}:{API_PORT}/v1/permissions/{permission_id}/decision"))
        .header("Authorization", format!("Bearer {token}"))
        .json(&serde_json::json!({"binding": binding, "decision": decision}))
        .timeout(Duration::from_secs(3))
        .send().map_err(|_| "Доставка решения не подтверждена. Обновите список перед новой попыткой".to_string())?;
    if response.status() == reqwest::StatusCode::CONFLICT {
        return Err("Разрешение истекло, изменилось или уже обработано. Обновите список".to_string());
    }
    response.error_for_status().map_err(|_| "Решение по разрешению отклонено".to_string())?
        .json::<Value>().map_err(|_| "Некорректный ответ на решение по разрешению".to_string())
}

fn ollama_ready() -> bool {
    reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(2)).build()
        .ok().and_then(|client| client.get("http://127.0.0.1:11434/api/version").send().ok())
        .filter(|response| response.status().is_success())
        .and_then(|response| response.json::<Value>().ok())
        .and_then(|value| value.get("version").and_then(Value::as_str).map(|_| ()))
        .is_some()
}

#[tauri::command]
fn get_setup_status() -> String { runtime_setup::status() }

/// Ollama executable that is already on disk: a system install or ours.
fn installed_engine() -> Option<PathBuf> {
    let base = PathBuf::from(std::env::var("LOCALAPPDATA").ok()?);
    let standard = base.join("Programs/Ollama/ollama.exe");
    if standard.is_file() { return Some(standard); }
    let ours = base.join("Malenia").join("ollama-0.40.16").join("ollama.exe");
    ours.is_file().then_some(ours)
}

/// State of the local engine for the settings screen (no side effects).
#[tauri::command]
fn local_ai_engine() -> Value {
    serde_json::json!({"installed": installed_engine().is_some(), "running": ollama_ready(),
        "installing": runtime_setup::installing(), "status": runtime_setup::status()})
}

#[tauri::command]
async fn start_local_ai(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || start_local_ai_impl(&app.state::<AgentState>()))
        .await.map_err(|_| "Ошибка подготовки движка".to_string())?
}

fn start_local_ai_impl(state: &AgentState) -> Result<String, String> {
    let mut slot = state.ai_child.lock().map_err(|_| "Состояние ИИ недоступно".to_string())?;
    if ollama_ready() { return Ok("Ollama уже работает".to_string()); }
    if std::net::TcpStream::connect(("127.0.0.1", 11434)).is_ok() {
        return Err("Порт модели занят другим процессом".to_string());
    }
    let root = PathBuf::from(std::env::var("LOCALAPPDATA").map_err(|_| "LOCALAPPDATA недоступна".to_string())?).join("Malenia");
    let executable = match installed_engine() { Some(path) => path, None => runtime_setup::ensure(&root)? };
    if let Some(mut old) = slot.take() { terminate_owned_child(&mut old); }
    let mut command = Command::new(executable);
    command.arg("serve")
        .env("OLLAMA_HOST", "127.0.0.1:11434").env("OLLAMA_MODELS", root.join("models"))
        .env("OLLAMA_NO_CLOUD", "1").env("OLLAMA_NUM_PARALLEL", "1")
        .env("OLLAMA_MAX_LOADED_MODELS", "1").env("OLLAMA_CONTEXT_LENGTH", "8192")
        .env("OLLAMA_KEEP_ALIVE", "5m")
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
    let mut child = command.spawn().map_err(|_| "Не удалось запустить Ollama".to_string())?;
    // The first start after installation can take a while (GPU libraries).
    for _ in 0..240 {
        thread::sleep(Duration::from_millis(250));
        if child.try_wait().map_err(|_| "Не удалось проверить Ollama".to_string())?.is_some() { break; }
        if ollama_ready() { *slot = Some(child); return Ok("Локальная модель готова к подключению".to_string()); }
    }
    terminate_owned_child(&mut child);
    Err("Ollama не запустился".to_string())
}

#[tauri::command]
fn get_ai_status(state: State<'_, AgentState>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    api_get(&token, "/v1/ai/status")
}

fn valid_agent_path(path: &str) -> bool {
    const PREFIXES: [&str; 3] = ["/v1/assistant", "/v1/ai/", "/v1/server"];
    path.len() <= 200 && !path.contains("..")
        && PREFIXES.iter().any(|prefix| path.starts_with(prefix))
        && path.chars().all(|c| c.is_ascii_alphanumeric() || "/-_?=&.".contains(c))
}

/// Generic bridge for the assistant UI. Only assistant/AI/server routes of the
/// local agent are reachable; the token never leaves the Rust process.
#[tauri::command]
async fn agent_api(state: State<'_, AgentState>, method: String, path: String, body: Option<Value>) -> Result<Value, String> {
    if !valid_agent_path(&path) { return Err("Некорректный адрес запроса".to_string()); }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Маления ещё запускается. Подождите пару секунд".to_string())?;
    let timeout = if path.ends_with("/chat") { 300 } else { 30 };
    tauri::async_runtime::spawn_blocking(move || {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(timeout)).no_proxy()
            .redirect(reqwest::redirect::Policy::none()).build()
            .map_err(|_| "Не удалось создать HTTP-клиент".to_string())?;
        let url = format!("http://{API_HOST}:{API_PORT}{path}");
        let request = match method.as_str() {
            "GET" => client.get(url),
            "POST" => client.post(url).json(&body.unwrap_or_else(|| serde_json::json!({}))),
            "DELETE" => client.delete(url),
            _ => return Err("Некорректный метод".to_string()),
        };
        let response = request.header("Authorization", format!("Bearer {token}")).send()
            .map_err(|_| "Маления не ответила. Проверьте, что приложение запущено".to_string())?;
        let status = response.status();
        let value = response.json::<Value>().map_err(|_| "Некорректный ответ агента".to_string())?;
        if !status.is_success() {
            let message = value.get("message").and_then(Value::as_str).filter(|text| !text.is_empty())
                .or_else(|| value.get("error").and_then(Value::as_str)).unwrap_or("Ошибка запроса");
            return Err(message.to_string());
        }
        Ok(value)
    }).await.map_err(|_| "Ошибка обработки запроса".to_string())?
}

#[tauri::command]
async fn chat_ai(state: State<'_, AgentState>, model: String, messages: Value, use_knowledge: Option<bool>, knowledge_only: Option<bool>, use_web: Option<bool>, reasoning_mode: Option<String>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let response = reqwest::blocking::Client::new()
            .post(format!("http://{API_HOST}:{API_PORT}/v1/ai/chat"))
            .header("Authorization", format!("Bearer {token}"))
            .json(&serde_json::json!({"model": model, "messages": messages, "use_knowledge": use_knowledge.unwrap_or(true), "knowledge_only": knowledge_only.unwrap_or(false), "use_web": use_web.unwrap_or(false), "reasoning_mode": reasoning_mode.unwrap_or_else(|| "fast".to_string())}))
            .timeout(Duration::from_secs(120))
            .send().map_err(|_| "Модель не ответила. Запрос не повторён автоматически".to_string())?;
        let status = response.status();
        let body = response.json::<Value>().map_err(|_| "Некорректный ответ агента".to_string())?;
        if !status.is_success() {
            if body.get("error").and_then(Value::as_str) == Some("knowledge_answer_unverified") {
                return Err("Модель не смогла подтвердить ссылки на источники. Ответ не показан. Уточните вопрос или проверьте найденные фрагменты".to_string());
            }
            if body.get("error").and_then(Value::as_str).map(|e| e.starts_with("web_")).unwrap_or(false) {
                return Err("Интернет-поиск недоступен или вернул некорректные данные. Проверьте подключение и повторите запрос".into());
            }
            return Err(format!("Ошибка модели: {}", body.get("error").and_then(Value::as_str).unwrap_or("unavailable")));
        }
        Ok(body)
    }).await.map_err(|_| "Ошибка обработки запроса модели".to_string())?
}

fn sherlock_memory_gb(model: &str) -> Option<u64> {
    match model {
        "qwen2.5:0.5b" => Some(1),
        "qwen3:4b" => Some(5),
        "qwen3:8b" => Some(8),
        "qwen3:14b" => Some(14),
        _ => None,
    }
}

#[tauri::command]
async fn install_sherlock(model: String) -> Result<String, String> {
    let required = sherlock_memory_gb(&model).ok_or_else(|| "Неизвестный вариант Шерлока".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        // Download only on an explicit click; never silently load the model.
        #[cfg(windows)]
        {
            #[repr(C)]
            struct MemoryStatus { length: u32, load: u32, total: u64, available: u64,
                page: u64, available_page: u64, virtual_total: u64, virtual_available: u64, extended: u64 }
            #[link(name="kernel32")]
            extern "system" { fn GlobalMemoryStatusEx(status: *mut MemoryStatus) -> i32; }
            let mut memory = MemoryStatus { length: std::mem::size_of::<MemoryStatus>() as u32,
                load:0,total:0,available:0,page:0,available_page:0,virtual_total:0,virtual_available:0,extended:0 };
            if unsafe { GlobalMemoryStatusEx(&mut memory) } == 0 || memory.available < required * 1024 * 1024 * 1024 {
                return Err(format!("Для выбранной версии освободите минимум {required} ГБ оперативной памяти. Загрузка не начата"));
            }
        }
        let response = reqwest::blocking::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?
            .post("http://127.0.0.1:11434/api/pull")
            .json(&serde_json::json!({"model": model, "stream": false}))
            .timeout(Duration::from_secs(1800)).send()
            .map_err(|_| "Загрузка не подтверждена. Проверьте подключение и список установленных вариантов".to_string())?;
        let ok = response.status().is_success();
        let body = response.json::<Value>().map_err(|_| "Не удалось проверить загрузку Шерлока".to_string())?;
        if !ok || body.get("status").and_then(Value::as_str) != Some("success") {
            return Err("Не удалось скачать Шерлока. Проверьте интернет, свободное место и локальный движок".to_string());
        }
        Ok("Шерлок установлен".to_string())
    }).await.map_err(|_| "Ошибка установки Шерлока".to_string())?
}

#[tauri::command]
async fn preview_order_batch(
    state: State<'_, AgentState>, rows: Vec<Value>,
) -> Result<Value, String> {
    if rows.is_empty() || rows.len() > 100 {
        return Err("Пакет должен содержать от 1 до 100 строк".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/orders/batch-preview",
            serde_json::json!({"rows": rows}),
            Duration::from_secs(15))
    }).await.map_err(|_| "Не удалось выполнить пакетную проверку".to_string())?
}

#[tauri::command]
async fn preview_order(
    state: State<'_, AgentState>, order: Value, datalens_scans: Vec<Value>,
    asgard_record: Option<Value>,
) -> Result<Value, String> {
    if datalens_scans.len() > 100 {
        return Err("Допускается не более 100 записей сканов".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/orders/preview",
            serde_json::json!({"order": order, "datalens_scans": datalens_scans, "asgard_record": asgard_record}),
            Duration::from_secs(10))
    }).await.map_err(|_| "Не удалось проверить заказ".to_string())?
}

#[tauri::command]
fn get_google_sheets_status(state: State<'_, AgentState>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    api_get(&token, "/v1/integrations/google-sheets/status")
}

#[tauri::command]
async fn connect_google_sheets(
    app: tauri::AppHandle, state: State<'_, AgentState>, client_id: String,
    client_secret: Option<String>,
) -> Result<String, String> {
    if client_id.trim().len() < 20 || client_id.len() > 300 || client_id.chars().any(|c| c.is_control()) {
        return Err("Укажите Google OAuth Desktop Client ID из Google Cloud Console".to_string());
    }
    if client_secret.as_ref().is_some_and(|secret| secret.len() > 512 || secret.chars().any(|c| c.is_control())) {
        return Err("Некорректный необязательный Client Secret".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    let body = tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/integrations/google-sheets/connect",
            serde_json::json!({"client_id": client_id, "client_secret": client_secret}), Duration::from_secs(10))
    }).await.map_err(|_| "Ошибка запуска подключения Google Sheets".to_string())??;
    let url = body.get("authorization_url").and_then(Value::as_str)
        .ok_or_else(|| "Google OAuth не вернул ссылку авторизации".to_string())?;
    let parsed = reqwest::Url::parse(url).map_err(|_| "Некорректная ссылка Google OAuth".to_string())?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("accounts.google.com")
        || parsed.path() != "/o/oauth2/v2/auth" || parsed.username() != "" || parsed.password().is_some()
        || parsed.port().is_some() || url.len() > 4096 {
        return Err("Отклонена небезопасная ссылка авторизации".to_string());
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_url(parsed.as_str(), None::<&str>)
        .map_err(|_| "Не удалось открыть системный браузер для Google OAuth".to_string())?;
    Ok("Открыл системный браузер. Подтвердите доступ к чтению и редактированию Google Sheets и вернитесь в Malenia.".to_string())
}

#[tauri::command]
async fn analyze_active_inventa(state: State<'_, AgentState>, spreadsheet_url: String, inventory_year: Option<u16>) -> Result<Value, String> {
    if spreadsheet_url.len() > 2048 || !spreadsheet_url.starts_with("https://docs.google.com/spreadsheets/d/") {
        return Err("Отклонена ссылка: выберите таблицу Google Sheets.".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut payload = serde_json::json!({"spreadsheet_url": spreadsheet_url});
        if let Some(year) = inventory_year {
            payload["inventory_year"] = serde_json::json!(year);
        }
        api_post_json(&token, "/v1/integrations/google-sheets/analyze-active", payload, Duration::from_secs(60))
    }).await.map_err(|_| "Не удалось проанализировать ИНВенту".to_string())?
}

#[tauri::command]
async fn preview_inventory_lookup(state: State<'_, AgentState>, spreadsheet_url: String, search_url: String,
    tracker_url: String, after_row: u32, inventory_year: Option<u16>, write_product: bool) -> Result<Value, String> {
    if spreadsheet_url.len() > 2048 || !spreadsheet_url.starts_with("https://docs.google.com/spreadsheets/d/")
        || search_url.len() > 500 || tracker_url.len() > 500 || after_row > 10_001 {
        return Err("invalid_inventory_lookup".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/integrations/google-sheets/preview-inventory-lookup",
            serde_json::json!({"spreadsheet_url": spreadsheet_url, "search_url": search_url,
                "tracker_url": tracker_url, "after_row": after_row, "inventory_year": inventory_year, "write_product": write_product}),
            Duration::from_secs(215))
    }).await.map_err(|_| "Не удалось выполнить проверку заказа".to_string())?
}

#[tauri::command]
async fn check_first_inventa_order(state: State<'_, AgentState>, spreadsheet_url: String) -> Result<Value, String> {
    if spreadsheet_url.len() > 2048 || !spreadsheet_url.starts_with("https://docs.google.com/spreadsheets/d/") {
        return Err("Отклонена ссылка: выберите таблицу Google Sheets.".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/integrations/google-sheets/check-first-order",
            serde_json::json!({"spreadsheet_url": spreadsheet_url}), Duration::from_secs(60))
    }).await.map_err(|_| "Не удалось создать проверку первого заказа".to_string())?
}

#[tauri::command]
async fn check_inventa_order_batch(state: State<'_, AgentState>, spreadsheet_url: String, inventory_date: Option<String>) -> Result<Value, String> {
    if spreadsheet_url.len() > 2048 || !spreadsheet_url.starts_with("https://docs.google.com/spreadsheets/d/") {
        return Err("Отклонена ссылка: выберите таблицу Google Sheets.".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/integrations/google-sheets/check-order-batch",
            serde_json::json!({"spreadsheet_url": spreadsheet_url,"inventory_date":inventory_date,"mark_found":true}), Duration::from_secs(60))
    }).await.map_err(|_| "Не удалось создать пакетную проверку заказов".to_string())?
}

#[tauri::command]
async fn reset_inventa_order_batch(state: State<'_, AgentState>, spreadsheet_url: String) -> Result<Value, String> {
    if spreadsheet_url.len() > 2048 || !spreadsheet_url.starts_with("https://docs.google.com/spreadsheets/d/") {
        return Err("Отклонена ссылка: выберите таблицу Google Sheets.".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/integrations/google-sheets/reset-order-batch",
            serde_json::json!({"spreadsheet_url": spreadsheet_url}), Duration::from_secs(60))
    }).await.map_err(|_| "Не удалось сбросить позицию пакетной проверки".to_string())?
}

#[tauri::command]
async fn read_google_sheet(
    state: State<'_, AgentState>, spreadsheet_id: String, range: String,
) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/integrations/google-sheets/read",
            serde_json::json!({"spreadsheet_id": spreadsheet_id, "range": range}),
            Duration::from_secs(30))
    }).await.map_err(|_| "Ошибка чтения Google Sheets".to_string())?
}

#[tauri::command]
async fn disconnect_google_sheets(state: State<'_, AgentState>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/integrations/google-sheets/disconnect",
            serde_json::json!({}), Duration::from_secs(10))
    }).await.map_err(|_| "Ошибка отключения Google Sheets".to_string())?
}

#[tauri::command]
async fn suggest_skill(state: State<'_, AgentState>, model: String,
    request: String, response: String) -> Result<Value, String> {
    if request.trim().is_empty() || response.trim().is_empty()
        || request.chars().count() > 1500 || response.chars().count() > 1500 {
        return Err("Нужен короткий запрос и ответ без секретов".to_string());
    }
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, "/v1/skills/suggest",
            serde_json::json!({"model":model,"request":request,"response":response}),
            Duration::from_secs(100))
    }).await.map_err(|_| "Не удалось сформировать черновик навыка".to_string())?
}

#[tauri::command]
fn get_skills(state: State<'_, AgentState>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    api_get(&token, "/v1/skills")
}

#[tauri::command]
async fn skill_action(state: State<'_, AgentState>, action: String, payload: Value) -> Result<Value, String> {
    let path = match action.as_str() {
        "draft" => "/v1/skills/draft", "approve" => "/v1/skills/approve",
        "delete" => "/v1/skills/delete", "feedback" => "/v1/skills/feedback",
        _ => return Err("Неизвестное действие с навыками".to_string()),
    };
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        api_post_json(&token, path, payload, Duration::from_secs(10))
    }).await.map_err(|_| "Ошибка обновления навыка".to_string())?
}

#[tauri::command]
fn get_knowledge(state: State<'_, AgentState>) -> Result<Value, String> {
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    api_get(&token, "/v1/knowledge")
}

#[tauri::command]
async fn knowledge_action(state: State<'_, AgentState>, action: String, payload: Value) -> Result<Value, String> {
    let path = match action.as_str() {
        "search" => "/v1/knowledge/search", "save" => "/v1/knowledge", "import" => "/v1/knowledge/import", "delete" => "/v1/knowledge/delete",
        _ => return Err("Неизвестное действие с базой знаний".to_string()),
    };
    let token = state.token.lock().map_err(|_| "Состояние агента недоступно".to_string())?
        .clone().ok_or_else(|| "Сначала запустите агента".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let response = reqwest::blocking::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?
            .post(format!("http://{API_HOST}:{API_PORT}{path}"))
            .header("Authorization", format!("Bearer {token}"))
            .json(&payload).timeout(Duration::from_secs(30)).send()
            .map_err(|_| "Результат не подтверждён. Обновите список перед повтором".to_string())?;
        let status = response.status();
        let body = response.json::<Value>().map_err(|_| "Некорректный ответ агента".to_string())?;
        if !status.is_success() {
            return Err(body.get("error").and_then(Value::as_str).unwrap_or("Ошибка базы знаний").to_string());
        }
        Ok(body)
    }).await.map_err(|_| "Ошибка обработки базы знаний".to_string())?
}

#[tauri::command]
fn open_search_source(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let parsed = reqwest::Url::parse(&url).map_err(|_| "Некорректная ссылка")?;
    let host = parsed.host_str().unwrap_or("").trim_end_matches('.');
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.username().is_empty()
        || parsed.password().is_some() || !matches!(parsed.port(), None | Some(80) | Some(443))
        || !host.contains('.') || host.parse::<std::net::IpAddr>().is_ok()
        || [".local", ".localhost", ".internal", ".test", ".invalid"].iter().any(|s| host.ends_with(s))
        || url.len() > 2000 || url.chars().any(|c| c.is_control()) {
        return Err("Разрешены только публичные веб-ссылки".into());
    }
    app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|_| "Не удалось открыть браузер".into())
}

#[tauri::command]
fn get_browser_bridge_setup(app: tauri::AppHandle) -> Result<Value, String> {
    browser_setup::status(&app)
}

#[tauri::command]
fn open_browser_extension_folder(app: tauri::AppHandle) -> Result<(), String> {
    browser_setup::open_folder(&app)
}

#[tauri::command]
async fn register_browser_bridge(app: tauri::AppHandle, extension_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || browser_setup::register(&app, extension_id.trim()))
        .await.map_err(|_| "Не удалось завершить настройку браузера.".to_string())?
}

fn main() {
    tauri::Builder::default()
        // Activate the original window before a second shell can own another agent.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if argv.iter().any(|arg| arg == extras::QUIT_ARG) {
                extras::quit(app);
                return;
            }
            if !argv.iter().any(|arg| arg == extras::HIDDEN_ARG) {
                extras::show_main(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(extras::autostart_plugin())
        .plugin(extras::shortcut_plugin())
        .manage(AgentState::default())
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if !extras::quitting() {
                        // Keep working in the tray (inventory checks continue).
                        api.prevent_close();
                        extras::hide_to_tray(window.app_handle());
                    }
                }
            }
        })
        .setup(|app| {
            if std::env::args().any(|arg| arg == extras::QUIT_ARG) {
                std::process::exit(0);
            }
            if std::env::args().any(|arg| arg == extras::HIDDEN_ARG) {
                // Started with Windows: stay in the tray.
                if let Some(window) = app.get_webview_window("main") { let _ = window.hide(); }
            }
            let _ = extras::setup(app);
            extras::start_ui_watchdog(app.handle());
            let handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let state = handle.state::<AgentState>();
                let _ = start_agent(handle.clone(), state);
                // Silent, idempotent: fixes "Malenia host not found" in the extension.
                let _ = browser_setup::ensure_registered(&handle);
                // Start the local engine automatically when it is already installed,
                // so local models and server mode work right after launch.
                if installed_engine().is_some() && !ollama_ready() {
                    let _ = start_local_ai_impl(&handle.state::<AgentState>());
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_browser_bridge_setup, open_browser_extension_folder, register_browser_bridge, agent_api, start_agent, stop_agent, get_dashboard, get_browser_audit_job,
            request_browser_audit, cancel_browser_audit, remove_shared_browser_tab, create_task, cancel_task, decide_permission, get_ai_status, chat_ai, start_local_ai, get_setup_status, local_ai_engine, open_search_source, get_knowledge, knowledge_action, get_skills, skill_action, suggest_skill, install_sherlock, get_google_sheets_status, connect_google_sheets, read_google_sheet, analyze_active_inventa, preview_inventory_lookup, check_first_inventa_order, check_inventa_order_batch, reset_inventa_order_batch, disconnect_google_sheets, preview_order, preview_order_batch,
            extras::comfort_status, extras::set_autostart, extras::notify, extras::show_main_window, extras::hide_quick_window, extras::check_update, extras::install_update, extras::ui_alive])
        .build(tauri::generate_context!())
        .expect("error while running Malenia")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &event {
                // Closing the last window must not stop Malenia unless the user chose "Выход".
                if code.is_none() && !extras::quitting() {
                    api.prevent_exit();
                }
            }
            if let tauri::RunEvent::Exit = event {
                app.state::<AgentState>().shutdown();
            }
        });
}

#[cfg(test)]
mod agent_api_tests {
    use super::valid_agent_path;
    #[test]
    fn only_assistant_routes_are_bridged() {
        assert!(valid_agent_path("/v1/assistant/chat"));
        assert!(valid_agent_path("/v1/ai/hardware?refresh=1"));
        assert!(valid_agent_path("/v1/server"));
        assert!(!valid_agent_path("/v1/integrations/google-sheets/edit-approve"));
        assert!(!valid_agent_path("/v1/assistant/../tasks"));
        assert!(!valid_agent_path("/v1/assistant/x y"));
    }
}

#[cfg(test)]
mod model_memory_tests {
    use super::sherlock_memory_gb;
    #[test]
    fn minimal_model_has_its_own_budget_without_weakening_large_model_guards() {
        assert_eq!(sherlock_memory_gb("qwen2.5:0.5b"), Some(1));
        assert_eq!(sherlock_memory_gb("qwen3:4b"), Some(5));
        assert_eq!(sherlock_memory_gb("qwen3:8b"), Some(8));
        assert_eq!(sherlock_memory_gb("qwen3:14b"), Some(14));
        assert_eq!(sherlock_memory_gb("remote/model"), None);
    }
}
