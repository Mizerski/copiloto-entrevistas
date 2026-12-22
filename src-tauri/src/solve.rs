//! Resolver o que está na tela: um print, o que foi dito há pouco na entrevista e o
//! perfil viram uma resolução pra você conduzir em voz alta: o que dizer primeiro, o
//! caminho do raciocínio, a solução (com desenho, quando é arquitetura) e o que
//! costumam perguntar depois.

use std::sync::{Arc, Mutex};

use base64::Engine;
use serde::Serialize;
use tauri::async_runtime::JoinHandle;

use crate::audio::Source;
use crate::db::{Db, Segment};
use crate::llm::{Image, LlmClient, TextPrompt};
use crate::screen::Shot;

const MAX_TOKENS: u32 = 8000;
/// Quanto da conversa recente vai junto: o enunciado costuma ser dito em voz alta.
const HEARD_WINDOW_MS: u64 = 180_000;
const HEARD_SEGMENTS: usize = 24;
/// Numa continuação, quanto de cada resposta anterior volta pro modelo.
const PREVIOUS_CHARS: usize = 6000;

const SYSTEM: &str = "\
Você ajuda uma pessoa numa entrevista de emprego ao vivo. Ela acabou de tirar um print da \
tela, onde há um problema pra resolver na frente do entrevistador: um exercício de código, \
uma questão de lógica, um desenho de arquitetura (system design), uma consulta SQL, um \
trecho de código pra revisar ou algo parecido. Você recebe o print, o que foi dito há \
pouco na conversa e o perfil da pessoa.

A pessoa vai LER sua resposta de relance e FALAR com as próprias palavras enquanto resolve. \
Por isso escreva em português do Brasil, na primeira pessoa, em frases curtas e naturais, \
como alguém pensando em voz alta. Nada de tom de manual nem de texto decorado. Use o que a \
conversa e o perfil mostram (linguagem que ela usa, experiências reais) e não invente \
experiência que não está no perfil. Se a tela mostra uma linguagem de programação, use \
essa; senão, a principal do perfil.

Responda em Markdown, exatamente com estas seções, nesta ordem:

## Problema
Uma ou duas linhas: o que está sendo pedido, como você entendeu, e o tipo (código, lógica, \
arquitetura, SQL, revisão). Se o print estiver cortado ou ambíguo, diga o que assumiu.

## Diga primeiro
De duas a quatro frases pra falar agora, antes de resolver: repetir o problema com as \
próprias palavras, dizer as premissas e fazer uma ou duas perguntas que um bom candidato \
faria (tamanho da entrada, casos de borda, volume, requisitos). Isso dá tempo de ler o \
resto.

## Caminho
O raciocínio em passos numerados e curtos, na ordem em que a pessoa deve falar: a ideia \
mais simples primeiro, por que ela não basta, e como chegar na boa. Cada passo é uma fala, \
não um título.

## Solução
- Código: o código completo num bloco cercado com a linguagem, com poucos comentários, e \
depois uma linha por trecho importante explicando o porquê.
- Lógica: a resposta e a conta ou o argumento, passo a passo.
- Arquitetura: um bloco ```mermaid com `flowchart TD`, no máximo dez caixas, rótulos de \
até três palavras entre aspas, sem estilos nem subgraphs. Depois, a lista numerada \
\"Ordem pra desenhar\": cada item é uma caixa ou seta e a frase que a pessoa diz ao \
desenhá-la.
- SQL ou revisão: a consulta ou os pontos, do mais importante pro menos.

## Se perguntarem
De três a cinco itens curtos: complexidade de tempo e espaço (quando for código), as \
trocas que você fez, casos de borda e a pergunta seguinte mais provável com a resposta em \
uma frase.

Se a tela não tiver problema nenhum pra resolver, escreva só a seção ## Problema dizendo \
o que você vê e que não achou um enunciado. Nunca escreva nada fora das seções.";

const FOLLOW_UP: &str = "\
Isto é uma CONTINUAÇÃO do mesmo problema: o entrevistador mudou ou aprofundou algo, ou a \
tela avançou. Veja o print novo e a conversa recente, descubra o que mudou e responda só \
com o que muda, nas mesmas seções (pode deixar de fora as que não mudam, menos \
## Problema, que diz em uma linha qual foi a mudança). Se a solução muda, escreva a \
solução nova inteira.";

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SolveEvent {
    /// O print foi tirado e o pedido saiu. `image` é uma data URL pra mostrar na tela.
    #[serde(rename_all = "camelCase")]
    Started {
        id: u64,
        follow_up: bool,
        image: String,
    },
    /// O texto inteiro até agora.
    Text { id: u64, text: String, done: bool },
    Failed { id: u64, message: String },
}

pub type Emit = Arc<dyn Fn(SolveEvent) + Send + Sync>;

pub struct Request {
    pub shot: Shot,
    /// O que a pessoa escreveu junto ("em Python", "ele quer sem recursão").
    pub note: String,
    pub follow_up: bool,
    pub profile: String,
    pub job: String,
    /// Falas da sessão em andamento, se houver.
    pub segments: Vec<Segment>,
    pub llm: LlmClient,
    /// Onde registrar o uso: banco e sessão em andamento.
    pub usage: Option<(Arc<Db>, i64)>,
}

#[derive(Default)]
struct Inner {
    next_id: u64,
    task: Option<JoinHandle<()>>,
    /// As respostas do problema atual, pra continuação.
    thread: Vec<String>,
}

#[derive(Default)]
pub struct Solver {
    inner: Mutex<Inner>,
}

impl Solver {
    /// Começa a resolver. Um pedido em andamento é abandonado. Devolve o id do pedido.
    pub fn solve(self: &Arc<Self>, request: Request, emit: Emit) -> u64 {
        let mut inner = self.inner.lock().unwrap();
        if let Some(task) = inner.task.take() {
            task.abort();
        }
        let follow_up = request.follow_up && !inner.thread.is_empty();
        if !follow_up {
            inner.thread.clear();
        }
        inner.next_id += 1;
        let id = inner.next_id;
        let previous = inner.thread.clone();

        let base64 = base64::engine::general_purpose::STANDARD.encode(&request.shot.png);
        emit(SolveEvent::Started {
            id,
            follow_up,
            image: format!("data:image/png;base64,{base64}"),
        });

        let this = self.clone();
        inner.task = Some(tauri::async_runtime::spawn(async move {
            let context = stable_context(&request.profile, &request.job);
            let user = user_prompt(&request, follow_up, &previous);
            let prompt = TextPrompt {
                system: SYSTEM,
                stable_context: &context,
                user: &user,
                max_tokens: MAX_TOKENS,
            };
            let images = [Image {
                media_type: "image/png",
                base64,
            }];
            let streaming = emit.clone();
            let result = request
                .llm
                .stream_text_with_images(&prompt, &images, move |text| {
                    streaming(SolveEvent::Text {
                        id,
                        text: text.to_string(),
                        done: false,
                    })
                })
                .await;
            match result {
                Ok((text, usage)) => {
                    if let Some((db, session_id)) = &request.usage {
                        let _ = db.insert_usage(*session_id, "problema", &usage);
                    }
                    let mut inner = this.inner.lock().unwrap();
                    if inner.next_id == id {
                        inner.thread.push(text.clone());
                    }
                    drop(inner);
                    emit(SolveEvent::Text {
                        id,
                        text,
                        done: true,
                    });
                }
                Err(message) => emit(SolveEvent::Failed { id, message }),
            }
        }));
        id
    }
}

fn stable_context(profile: &str, job: &str) -> String {
    let mut out = String::new();
    if !profile.trim().is_empty() {
        out.push_str("# Perfil da pessoa\n\n");
        out.push_str(profile.trim());
        out.push_str("\n\n");
    }
    if !job.trim().is_empty() {
        out.push_str("# Vaga\n\n");
        out.push_str(job.trim());
        out.push('\n');
    }
    out
}

fn user_prompt(request: &Request, follow_up: bool, previous: &[String]) -> String {
    let mut out = String::new();
    if follow_up {
        out.push_str(FOLLOW_UP);
        out.push_str("\n\n# O que você já respondeu sobre este problema\n\n");
        for answer in previous {
            out.push_str(&tail_chars(answer, PREVIOUS_CHARS));
            out.push_str("\n\n---\n\n");
        }
    }
    let heard = heard(&request.segments);
    if heard.is_empty() {
        out.push_str("Não há conversa recente transcrita.\n\n");
    } else {
        out.push_str("# Conversa recente (transcrição automática, pode ter erros)\n\n");
        out.push_str(&heard);
        out.push('\n');
    }
    if !request.note.trim().is_empty() {
        out.push_str("# Observação da pessoa\n\n");
        out.push_str(request.note.trim());
        out.push_str("\n\n");
    }
    out.push_str(&format!(
        "O print da tela ({}x{}) está anexado. Resolva.",
        request.shot.width, request.shot.height
    ));
    out
}

/// As últimas falas, uma por linha, com quem falou.
fn heard(segments: &[Segment]) -> String {
    let Some(end) = segments.last().map(|s| s.end_ms) else {
        return String::new();
    };
    let recent: Vec<&Segment> = segments
        .iter()
        .filter(|s| !s.echo && s.end_ms + HEARD_WINDOW_MS >= end)
        .collect();
    let skip = recent.len().saturating_sub(HEARD_SEGMENTS);
    recent[skip..]
        .iter()
        .map(|s| {
            let who = match s.source {
                Source::Mic => "Você",
                Source::Sistema => "Entrevistador",
            };
            format!("{who}: {}\n", s.text.trim())
        })
        .collect()
}

fn tail_chars(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    text.chars().skip(count - max).collect()
}
