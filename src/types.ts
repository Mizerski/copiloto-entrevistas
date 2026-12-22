// Formas dos dados que vêm do Rust (comandos e eventos).

export type Source = "mic" | "sistema";

export type Microphone = { id: string; name: string; default: boolean };
export type AudioApp = { pid: number; name: string; active: boolean };

export type CaptureEvent =
  | { kind: "started"; source: Source; format: string }
  | { kind: "level"; source: Source; tMs: number; rms: number; peak: number }
  | { kind: "error"; source: Source; message: string }
  | { kind: "stopped"; source: Source; seconds: number };

export type SttEvent =
  | { kind: "connected"; source: Source }
  | {
      kind: "transcript";
      source: Source;
      text: string;
      isFinal: boolean;
      speechFinal: boolean;
      startMs: number;
      endMs: number;
      latencyMs: number;
    }
  | { kind: "utteranceEnd"; source: Source }
  | { kind: "reconnecting"; source: Source; attempt: number; message: string }
  | { kind: "error"; source: Source; message: string }
  | { kind: "closed"; source: Source };

export type Segment = {
  id: number;
  source: Source;
  startMs: number;
  endMs: number;
  text: string;
  latencyMs: number;
  echo: boolean;
};

export type SessionEvent =
  | { kind: "segment"; segment: Segment }
  | { kind: "finished"; sessionId: number; durationMs: number; echoes: number };

export type Card = { id: number; tMs: number; kind: string; text: string; priority: string };

/** A fala sugerida pra uma pergunta. Uma versão nova do mesmo `turn` substitui a anterior. */
export type Answer = {
  turn: number;
  tMs: number;
  question: string;
  /** A fala pronta, ou o começo dela enquanto `done` for falso. */
  text: string;
  /** Do pedido até o primeiro pedaço do texto. */
  latencyMs: number;
  done: boolean;
  /** Chegou depois que você começou a responder: fica como aviso, a tela não troca sozinha. */
  late?: boolean;
};

export type AnalysisEvent =
  | { kind: "question"; turn: number; question: string }
  | { kind: "answer"; answer: Answer }
  | { kind: "status"; state: string; message: string | null; latencyMs: number | null };

export type Mark = { id: number; tMs: number; kind: "mark" | "pause" | "resume"; note: string | null };

export type KitRow = { id: number; name: string; markdown: string; updatedAt: number };

export type SessionSummary = {
  id: number;
  startedAt: number;
  durationMs: number | null;
  otherSide: string | null;
  interrupted: boolean;
  segments: number;
  kitName: string | null;
  candidateName: string | null;
  hasNotes: boolean;
  practicePersona: string | null;
  side: string | null;
};

export type SessionDetail = {
  id: number;
  startedAt: number;
  durationMs: number | null;
  otherSide: string | null;
  interrupted: boolean;
  kitName: string | null;
  kitMarkdown: string | null;
  candidateName: string | null;
  candidateResume: string | null;
  candidateCheckpoints: string | null;
  coverageJson: string | null;
  summary: string | null;
  notesJson: string | null;
  practicePersona: string | null;
  side: string | null;
};

export type UsageTotals = { calls: number; inputTokens: number; outputTokens: number; cachedTokens: number };

export type SessionFull = {
  detail: SessionDetail;
  segments: Segment[];
  cards: Card[];
  marks: Mark[];
  usage: UsageTotals;
};

export type Provider = "anthropic" | "openai";
export type Slot = { provider: Provider; model: string; baseUrl: string; effort: string };
export type LlmSettings = {
  live: Slot;
  notes: Slot;
  solve: Slot;
  anthropicKey: string | null;
  openaiKey: string | null;
};
export type LlmUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number;
  model: string;
};

export const SOURCES: Source[] = ["mic", "sistema"];
/** Você responde; a chamada é o entrevistador. */
export const SOURCE_LABEL: Record<Source, string> = { mic: "Você", sistema: "Entrevistador" };

export type ProfileInfo = {
  name: string;
  experiences: string[];
  stories: string[];
  terms: string[];
  warnings: string[];
};

/** Um aviso ou erro do compilador Rust, no modo código. */
export type Diagnostic = {
  /** Assinatura estável: o mesmo erro mantém o id se só o número da linha mudar. */
  id: string;
  level: "error" | "warning";
  code: string | null;
  message: string;
  file: string | null;
  line: number | null;
  column: number | null;
  /** A saída do compilador como no terminal. */
  rendered: string;
  /** Vai ganhar explicação. */
  explained: boolean;
};

export type CodeEvent =
  | { kind: "watching"; root: string; files: number }
  | { kind: "checking" }
  | { kind: "checked"; ok: boolean; errors: number; warnings: number; ms: number; diagnostics: Diagnostic[] }
  | { kind: "explanation"; id: string; text: string; done: boolean }
  | { kind: "explanationError"; id: string; message: string }
  | { kind: "error"; message: string };

/** Resolução do que está na tela (aba Problema). */
export type SolveEvent =
  | { kind: "started"; id: number; followUp: boolean; image: string }
  | { kind: "text"; id: number; text: string; done: boolean }
  | { kind: "failed"; id: number; message: string };
