pub mod analysis;
pub mod audio;
pub mod code;
pub mod db;
pub mod deepgram;
pub mod kit;
pub mod live;
pub mod llm;
pub mod notes;
pub mod profile;
pub mod screen;
pub mod secrets;
pub mod session;
pub mod solve;

use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use audio::{AudioApp, Capture, CaptureConfig, Input, Microphone};
use db::{Card, Db, KitRow, Mark, NewSession, Segment, SessionDetail, SessionSummary, UsageTotals};
use deepgram::DeepgramConfig;
use live::{AnalysisSetup, Listeners, LiveConfig, LiveSession};
use llm::{LlmClient, Provider, Slot, Usage};

const DEEPGRAM: &str = "deepgram";

const TRAY_ID: &str = "principal";

struct AppState {
    db: Arc<Db>,
    live: Mutex<Option<LiveSession>>,
    /// Teste de microfone do primeiro uso: só captura e mostra o nível.
    mic_test: Mutex<Option<Capture>>,
    /// Resolver o que está na tela (print + conversa).
    solver: Arc<solve::Solver>,
    /// Perfil e vaga da sessão em andamento, pro pedido de resolução.
    solve_context: Mutex<(String, String)>,
    /// Modo código: o projeto Rust acompanhado agora.
    code: Mutex<Option<code::CodeWatch>>,
}

fn mark_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyM)
}

/// Resolver o que está na tela, como problema novo.
fn solve_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyS)
}

/// Continuar o mesmo problema com um print novo.
fn follow_up_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyD)
}

/// O ícone da bandeja mostra quando o app está ouvindo.
fn set_recording(app: &AppHandle, recording: bool) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tip = if recording {
            "Copiloto · gravando a entrevista"
        } else {
            "Copiloto"
        };
        let _ = tray.set_tooltip(Some(tip));
    }
}

// Os comandos são `async` pra rodarem fora da thread principal: a captura usa COM em
// modo MTA e o `stop` espera as threads terminarem.

// Dispositivos

#[tauri::command]
async fn list_microphones() -> Result<Vec<Microphone>, String> {
    audio::list_microphones()
}

#[tauri::command]
async fn list_audio_apps() -> Result<Vec<AudioApp>, String> {
    audio::list_audio_apps()
}

// Sessão ao vivo

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartRequest {
    mic_id: Option<String>,
    app_pid: Option<u32>,
    replay_file: Option<String>,
    other_side_label: Option<String>,
    save_wav: bool,
    keyterms: Vec<String>,
    /// O perfil de quem está sendo entrevistado.
    profile_id: i64,
    /// A descrição da vaga, colada.
    #[serde(default)]
    job_description: String,
    /// `curta`, `normal` ou `detalhada`.
    #[serde(default)]
    answer_length: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Started {
    session_id: i64,
    wav_dir: Option<String>,
}

#[tauri::command]
async fn start_session(
    app: AppHandle,
    state: State<'_, AppState>,
    request: StartRequest,
) -> Result<Started, String> {
    let previous = state.live.lock().unwrap().take();
    if let Some(previous) = previous {
        previous.stop().await;
    }
    let wav_dir = if request.save_wav {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join("debug-audio");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Some(dir)
    } else {
        None
    };
    let sistema = match (request.replay_file, request.app_pid) {
        (Some(path), _) => Some(Input::File(path.into())),
        // 0 é o "todo o áudio do PC" da tela; nenhum app real tem PID 0.
        (None, Some(0)) => Some(Input::Desktop),
        (None, Some(pid)) => Some(Input::App(pid)),
        (None, None) => None,
    };

    let profile_row = state.db.get_profile(request.profile_id)?;
    let llm = make_llm(&state.db, "live")?;

    let api_key =
        secrets::load(DEEPGRAM)?.ok_or("salve a chave da Deepgram antes de começar")?;
    let mut keyterms: Vec<String> = request
        .keyterms
        .into_iter()
        .filter(|t| !t.trim().is_empty())
        .collect();
    keyterms.extend(profile::parse(&profile_row.markdown).terms);
    keyterms.sort();
    keyterms.dedup();
    let deepgram = Some(DeepgramConfig {
        api_key,
        language: "pt-BR".into(),
        keyterms,
    });

    let record = NewSession {
        other_side: request.other_side_label,
        // O perfil vira o "currículo" da sessão: o parecer confere os pontos dele.
        candidate_name: Some(profile_row.name.clone()),
        candidate_resume: Some(profile_row.markdown.clone()),
        side: Some("candidato".to_string()),
        ..Default::default()
    };
    let profile_text = match profile::length_note(&request.answer_length) {
        Some(note) => format!(
            "{}\n\n## Tamanho das respostas\n{note}\n",
            profile_row.markdown
        ),
        None => profile_row.markdown,
    };
    *state.solve_context.lock().unwrap() =
        (profile_text.clone(), request.job_description.clone());
    let analysis = Some(AnalysisSetup {
        llm,
        profile: profile_text,
        job: request.job_description,
    });

    let emitter = |event: &'static str| {
        let app = app.clone();
        move |payload: serde_json::Value| {
            let _ = app.emit(event, payload);
        }
    };
    let (capture, stt, session, analysis_events) = (
        emitter("captura"),
        emitter("transcricao"),
        emitter("sessao"),
        emitter("analise"),
    );
    let live = LiveSession::start(
        LiveConfig {
            mic: Some(Input::Microphone(request.mic_id)),
            sistema,
            wav_dir: wav_dir.clone(),
            deepgram,
            record,
            analysis,
        },
        state.db.clone(),
        Listeners {
            on_capture: Arc::new(move |e| capture(serde_json::to_value(e).unwrap_or_default())),
            on_stt: Arc::new(move |e| stt(serde_json::to_value(e).unwrap_or_default())),
            on_session: Arc::new(move |e| session(serde_json::to_value(e).unwrap_or_default())),
            on_analysis: Arc::new(move |e| {
                analysis_events(serde_json::to_value(e).unwrap_or_default())
            }),
        },
    )?;
    let session_id = live.session.id;
    *state.live.lock().unwrap() = Some(live);
    set_recording(&app, true);
    Ok(Started {
        session_id,
        wav_dir: wav_dir.map(|d| d.display().to_string()),
    })
}

/// Para a sessão. Volta depois que as últimas falas foram gravadas.
#[tauri::command]
async fn stop_session(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let live = state.live.lock().unwrap().take();
    if let Some(live) = live {
        live.stop().await;
    }
    set_recording(&app, false);
    Ok(())
}

/// Liga ou desliga o teste de áudio (só nível, nada sai do computador). Com `app_pid`,
/// testa também o lado do entrevistador (0 = todo o áudio do PC).
#[tauri::command]
async fn mic_test(
    app: AppHandle,
    state: State<'_, AppState>,
    mic_id: Option<String>,
    app_pid: Option<u32>,
    on: bool,
) -> Result<(), String> {
    let previous = state.mic_test.lock().unwrap().take();
    if let Some(previous) = previous {
        previous.stop();
    }
    if on {
        let capture = Capture::start(
            CaptureConfig {
                mic: Some(Input::Microphone(mic_id)),
                sistema: match app_pid {
                    Some(0) => Some(Input::Desktop),
                    Some(pid) => Some(Input::App(pid)),
                    None => None,
                },
                wav_dir: None,
                started_at: Instant::now(),
            },
            move |event| {
                let _ = app.emit("captura", event);
            },
            |_| {},
        )?;
        *state.mic_test.lock().unwrap() = Some(capture);
    }
    Ok(())
}

/// Preferências simples guardadas no banco (ex.: se o primeiro uso já foi feito).
const FLAGS: &[&str] = &["onboarded"];

#[tauri::command]
async fn get_flag(state: State<'_, AppState>, key: String) -> Result<bool, String> {
    if !FLAGS.contains(&key.as_str()) {
        return Err(format!("preferência desconhecida: {key}"));
    }
    Ok(state.db.get_setting(&key)?.as_deref() == Some("1"))
}

#[tauri::command]
async fn set_flag(state: State<'_, AppState>, key: String, value: bool) -> Result<(), String> {
    if !FLAGS.contains(&key.as_str()) {
        return Err(format!("preferência desconhecida: {key}"));
    }
    state.db.set_setting(&key, if value { "1" } else { "0" })
}

/// Marca o momento atual da sessão. Devolve o instante marcado.
#[tauri::command]
async fn mark_moment(state: State<'_, AppState>, note: Option<String>) -> Result<u64, String> {
    let live = state.live.lock().unwrap();
    let live = live.as_ref().ok_or("nenhuma sessão em andamento")?;
    live.mark(note.as_deref())
}

#[tauri::command]
async fn redo_answer(state: State<'_, AppState>, shorter: bool) -> Result<(), String> {
    let live = state.live.lock().unwrap();
    live.as_ref()
        .ok_or("nenhuma sessão em andamento")?
        .redo_answer(shorter)
}

#[tauri::command]
async fn set_paused(state: State<'_, AppState>, paused: bool) -> Result<(), String> {
    let live = state.live.lock().unwrap();
    live.as_ref()
        .ok_or("nenhuma sessão em andamento")?
        .set_paused(paused)
}

// Modo código

/// Começa a acompanhar o projeto Rust da pasta. Devolve a raiz do workspace achada.
#[tauri::command]
async fn start_code_watch(
    app: AppHandle,
    state: State<'_, AppState>,
    dir: String,
) -> Result<String, String> {
    if let Some(previous) = state.code.lock().unwrap().take() {
        previous.stop();
    }
    let llm = make_llm(&state.db, "live")?;
    let emit: code::Emit = Arc::new(move |event| {
        let _ = app.emit("codigo", event);
    });
    let watch = code::CodeWatch::start(std::path::Path::new(&dir), llm, emit)?;
    let root = watch.root.display().to_string();
    *state.code.lock().unwrap() = Some(watch);
    Ok(root)
}

#[tauri::command]
async fn stop_code_watch(state: State<'_, AppState>) -> Result<(), String> {
    if let Some(watch) = state.code.lock().unwrap().take() {
        watch.stop();
    }
    Ok(())
}

#[tauri::command]
async fn check_code_now(state: State<'_, AppState>) -> Result<(), String> {
    let code = state.code.lock().unwrap();
    code.as_ref().ok_or("nenhum projeto acompanhado")?.check_now();
    Ok(())
}

// Resolver o que está na tela

/// Quanto esperar depois de tirar a janela da captura, até o Windows aplicar.
const HIDE_SETTLE: std::time::Duration = std::time::Duration::from_millis(150);

/// Tira um print do monitor onde está o mouse e pede a resolução; o texto chega pelo
/// evento `problema`. `hide_window` tira a janela do copiloto do print quando ela não
/// está escondida do compartilhamento. Devolve o id do pedido.
#[tauri::command]
async fn solve_screen(
    app: AppHandle,
    state: State<'_, AppState>,
    note: Option<String>,
    follow_up: bool,
    hide_window: bool,
) -> Result<u64, String> {
    let llm = make_llm(&state.db, "solve")?;
    let window = app.get_webview_window("main").filter(|_| hide_window);
    if let Some(w) = &window {
        let _ = w.set_content_protected(true);
        tokio::time::sleep(HIDE_SETTLE).await;
    }
    let shot = tauri::async_runtime::spawn_blocking(screen::capture)
        .await
        .map_err(|e| e.to_string());
    if let Some(w) = &window {
        let _ = w.set_content_protected(false);
    }
    let shot = shot??;

    let session_id = state.live.lock().unwrap().as_ref().map(|l| l.session.id);
    let segments = match session_id {
        Some(id) => state.db.session_segments(id).unwrap_or_default(),
        None => Vec::new(),
    };
    let (profile, job) = match session_id {
        Some(_) => state.solve_context.lock().unwrap().clone(),
        None => Default::default(),
    };
    let emit: solve::Emit = Arc::new(move |event| {
        let _ = app.emit("problema", event);
    });
    Ok(state.solver.solve(
        solve::Request {
            shot,
            note: note.unwrap_or_default(),
            follow_up,
            profile,
            job,
            segments,
            llm,
            usage: session_id.map(|id| (state.db.clone(), id)),
        },
        emit,
    ))
}

// Perfis de candidato

#[tauri::command]
async fn list_profiles(state: State<'_, AppState>) -> Result<Vec<KitRow>, String> {
    state.db.list_profiles()
}

#[tauri::command]
async fn save_profile(
    state: State<'_, AppState>,
    id: Option<i64>,
    markdown: String,
) -> Result<i64, String> {
    state.db.save_profile(id, &markdown)
}

#[tauri::command]
async fn delete_profile(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    state.db.delete_profile(id)
}

#[tauri::command]
async fn parse_profile(markdown: String) -> profile::Profile {
    profile::parse(&markdown)
}

#[tauri::command]
async fn import_profile_file(state: State<'_, AppState>, path: String) -> Result<i64, String> {
    let markdown = std::fs::read_to_string(&path).map_err(|e| format!("não leu {path}: {e}"))?;
    state.db.save_profile(None, &markdown)
}

// Histórico

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionFull {
    detail: SessionDetail,
    segments: Vec<Segment>,
    cards: Vec<Card>,
    marks: Vec<Mark>,
    usage: UsageTotals,
}

#[tauri::command]
async fn list_sessions(state: State<'_, AppState>) -> Result<Vec<SessionSummary>, String> {
    state.db.list_sessions()
}

#[tauri::command]
async fn session_full(state: State<'_, AppState>, id: i64) -> Result<SessionFull, String> {
    Ok(SessionFull {
        detail: state.db.session_detail(id)?,
        segments: state.db.session_segments(id)?,
        cards: state.db.session_cards(id)?,
        marks: state.db.session_marks(id)?,
        usage: state.db.session_usage(id)?,
    })
}

fn ensure_not_running(state: &AppState, id: i64) -> Result<(), String> {
    let running = state.live.lock().unwrap().as_ref().map(|l| l.session.id);
    if running == Some(id) {
        return Err("pare a sessão antes".into());
    }
    Ok(())
}

#[tauri::command]
async fn delete_session(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    ensure_not_running(&state, id)?;
    state.db.delete_session(id)
}

// Notas e dados

#[tauri::command]
async fn generate_notes(state: State<'_, AppState>, id: i64) -> Result<notes::Notes, String> {
    ensure_not_running(&state, id)?;
    let llm = make_llm(&state.db, "notes")?;
    notes::generate(&state.db, &llm, id).await
}

#[tauri::command]
async fn save_notes(
    state: State<'_, AppState>,
    id: i64,
    notes: notes::Notes,
) -> Result<(), String> {
    let json = serde_json::to_string(&notes).map_err(|e| e.to_string())?;
    state.db.save_notes(id, &json)
}

/// Apaga a transcrição de uma sessão e mantém as notas.
#[tauri::command]
async fn delete_transcript(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    ensure_not_running(&state, id)?;
    state.db.delete_transcript(id)
}

const RETENTION_KEY: &str = "retention.days";

/// Dias até apagar a transcrição de sessões com notas; 0 = nunca.
#[tauri::command]
async fn retention_days(state: State<'_, AppState>) -> Result<i64, String> {
    Ok(state
        .db
        .get_setting(RETENTION_KEY)?
        .and_then(|v| v.parse().ok())
        .unwrap_or(0))
}

#[tauri::command]
async fn set_retention_days(state: State<'_, AppState>, days: i64) -> Result<usize, String> {
    state.db.set_setting(RETENTION_KEY, &days.to_string())?;
    if days > 0 {
        state.db.purge_old_transcripts(days)
    } else {
        Ok(0)
    }
}

#[tauri::command]
async fn delete_everything(state: State<'_, AppState>) -> Result<(), String> {
    if state.live.lock().unwrap().is_some() {
        return Err("pare a sessão antes".into());
    }
    state.db.delete_everything()
}

/// Grava texto num arquivo escolhido pela pessoa no diálogo de salvar.
#[tauri::command]
async fn write_text_file(path: String, contents: String) -> Result<(), String> {
    std::fs::write(&path, contents).map_err(|e| format!("não gravou {path}: {e}"))
}

// LLM

fn slot_key(name: &str) -> Result<&'static str, String> {
    match name {
        "live" => Ok("llm.live"),
        "notes" => Ok("llm.notes"),
        "solve" => Ok("llm.solve"),
        _ => Err(format!("slot desconhecido: {name}")),
    }
}

fn load_slot(db: &Db, name: &str) -> Result<Slot, String> {
    let stored = db.get_setting(slot_key(name)?)?;
    Ok(stored
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_else(|| {
            match name {
                "live" => Slot::default_live(),
                "solve" => Slot::default_solve(),
                _ => Slot::default_notes(),
            }
        }))
}

fn make_llm(db: &Db, name: &str) -> Result<LlmClient, String> {
    let slot = load_slot(db, name)?;
    let key = secrets::load(slot.provider.key_name())?;
    LlmClient::new(slot, key)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LlmSettings {
    live: Slot,
    notes: Slot,
    solve: Slot,
    anthropic_key: Option<String>,
    openai_key: Option<String>,
}

#[tauri::command]
async fn llm_settings(state: State<'_, AppState>) -> Result<LlmSettings, String> {
    let mask = |p: Provider| secrets::load(p.key_name()).map(|k| k.map(|k| secrets::mask(&k)));
    Ok(LlmSettings {
        live: load_slot(&state.db, "live")?,
        notes: load_slot(&state.db, "notes")?,
        solve: load_slot(&state.db, "solve")?,
        anthropic_key: mask(Provider::Anthropic)?,
        openai_key: mask(Provider::Openai)?,
    })
}

#[tauri::command]
async fn save_llm_slot(state: State<'_, AppState>, name: String, slot: Slot) -> Result<(), String> {
    let json = serde_json::to_string(&slot).map_err(|e| e.to_string())?;
    state.db.set_setting(slot_key(&name)?, &json)
}

#[tauri::command]
async fn save_llm_key(provider: Provider, key: String) -> Result<String, String> {
    let key = key.trim();
    if key.is_empty() {
        return Err("a chave está vazia".into());
    }
    secrets::save(provider.key_name(), key)?;
    Ok(secrets::mask(key))
}

#[tauri::command]
async fn delete_llm_key(provider: Provider) -> Result<(), String> {
    secrets::delete(provider.key_name())
}

#[tauri::command]
async fn test_llm(state: State<'_, AppState>, name: String) -> Result<Usage, String> {
    let llm = make_llm(&state.db, &name)?;
    llm.test().await
}

// Deepgram

/// Chave salva, mascarada, ou `None`.
#[tauri::command]
async fn deepgram_key_status() -> Result<Option<String>, String> {
    Ok(secrets::load(DEEPGRAM)?.map(|k| secrets::mask(&k)))
}

/// Testa a chave na Deepgram e só salva se ela for aceita.
#[tauri::command]
async fn save_deepgram_key(key: String) -> Result<String, String> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("a chave está vazia".into());
    }
    deepgram::check_key(&key).await?;
    secrets::save(DEEPGRAM, &key)?;
    Ok(secrets::mask(&key))
}

#[tauri::command]
async fn test_deepgram_key() -> Result<(), String> {
    let key = secrets::load(DEEPGRAM)?.ok_or("nenhuma chave salva")?;
    deepgram::check_key(&key).await
}

#[tauri::command]
async fn delete_deepgram_key() -> Result<(), String> {
    secrets::delete(DEEPGRAM)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Err(e) = secrets::init() {
        eprintln!("Credential Manager indisponível: {e}");
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    // A tela decide o resto: ela sabe se a janela já está fora da captura.
                    if shortcut == &solve_shortcut() || shortcut == &follow_up_shortcut() {
                        let _ = app.emit("atalho-problema", shortcut == &follow_up_shortcut());
                        return;
                    }
                    if shortcut != &mark_shortcut() {
                        return;
                    }
                    let state = app.state::<AppState>();
                    let live = state.live.lock().unwrap();
                    if let Some(t) = live.as_ref().and_then(|l| l.mark(None).ok()) {
                        let _ = app.emit("marcacao", t);
                    }
                })
                .build(),
        )
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db = Db::open(&dir.join("copiloto.db"))?;
            // Retenção: transcrições de sessões já com notas somem depois de N dias.
            if let Some(days) = db
                .get_setting(RETENTION_KEY)?
                .and_then(|v| v.parse::<i64>().ok())
                && days > 0
            {
                db.purge_old_transcripts(days)?;
            }
            app.manage(AppState {
                db: Arc::new(db),
                live: Mutex::new(None),
                mic_test: Mutex::new(None),
                solver: Arc::default(),
                solve_context: Mutex::default(),
                code: Mutex::new(None),
            });
            // Outro app pode já ter o atalho; o botão na tela continua funcionando.
            if let Err(e) = app.global_shortcut().register(mark_shortcut()) {
                eprintln!("atalho Ctrl+Shift+M indisponível: {e}");
            }
            for (shortcut, keys) in [
                (solve_shortcut(), "Ctrl+Alt+S"),
                (follow_up_shortcut(), "Ctrl+Alt+D"),
            ] {
                if let Err(e) = app.global_shortcut().register(shortcut) {
                    eprintln!("atalho {keys} indisponível: {e}");
                }
            }

            let show = MenuItem::with_id(app, "mostrar", "Mostrar o Copiloto", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "sair", "Sair", true, None::<&str>)?;
            let mut tray = TrayIconBuilder::with_id(TRAY_ID)
                .tooltip("Copiloto")
                .menu(&Menu::with_items(app, &[&show, &quit])?)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "mostrar" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                    "sair" => app.exit(0),
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_microphones,
            list_audio_apps,
            start_session,
            stop_session,
            mic_test,
            get_flag,
            set_flag,
            mark_moment,
            set_paused,
            redo_answer,
            solve_screen,
            start_code_watch,
            stop_code_watch,
            check_code_now,
            list_profiles,
            save_profile,
            delete_profile,
            parse_profile,
            import_profile_file,
            list_sessions,
            session_full,
            delete_session,
            generate_notes,
            save_notes,
            delete_transcript,
            retention_days,
            set_retention_days,
            delete_everything,
            write_text_file,
            llm_settings,
            save_llm_slot,
            save_llm_key,
            delete_llm_key,
            test_llm,
            deepgram_key_status,
            save_deepgram_key,
            test_deepgram_key,
            delete_deepgram_key
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
