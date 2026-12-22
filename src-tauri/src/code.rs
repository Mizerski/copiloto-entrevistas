//! Modo código: acompanha um projeto Rust enquanto a pessoa programa e explica os erros
//! do compilador em português simples.
//!
//! A cada salvamento de um `.rs` ou `Cargo.toml` (olhando a pasta a cada
//! `POLL`, sem dependência nova), espera `DEBOUNCE` e roda `cargo check
//! --message-format=json` na raiz do workspace. Cada erro vira um cartão; os primeiros
//! `MAX_EXPLAINED` ganham uma explicação da LLM em streaming. Um erro que continua igual
//! entre dois salvamentos não é explicado de novo: a explicação fica guardada pela
//! assinatura dele (código, mensagem, arquivo e texto da linha, não o número da linha,
//! que muda quando se escreve acima).

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use tauri::async_runtime::JoinHandle;
use tokio::sync::Notify;

use crate::llm::{LlmClient, TextPrompt};

/// Intervalo entre duas olhadas na pasta.
const POLL: Duration = Duration::from_millis(500);
/// Espera depois do último salvamento antes de compilar (salvar vários arquivos seguidos).
const DEBOUNCE: Duration = Duration::from_millis(400);
/// Erros explicados por verificação; os outros aparecem só com a mensagem do compilador.
const MAX_EXPLAINED: usize = 3;
/// Linhas mostradas à LLM antes e depois da linha do erro.
const CONTEXT_LINES: usize = 12;
/// Intervalo mínimo entre dois pedaços da explicação mandados pra tela.
const STREAM_EVERY: Duration = Duration::from_millis(60);
/// Projetos maiores que isso não são varridos inteiros (evita travar numa pasta errada).
const MAX_FILES: usize = 5_000;
const SKIP_DIRS: &[&str] = &["target", "node_modules"];

const SYSTEM: &str = "\
Você é um tutor de Rust sentado ao lado de quem está programando, em português do Brasil. \
Você recebe um erro do compilador e o trecho do código onde ele aconteceu. Explique pra \
uma pessoa que ainda está aprendendo Rust:

1. O que deu errado, em uma ou duas frases, citando a variável ou a linha. Sem repetir a \
mensagem do compilador.
2. Por quê: a regra do Rust por trás (posse, empréstimo, tempo de vida, mutabilidade, \
tipos, traits...), em palavras simples. Uma analogia curta só se ajudar de verdade.
3. Como corrigir: a correção mais simples pra ESTE código, com o trecho corrigido num \
bloco ```rust curto (só as linhas que mudam e o mínimo em volta). Se houver mais de um \
jeito bom, diga em uma frase qual você escolheria e por quê.

Parágrafos curtos separados por linha em branco, **negrito** só no essencial, `crase` em \
nomes do código. Sem títulos. No máximo 150 palavras fora do bloco de código. Se o erro \
for consequência de outro (ex.: tipo errado que vem de uma linha acima), diga onde está a \
causa de verdade.";

/// Um aviso ou erro do compilador.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    /// Assinatura estável entre verificações (não muda se só o número da linha mudar).
    pub id: String,
    /// `error` ou `warning`.
    pub level: String,
    /// Ex.: `E0382`.
    pub code: Option<String>,
    pub message: String,
    /// Relativo à raiz do workspace.
    pub file: Option<String>,
    pub line: Option<u64>,
    pub column: Option<u64>,
    /// A saída do compilador como no terminal, com o trecho e as setas.
    pub rendered: String,
    /// Este erro vai ganhar explicação.
    pub explained: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CodeEvent {
    /// Começou a acompanhar a pasta.
    Watching { root: String, files: usize },
    /// Algo mudou: compilando.
    Checking,
    /// Resultado de uma verificação.
    Checked {
        ok: bool,
        errors: usize,
        warnings: usize,
        ms: u64,
        diagnostics: Vec<Diagnostic>,
    },
    /// A explicação de um erro, inteira ou ainda chegando (`done`).
    Explanation { id: String, text: String, done: bool },
    /// Não deu pra explicar um erro (chave, rede...).
    ExplanationError { id: String, message: String },
    /// O `cargo` falhou sem dizer qual erro (Cargo.toml quebrado, cargo ausente...).
    Error { message: String },
}

pub type Emit = Arc<dyn Fn(CodeEvent) + Send + Sync>;

struct Shared {
    root: PathBuf,
    llm: LlmClient,
    emit: Emit,
    /// Explicações prontas, pela assinatura do erro.
    cache: Mutex<HashMap<String, String>>,
    /// Explicações chegando agora, pela assinatura do erro.
    in_flight: Mutex<HashMap<String, JoinHandle<()>>>,
}

pub struct CodeWatch {
    pub root: PathBuf,
    shared: Arc<Shared>,
    check_now: Arc<Notify>,
    task: JoinHandle<()>,
}

impl CodeWatch {
    /// Acha o workspace a partir de `dir` e começa a acompanhar. Verifica uma vez já.
    pub fn start(dir: &Path, llm: LlmClient, emit: Emit) -> Result<Self, String> {
        let root = locate_workspace(dir)?;
        let shared = Arc::new(Shared {
            root: root.clone(),
            llm,
            emit,
            cache: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashMap::new()),
        });
        let check_now = Arc::new(Notify::new());
        let task = tauri::async_runtime::spawn(watch_loop(shared.clone(), check_now.clone()));
        Ok(CodeWatch {
            root,
            shared,
            check_now,
            task,
        })
    }

    /// Verifica agora, sem esperar um salvamento.
    pub fn check_now(&self) {
        self.check_now.notify_one();
    }

    pub fn stop(self) {
        self.task.abort();
        for (_, task) in self.shared.in_flight.lock().unwrap().drain() {
            task.abort();
        }
    }
}

async fn watch_loop(shared: Arc<Shared>, check_now: Arc<Notify>) {
    let mut last: Option<u64> = None;
    let mut changed_at: Option<Instant> = None;
    let mut force = true;
    loop {
        let root = shared.root.clone();
        let scan = tauri::async_runtime::spawn_blocking(move || scan(&root)).await;
        let Ok((fingerprint, files)) = scan else {
            return;
        };
        if last.is_none() {
            (shared.emit)(CodeEvent::Watching {
                root: shared.root.display().to_string(),
                files,
            });
        } else if last != Some(fingerprint) {
            changed_at = Some(Instant::now());
        }
        last = Some(fingerprint);

        if force || changed_at.is_some_and(|t| t.elapsed() >= DEBOUNCE) {
            force = false;
            changed_at = None;
            run_check(&shared).await;
            // Salvamentos durante a compilação já entram na próxima volta.
            continue;
        }
        tokio::select! {
            _ = tokio::time::sleep(POLL) => {}
            _ = check_now.notified() => force = true,
        }
    }
}

async fn run_check(shared: &Arc<Shared>) {
    (shared.emit)(CodeEvent::Checking);
    let started = Instant::now();
    let root = shared.root.clone();
    let output = tauri::async_runtime::spawn_blocking(move || cargo_check(&root)).await;
    let (mut diagnostics, failure) = match output {
        Ok(Ok(result)) => result,
        Ok(Err(message)) => {
            (shared.emit)(CodeEvent::Error { message });
            return;
        }
        Err(_) => return,
    };
    let errors = diagnostics.iter().filter(|d| d.level == "error").count();
    let warnings = diagnostics.len() - errors;
    if errors == 0
        && let Some(message) = failure
    {
        (shared.emit)(CodeEvent::Error { message });
        return;
    }

    let explain: Vec<Diagnostic> = diagnostics
        .iter_mut()
        .filter(|d| d.level == "error")
        .take(MAX_EXPLAINED)
        .map(|d| {
            d.explained = true;
            d.clone()
        })
        .collect();
    (shared.emit)(CodeEvent::Checked {
        ok: errors == 0,
        errors,
        warnings,
        ms: started.elapsed().as_millis() as u64,
        diagnostics,
    });

    // Explicações de erros que sumiram não servem mais.
    let wanted: HashSet<&str> = explain.iter().map(|d| d.id.as_str()).collect();
    {
        let mut in_flight = shared.in_flight.lock().unwrap();
        in_flight.retain(|id, task| {
            let keep = wanted.contains(id.as_str()) && !task.inner().is_finished();
            if !keep {
                task.abort();
            }
            keep
        });
    }
    for diagnostic in explain {
        if let Some(text) = shared.cache.lock().unwrap().get(&diagnostic.id).cloned() {
            (shared.emit)(CodeEvent::Explanation {
                id: diagnostic.id,
                text,
                done: true,
            });
            continue;
        }
        let mut in_flight = shared.in_flight.lock().unwrap();
        if in_flight.contains_key(&diagnostic.id) {
            continue;
        }
        let id = diagnostic.id.clone();
        let this = shared.clone();
        in_flight.insert(
            id,
            tauri::async_runtime::spawn(async move { this.explain(diagnostic).await }),
        );
    }
}

impl Shared {
    async fn explain(self: Arc<Self>, d: Diagnostic) {
        let user = self.explain_prompt(&d);
        let prompt = TextPrompt {
            system: SYSTEM,
            stable_context: "",
            user: &user,
            max_tokens: 1200,
        };
        let mut last_sent: Option<Instant> = None;
        let result = self
            .llm
            .stream_text(&prompt, |text| {
                if last_sent.is_none_or(|t| t.elapsed() >= STREAM_EVERY) {
                    last_sent = Some(Instant::now());
                    (self.emit)(CodeEvent::Explanation {
                        id: d.id.clone(),
                        text: text.to_string(),
                        done: false,
                    });
                }
            })
            .await;
        match result {
            Ok((text, _)) => {
                self.cache
                    .lock()
                    .unwrap()
                    .insert(d.id.clone(), text.clone());
                (self.emit)(CodeEvent::Explanation {
                    id: d.id.clone(),
                    text,
                    done: true,
                });
            }
            Err(message) => (self.emit)(CodeEvent::ExplanationError {
                id: d.id.clone(),
                message,
            }),
        }
        self.in_flight.lock().unwrap().remove(&d.id);
    }

    fn explain_prompt(&self, d: &Diagnostic) -> String {
        let mut out = format!("Erro do compilador:\n```\n{}\n```\n", d.rendered.trim_end());
        if let (Some(file), Some(line)) = (&d.file, d.line)
            && let Some(excerpt) = excerpt(&self.root.join(file), line as usize)
        {
            out.push_str(&format!(
                "\nTrecho de `{file}` (a linha {line} é a do erro):\n```rust\n{excerpt}```\n"
            ));
        }
        out
    }
}

/// Linhas em volta de `line` (contando de 1), numeradas.
fn excerpt(path: &Path, line: usize) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let lines: Vec<&str> = text.lines().collect();
    let first = line.saturating_sub(CONTEXT_LINES + 1);
    let last = (line + CONTEXT_LINES).min(lines.len());
    let mut out = String::new();
    for (i, l) in lines.get(first..last)?.iter().enumerate() {
        out.push_str(&format!("{:>4} | {l}\n", first + i + 1));
    }
    Some(out)
}

fn cargo() -> Command {
    // Apps abertos pelo menu Iniciar nem sempre herdam o PATH com o rustup.
    let fallback = std::env::var_os("USERPROFILE")
        .map(|home| PathBuf::from(home).join(".cargo").join("bin").join("cargo.exe"))
        .filter(|p| p.exists());
    let mut command = Command::new(fallback.unwrap_or_else(|| "cargo".into()));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.env("CARGO_TERM_COLOR", "never");
    command
}

fn locate_workspace(dir: &Path) -> Result<PathBuf, String> {
    if !dir.is_dir() {
        return Err(format!("a pasta {} não existe", dir.display()));
    }
    let output = cargo()
        .args(["locate-project", "--workspace", "--message-format", "plain"])
        .current_dir(dir)
        .output()
        .map_err(|e| format!("não achei o cargo (o Rust está instalado?): {e}"))?;
    if !output.status.success() {
        return Err("não achei um Cargo.toml nessa pasta nem acima dela".into());
    }
    let manifest = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
    manifest
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "caminho do Cargo.toml inválido".into())
}

/// Roda `cargo check` e devolve os diagnósticos do projeto, mais o fim do stderr quando
/// o cargo falhou.
fn cargo_check(root: &Path) -> Result<(Vec<Diagnostic>, Option<String>), String> {
    let output = cargo()
        .args(["check", "--all-targets", "--message-format=json"])
        .current_dir(root)
        .output()
        .map_err(|e| format!("não rodou o cargo: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut seen = HashSet::new();
    let diagnostics = stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|v| v["reason"] == "compiler-message")
        .filter_map(|v| parse_diagnostic(&v["message"], root))
        // `--all-targets` compila o mesmo arquivo como lib e como teste: o erro vem duas vezes.
        .filter(|d| seen.insert(d.id.clone()))
        .collect();
    let failure = (!output.status.success()).then(|| {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: Vec<&str> = stderr.lines().rev().take(12).collect();
        tail.into_iter().rev().collect::<Vec<_>>().join("\n")
    });
    Ok((diagnostics, failure))
}

fn parse_diagnostic(m: &Value, root: &Path) -> Option<Diagnostic> {
    let level = m["level"].as_str()?;
    if level != "error" && level != "warning" {
        return None;
    }
    let message = m["message"].as_str()?.to_string();
    // Resumos do rustc ("aborting due to 2 previous errors", "3 warnings emitted").
    if m["spans"].as_array().is_none_or(|s| s.is_empty())
        && (message.starts_with("aborting due to") || message.contains("emitted"))
    {
        return None;
    }
    let primary = m["spans"]
        .as_array()
        .and_then(|spans| spans.iter().find(|s| s["is_primary"] == true));
    let file = primary
        .and_then(|s| s["file_name"].as_str())
        .map(|f| relative(f, root));
    let line_text = primary
        .and_then(|s| s["text"][0]["text"].as_str())
        .unwrap_or_default()
        .trim();
    let code = m["code"]["code"].as_str().map(String::from);

    let mut hasher = DefaultHasher::new();
    (level, &code, &message, &file, line_text).hash(&mut hasher);
    Some(Diagnostic {
        id: format!("{:016x}", hasher.finish()),
        level: level.to_string(),
        code,
        message,
        file,
        line: primary.and_then(|s| s["line_start"].as_u64()),
        column: primary.and_then(|s| s["column_start"].as_u64()),
        rendered: m["rendered"].as_str().unwrap_or_default().to_string(),
        explained: false,
    })
}

fn relative(file: &str, root: &Path) -> String {
    let path = Path::new(file);
    path.strip_prefix(root)
        .unwrap_or(path)
        .display()
        .to_string()
        .replace('\\', "/")
}

/// Impressão digital dos `.rs` e `Cargo.toml` da pasta (caminho, tamanho, data) e quantos são.
fn scan(root: &Path) -> (u64, usize) {
    let mut entries: Vec<(PathBuf, u64, u128)> = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                if !name.starts_with('.') && !SKIP_DIRS.contains(&name.as_ref()) {
                    stack.push(path);
                }
            } else if (name.ends_with(".rs") || name == "Cargo.toml")
                && let Ok(meta) = entry.metadata()
            {
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_nanos());
                entries.push((path, meta.len(), modified));
                if entries.len() >= MAX_FILES {
                    stack.clear();
                    break;
                }
            }
        }
    }
    entries.sort();
    let mut hasher = DefaultHasher::new();
    entries.hash(&mut hasher);
    (hasher.finish(), entries.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ignora_resumo_do_rustc() {
        let m = json!({ "level": "error", "message": "aborting due to 1 previous error", "spans": [] });
        assert!(parse_diagnostic(&m, Path::new("C:/p")).is_none());
    }

    #[test]
    fn assinatura_nao_muda_com_o_numero_da_linha() {
        let make = |line: u64| {
            json!({
                "level": "error",
                "message": "borrow of moved value: `s`",
                "code": { "code": "E0382" },
                "rendered": "error[E0382]",
                "spans": [{
                    "file_name": "src/main.rs", "is_primary": true,
                    "line_start": line, "column_start": 20,
                    "text": [{ "text": "    println!(\"{}\", s);" }]
                }]
            })
        };
        let a = parse_diagnostic(&make(4), Path::new("C:/p")).unwrap();
        let b = parse_diagnostic(&make(9), Path::new("C:/p")).unwrap();
        assert_eq!(a.id, b.id);
        assert_eq!(a.file.as_deref(), Some("src/main.rs"));
        assert_eq!(b.line, Some(9));
    }
}
