//! Modo código sem interface: acompanha um projeto Rust e imprime os erros e as
//! explicações conforme você salva (Claude de verdade, com a chave salva pelo app).
//!
//!     cargo run --example codigo -- PASTA [SEGUNDOS]
//!
//! Com LLM_URL (ex.: o `llm_falso`), usa um servidor compatível com OpenAI no lugar do
//! Claude. SEGUNDOS encerra sozinho depois desse tempo (padrão: até Ctrl+C).

use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc;
use std::time::Duration;

use copiloto_entrevistas_lib::code::{CodeEvent, CodeWatch};
use copiloto_entrevistas_lib::llm::{LlmClient, Provider, Slot};
use copiloto_entrevistas_lib::secrets;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let dir = args.first().expect("informe a pasta do projeto");
    let seconds: Option<u64> = args.get(1).and_then(|s| s.parse().ok());

    let llm = if let Ok(url) = std::env::var("LLM_URL") {
        let slot = Slot {
            provider: Provider::Openai,
            model: "falso".into(),
            base_url: url,
            effort: String::new(),
        };
        LlmClient::new(slot, None).expect("configurar a LLM")
    } else {
        let _ = secrets::init();
        let key = secrets::load(Provider::Anthropic.key_name())
            .ok()
            .flatten()
            .expect("salve a chave da Anthropic pelo app");
        LlmClient::new(Slot::default_live(), Some(key)).expect("configurar a LLM")
    };

    let (tx, rx) = mpsc::channel::<CodeEvent>();
    let tx = std::sync::Mutex::new(tx);
    let watch = CodeWatch::start(
        Path::new(dir),
        llm,
        Arc::new(move |e| {
            let _ = tx.lock().unwrap().send(e);
        }),
    )
    .expect("acompanhar a pasta");
    println!("acompanhando {}", watch.root.display());

    let deadline = seconds.map(|s| std::time::Instant::now() + Duration::from_secs(s));
    loop {
        let wait = deadline.map_or(Duration::from_secs(3600), |d| {
            d.saturating_duration_since(std::time::Instant::now())
        });
        let Ok(event) = rx.recv_timeout(wait) else {
            break;
        };
        match event {
            CodeEvent::Watching { files, .. } => println!("{files} arquivos"),
            CodeEvent::Checking => println!("\n… compilando"),
            CodeEvent::Checked {
                ok,
                errors,
                warnings,
                ms,
                diagnostics,
            } => {
                println!(
                    "{} · {errors} erros, {warnings} avisos ({ms} ms)",
                    if ok { "compilou" } else { "não compilou" }
                );
                for d in diagnostics {
                    println!(
                        "  [{}] {} {}:{} {}{}",
                        d.level,
                        d.code.unwrap_or_default(),
                        d.file.unwrap_or_default(),
                        d.line.unwrap_or(0),
                        d.message,
                        if d.explained { "  (explicando)" } else { "" }
                    );
                }
            }
            CodeEvent::Explanation { id, text, done } if done => {
                println!("\n── explicação {id} ──\n{text}\n");
            }
            CodeEvent::Explanation { .. } => {}
            CodeEvent::ExplanationError { id, message } => println!("explicação {id}: {message}"),
            CodeEvent::Error { message } => println!("erro do cargo:\n{message}"),
        }
    }
    watch.stop();
}
