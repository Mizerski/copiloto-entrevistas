import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { TitleBar } from "./TitleBar";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  DropdownMenu,
  Flex,
  IconButton,
  Progress,
  ScrollArea,
  Switch,
  Tabs,
  Text,
  TextArea,
  TextField,
  Tooltip,
} from "@radix-ui/themes";
import {
  ExclamationTriangleIcon,
  GearIcon,
  PauseIcon,
  PlayIcon,
  ReloadIcon,
  StarIcon,
  StopIcon,
} from "@radix-ui/react-icons";
import { Code } from "./Code";
import { Problem } from "./Problem";
import { average, formatClock, formatMs } from "./format";
import { History } from "./History";
import { AnswerFeed } from "./Insights";
import { Notes } from "./Notes";
import { Onboarding } from "./Onboarding";
import { Profiles } from "./Profiles";
import { Settings } from "./Settings";
import { insertSegment, Transcript } from "./Transcript";
import { Field, Picker, Section } from "./ui";
import {
  SOURCES,
  SOURCE_LABEL,
  type AnalysisEvent,
  type AudioApp,
  type Answer,
  type CaptureEvent,
  type KitRow,
  type LlmSettings,
  type Mark,
  type Microphone,
  type Segment,
  type SessionEvent,
  type SessionFull,
  type Source,
  type SttEvent,
} from "./types";
import "./App.css";

type Tab = "sessao" | "problema" | "codigo" | "historico" | "perfil" | "config";
type Phase = "setup" | "running" | "stopping" | "done";

const LATENCY_WINDOW = 20;
const NONE = "__nenhum__";
const REPLAY = "__arquivo__";
/** PID 0: o backend entende como "todo o áudio do PC". */
const DESKTOP = "0";
/** Nível mínimo pra considerar que o entrevistador soou alguma vez. */
const HEARD_RMS = 0.001;
/** Sem nenhum som do entrevistador depois disso, a tela avisa. */
const SILENCE_WARNING_MS = 20_000;
const EMPTY_TEXT: Record<Source, string> = { mic: "", sistema: "" };

/** RMS linear → 0..100, numa escala de -60 dB a 0 dB. */
function meterPercent(rms: number) {
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
}

function fileName(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

function SwitchRow({ label, checked, onChange, disabled }: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Text as="label" size="2">
      <Flex gap="2" align="center">
        <Switch size="1" checked={checked} disabled={disabled} onCheckedChange={onChange} />
        {label}
      </Flex>
    </Text>
  );
}

const READING_KEY = "copiloto.so-resposta";
const FOCUS_KEY = "copiloto.foco";
const LENGTH_KEY = "copiloto.tamanho";
const LENGTHS = [
  { value: "curta", label: "Curtas", detail: "metade do tamanho" },
  { value: "normal", label: "Normais", detail: "uns 30 segundos de fala" },
  { value: "detalhada", label: "Detalhadas", detail: "mais exemplo e contexto" },
];
/** Quanto dura o teste de áudio da preparação. */
const AUDIO_TEST_MS = 5_000;
/** Acima disso, a tela avisa que a transcrição ou a resposta está lenta. */
const SLOW_STT_MS = 2_500;
const SLOW_ANSWER_MS = 3_000;

function loadLength() {
  try {
    const saved = localStorage.getItem(LENGTH_KEY);
    return LENGTHS.some((l) => l.value === saved) ? saved! : "normal";
  } catch {
    return "normal";
  }
}
/** Na barra da sessão o espaço é curto; o nome inteiro fica na dica do mouse. */
const METER_LABEL: Record<Source, string> = { mic: "Você", sistema: "Entr." };

/** Ligado por padrão: durante a entrevista, só o que serve pra ler. */
function loadFocus() {
  try {
    return localStorage.getItem(FOCUS_KEY) !== "0";
  } catch {
    return true;
  }
}

function loadReading() {
  try {
    return localStorage.getItem(READING_KEY) === "1";
  } catch {
    return false;
  }
}

/** Os medidores redesenham a cada quadro; isolados aqui, o resto da tela (transcrição,
 * resposta) não redesenha junto. */
function LevelMeters({ active }: { active: boolean }) {
  const [levels, setLevels] = useState<Record<Source, number>>({ mic: 0, sistema: 0 });
  useEffect(() => {
    if (!active) {
      setLevels({ mic: 0, sistema: 0 });
      return;
    }
    const last: Record<Source, number> = { mic: 0, sistema: 0 };
    const off = listen<CaptureEvent>("captura", ({ payload: e }) => {
      if (e.kind === "level") last[e.source] = e.rms;
    });
    // Níveis chegam a 20 Hz por fonte; a barra redesenha a cada quadro, se mudou.
    let frame = 0;
    const tick = () => {
      setLevels((prev) => (prev.mic === last.mic && prev.sistema === last.sistema ? prev : { ...last }));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      off.then((f) => f());
      cancelAnimationFrame(frame);
    };
  }, [active]);
  return (
    <Flex direction="column" gap="1" className="grow" minWidth="0">
      {SOURCES.map((s) => (
        <Flex key={s} align="center" gap="2">
          <Text size="1" color="gray" className="meter-label" title={SOURCE_LABEL[s]}>
            {METER_LABEL[s]}
          </Text>
          <Progress size="1" value={meterPercent(levels[s])} color="green" className="meter" />
        </Flex>
      ))}
    </Flex>
  );
}

function App() {
  const [tab, setTab] = useState<Tab>("sessao");
  const [phase, setPhase] = useState<Phase>("setup");

  // Preparação
  const [mics, setMics] = useState<Microphone[]>([]);
  const [apps, setApps] = useState<AudioApp[]>([]);
  const [micId, setMicId] = useState("");
  const [appPid, setAppPid] = useState("");
  const [replayFile, setReplayFile] = useState<string | null>(null);
  const [keyterms, setKeyterms] = useState("");
  const [saveWav, setSaveWav] = useState(false);
  const [deepgramReady, setDeepgramReady] = useState(false);
  const [llm, setLlm] = useState<LlmSettings | null>(null);
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  const [profiles, setProfiles] = useState<KitRow[]>([]);
  const [profileId, setProfileId] = useState("");
  const [jobDescription, setJobDescription] = useState("");
  const [candidateAware, setCandidateAware] = useState(false);
  const [answerLength, setAnswerLength] = useState(loadLength);
  /** Teste de áudio: rodando, ou o que cada lado captou (null = lado não testado). */
  const [audioTest, setAudioTest] = useState<"running" | Record<Source, boolean | null> | null>(null);
  const heardInTest = useRef<Record<Source, boolean>>({ mic: false, sistema: false });

  // Sessão
  const [startedAt, setStartedAt] = useState(0);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [finished, setFinished] = useState<SessionFull | null>(null);
  const [now, setNow] = useState(Date.now());
  const [segments, setSegments] = useState<Segment[]>([]);
  const [partials, setPartials] = useState<Record<Source, string>>(EMPTY_TEXT);
  const [latency, setLatency] = useState<Record<Source, number[]>>({ mic: [], sistema: [] });
  const [echoes, setEchoes] = useState(0);
  const [reconnecting, setReconnecting] = useState<Source | null>(null);
  /** Falhas que param a resposta ou a transcrição: ficam na tela, não só no registro. */
  const [llmError, setLlmError] = useState<string | null>(null);
  const [sttError, setSttError] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Answer[]>([]);
  // Versão feita com a pergunta inteira, que chegou com você já falando.
  const [lateAnswer, setLateAnswer] = useState<Answer | null>(null);
  const [question, setQuestion] = useState<{ turn: number; question: string } | null>(null);
  const [readingOnly, setReadingOnly] = useState(loadReading);
  const [focus, setFocus] = useState(loadFocus);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [paused, setPaused] = useState(false);
  const [onTop, setOnTop] = useState(false);
  const [hidden, setHidden] = useState(false);

  const [log, setLog] = useState<string[]>([]);
  const startedAtRef = useRef(0);
  const heardSistema = useRef(false);
  const hasOtherSide = useRef(false);

  const addLog = (line: string) =>
    setLog((l) => [`${new Date().toLocaleTimeString()}  ${line}`, ...l].slice(0, 80));

  async function refreshDevices() {
    try {
      const [m, a] = await Promise.all([
        invoke<Microphone[]>("list_microphones"),
        invoke<AudioApp[]>("list_audio_apps"),
      ]);
      setMics(m);
      setApps(a);
      setMicId((cur) => cur || m.find((x) => x.default)?.id || "");
    } catch (e) {
      addLog(`Erro ao listar dispositivos: ${e}`);
    }
  }

  async function refreshSetup() {
    try {
      const list = await invoke<KitRow[]>("list_profiles");
      setProfiles(list);
      setProfileId((cur) => (list.some((p) => String(p.id) === cur) ? cur : list[0] ? String(list[0].id) : ""));
      setDeepgramReady((await invoke<string | null>("deepgram_key_status")) !== null);
      setLlm(await invoke<LlmSettings>("llm_settings"));
    } catch (e) {
      addLog(`Erro ao carregar: ${e}`);
    }
  }

  useEffect(() => {
    refreshDevices();
    refreshSetup();
    invoke<boolean>("get_flag", { key: "onboarded" })
      .then(setOnboarded)
      .catch(() => setOnboarded(true));

    const subscriptions = [
      listen<CaptureEvent>("captura", ({ payload: e }) => {
        if (e.kind === "level") {
          if (e.rms > HEARD_RMS) heardInTest.current[e.source] = true;
          if (e.source === "sistema" && e.rms > HEARD_RMS) heardSistema.current = true;
        }
        else if (e.kind === "started") addLog(`${SOURCE_LABEL[e.source]}: capturando (${e.format})`);
        else if (e.kind === "error") addLog(`${SOURCE_LABEL[e.source]}: ${e.message}`);
        else if (e.kind === "stopped") addLog(`${SOURCE_LABEL[e.source]}: ${e.seconds.toFixed(1)} s capturados`);
      }),
      listen<SttEvent>("transcricao", ({ payload: e }) => {
        if (e.kind === "transcript") {
          setPartials((p) => ({ ...p, [e.source]: e.isFinal ? "" : e.text }));
          if (e.isFinal) {
            setLatency((prev) => ({
              ...prev,
              [e.source]: [...prev[e.source], e.latencyMs].slice(-LATENCY_WINDOW),
            }));
          }
        } else if (e.kind === "connected") {
          setReconnecting(null);
          addLog(`${SOURCE_LABEL[e.source]}: transcrição conectada`);
        } else if (e.kind === "reconnecting") {
          setReconnecting(e.source);
          addLog(`${SOURCE_LABEL[e.source]}: reconectando (tentativa ${e.attempt}): ${e.message}`);
        } else if (e.kind === "error") {
          setReconnecting(null);
          setSttError(`${SOURCE_LABEL[e.source]}: ${e.message}`);
          addLog(`${SOURCE_LABEL[e.source]}: transcrição: ${e.message}`);
        } else if (e.kind === "closed") {
          setPartials((p) => ({ ...p, [e.source]: "" }));
        }
      }),
      listen<SessionEvent>("sessao", ({ payload: e }) => {
        if (e.kind === "segment") {
          if (e.segment.echo) setEchoes((n) => n + 1);
          else setSegments((list) => insertSegment(list, e.segment));
        } else if (e.kind === "finished") {
          addLog(`Sessão salva (${formatClock(e.durationMs)}, ${e.echoes} ecos descartados)`);
        }
      }),
      listen<AnalysisEvent>("analise", ({ payload: e }) => {
        if (e.kind === "question") setQuestion({ turn: e.turn, question: e.question });
        else if (e.kind === "answer") {
          setLlmError(null);
          if (e.answer.late) setLateAnswer(e.answer);
          else {
            setAnswers((list) => upsertAnswer(list, e.answer));
            // Uma fala nova na tela (pergunta nova, refazer) aposenta o aviso antigo.
            setLateAnswer((late) => (late && late.turn <= e.answer.turn ? null : late));
          }
        } else if (e.kind === "status" && e.state === "erro") {
          setLlmError(e.message ?? "erro desconhecido");
          addLog(`Análise: ${e.message}`);
        } else if (e.kind === "status" && e.state === "ok") setLlmError(null);
      }),
      listen<number>("marcacao", ({ payload }) => {
        setMarks((list) => [...list, { id: -Date.now(), tMs: payload, kind: "mark", note: null }]);
        addLog(`Momento marcado em ${formatClock(payload)} (Ctrl+Shift+M)`);
      }),
    ];

    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      subscriptions.forEach((s) => s.then((off) => off()));
      clearInterval(clock);
    };
  }, []);

  async function chooseOtherSide(value: string) {
    if (value !== REPLAY) {
      setAppPid(value === NONE ? "" : value);
      setReplayFile(null);
      return;
    }
    const file = await open({ filters: [{ name: "Áudio WAV", extensions: ["wav"] }] });
    if (typeof file === "string") {
      setReplayFile(file);
      setAppPid("");
    }
  }

  function chooseLength(value: string) {
    setAnswerLength(value);
    try {
      localStorage.setItem(LENGTH_KEY, value);
    } catch {
      // Sem armazenamento, a escolha só vale até fechar o app.
    }
  }

  /** Capta os dois lados por alguns segundos, sem transcrever, e diz se chegou som. */
  async function testAudio() {
    heardInTest.current = { mic: false, sistema: false };
    setAudioTest("running");
    try {
      await invoke("mic_test", { micId: micId || null, appPid: appPid ? Number(appPid) : null, on: true });
      await new Promise((resolve) => setTimeout(resolve, AUDIO_TEST_MS));
      setAudioTest({ mic: heardInTest.current.mic, sistema: appPid ? heardInTest.current.sistema : null });
    } catch (e) {
      addLog(`Teste de áudio: ${e}`);
      setAudioTest(null);
    } finally {
      await invoke("mic_test", { on: false }).catch(() => {});
    }
  }

  const useLateAnswer = useCallback(() => {
    setLateAnswer((late) => {
      if (late) setAnswers((list) => upsertAnswer(list, { ...late, late: false }));
      return null;
    });
  }, []);

  const redoAnswer = useCallback((shorter: boolean) => {
    invoke("redo_answer", { shorter }).catch((e) => setLlmError(String(e)));
  }, []);

  function otherSideLabel() {
    if (replayFile) return `replay: ${fileName(replayFile)}`;
    if (appPid === DESKTOP) return "áudio do PC";
    return apps.find((a) => String(a.pid) === appPid)?.name ?? null;
  }

  async function start() {
    setSegments([]);
    setPartials(EMPTY_TEXT);
    setLatency({ mic: [], sistema: [] });
    setEchoes(0);
    setReconnecting(null);
    setLlmError(null);
    setSttError(null);
    setAnswers([]);
    setLateAnswer(null);
    setQuestion(null);
    setMarks([]);
    setPaused(false);
    try {
      const started = await invoke<{ sessionId: number; wavDir: string | null }>("start_session", {
        request: {
          micId: micId || null,
          appPid: appPid ? Number(appPid) : null,
          replayFile,
          otherSideLabel: otherSideLabel(),
          saveWav,
          keyterms: keyterms.split(",").map((t) => t.trim()).filter(Boolean),
          profileId: Number(profileId),
          jobDescription,
          answerLength,
        },
      });
      setSessionId(started.sessionId);
      setFinished(null);
      const t0 = Date.now();
      startedAtRef.current = t0;
      heardSistema.current = false;
      hasOtherSide.current = Boolean(replayFile || appPid);
      setStartedAt(t0);
      setPhase("running");
      setCandidateAware(false);
      getCurrentWindow().setTitle("● Gravando · Copiloto").catch(() => {});
      if (started.wavDir) addLog(`WAVs de debug em ${started.wavDir}`);
    } catch (e) {
      addLog(`Não iniciou: ${e}`);
    }
  }

  async function stop() {
    setPhase("stopping");
    await invoke("stop_session");
    getCurrentWindow().setTitle("Copiloto").catch(() => {});
    setPartials(EMPTY_TEXT);
    setReconnecting(null);
    setPhase("done");
    await loadFinished();
  }

  async function loadFinished() {
    if (sessionId === null) return;
    try {
      setFinished(await invoke<SessionFull>("session_full", { id: sessionId }));
    } catch (e) {
      addLog(`Não carregou a sessão: ${e}`);
    }
  }

  async function markMoment() {
    try {
      const t = await invoke<number>("mark_moment", { note: null });
      setMarks((list) => [...list, { id: -Date.now(), tMs: t, kind: "mark", note: null }]);
    } catch (e) {
      addLog(`Marcação: ${e}`);
    }
  }

  async function togglePause() {
    const next = !paused;
    try {
      await invoke("set_paused", { paused: next });
      setPaused(next);
      const t = Date.now() - startedAtRef.current;
      setMarks((list) => [...list, { id: -Date.now(), tMs: t, kind: next ? "pause" : "resume", note: null }]);
    } catch (e) {
      addLog(`Pausa: ${e}`);
    }
  }

  async function toggleOnTop(value: boolean) {
    await getCurrentWindow().setAlwaysOnTop(value);
    setOnTop(value);
  }

  function toggleReading(value: boolean) {
    setReadingOnly(value);
    try {
      localStorage.setItem(READING_KEY, value ? "1" : "0");
    } catch {
      // Sem armazenamento, a escolha só vale até fechar o app.
    }
  }

  function toggleFocus(value: boolean) {
    setFocus(value);
    try {
      localStorage.setItem(FOCUS_KEY, value ? "1" : "0");
    } catch {
      // Sem armazenamento, a escolha só vale até fechar o app.
    }
  }

  async function toggleHidden(value: boolean) {
    await getCurrentWindow().setContentProtected(value);
    setHidden(value);
  }

  const providerName = (p: string) => (p === "anthropic" ? "Anthropic" : "o provedor compatível com OpenAI");
  const otherSideOptions = [
    { value: NONE, label: "Nenhum (só microfone)" },
    { value: DESKTOP, label: "Todo o áudio do PC", detail: "pra apps que não aparecem ou não pegam" },
    ...apps.map((a) => ({ value: String(a.pid), label: a.name, detail: a.active ? "tocando agora" : undefined })),
    { value: REPLAY, label: replayFile ? `Replay: ${fileName(replayFile)}` : "Arquivo WAV (replay)…" },
  ];

  const setupView = (
    <Flex direction="column" gap="3">
      {!deepgramReady && (
        <Callout.Root color="amber" size="1">
          <Callout.Icon>
            <ExclamationTriangleIcon />
          </Callout.Icon>
          <Callout.Text>
            Sem chave da Deepgram, não dá pra começar.{" "}
            <Button size="1" variant="ghost" onClick={() => setTab("config")}>
              Configurar
            </Button>
          </Callout.Text>
        </Callout.Root>
      )}

      <Section title="Você">
          <Field label="Perfil" hint="As respostas sugeridas saem só do que está nele.">
            <Flex gap="2">
              <Box className="grow" minWidth="0">
                <Picker
                  value={profileId || NONE}
                  options={
                    profiles.length
                      ? profiles.map((p) => ({ value: String(p.id), label: p.name }))
                      : [{ value: NONE, label: "Nenhum perfil ainda" }]
                  }
                  onChange={(v) => setProfileId(v === NONE ? "" : v)}
                />
              </Box>
              <Button variant="soft" color="gray" onClick={() => setTab("perfil")}>
                Editar
              </Button>
            </Flex>
          </Field>
          <Field label="Vaga" hint="Cole a descrição. Ajuda a ligar suas respostas aos requisitos.">
            <TextArea rows={3} value={jobDescription} onChange={(e) => setJobDescription(e.target.value)} />
          </Field>
          <Field label="Tamanho das respostas" hint="Na sessão dá pra pedir uma versão mais curta de cada resposta.">
            <Picker value={answerLength} options={LENGTHS} onChange={chooseLength} />
          </Field>
        </Section>

      <Section title="Áudio">
        <Field label="Microfone (você)">
          <Picker
            value={micId}
            options={mics.map((m) => ({ value: m.id, label: m.name, detail: m.default ? "padrão" : undefined }))}
            onChange={setMicId}
          />
        </Field>
        <Field label="Entrevistador (app da chamada)">
          <Flex gap="2">
            <Box className="grow" minWidth="0">
              <Picker
                value={replayFile ? REPLAY : appPid || NONE}
                options={otherSideOptions}
                onChange={chooseOtherSide}
              />
            </Box>
            <Tooltip content="Atualizar a lista de apps">
              <IconButton variant="soft" color="gray" onClick={refreshDevices} aria-label="Atualizar">
                <ReloadIcon />
              </IconButton>
            </Tooltip>
          </Flex>
        </Field>
        <Field
          label="Termos difíceis além dos do perfil"
          hint="Separados por vírgula: nomes, siglas da empresa."
        >
          <TextField.Root value={keyterms} onChange={(e) => setKeyterms(e.target.value)} />
        </Field>
        <Flex direction="column" gap="2">
          <Flex align="center" gap="3">
            <Button
              variant="soft"
              color="gray"
              onClick={testAudio}
              disabled={audioTest === "running" || replayFile !== null}
              loading={audioTest === "running"}
            >
              Testar áudio (5 s)
            </Button>
            {audioTest === "running" && <LevelMeters active />}
          </Flex>
          {audioTest === "running" && (
            <Text size="1" color="gray">
              Fale alguma coisa{appPid ? " e deixe tocar som na chamada" : ""}.
            </Text>
          )}
          {audioTest && audioTest !== "running" && (
            <Flex direction="column" gap="1">
              {SOURCES.filter((s) => audioTest[s] !== null).map((s) => (
                <Text key={s} size="2" color={audioTest[s] ? "green" : "red"}>
                  {SOURCE_LABEL[s]}: {audioTest[s] ? "chegou som" : "nenhum som"}
                </Text>
              ))}
              {audioTest.mic === false && (
                <Text size="1" color="gray">
                  Confira se o microfone escolhido é o certo e se não está no mudo.
                </Text>
              )}
              {audioTest.sistema === false && (
                <Text size="1" color="gray">
                  A chamada precisa estar tocando som durante o teste. Se estava, escolha "Todo o áudio do PC".
                </Text>
              )}
              {audioTest.sistema === null && (
                <Text size="1" color="gray">
                  Escolha o app da chamada pra testar também o lado do entrevistador.
                </Text>
              )}
            </Flex>
          )}
        </Flex>
        <SwitchRow label="Salvar WAV de debug" checked={saveWav} onChange={setSaveWav} />
      </Section>

      <Section title="Antes de começar">
          <Text size="2" color="gray">
            O áudio das duas pontas vai pra Deepgram e o texto da conversa vai pra{" "}
            {llm ? `${providerName(llm.live.provider)} (${llm.live.model})` : "LLM configurada"}. Tudo fica salvo só
            neste computador.
          </Text>
          <Text as="label" size="2">
            <Flex gap="2" align="start">
              <Checkbox checked={candidateAware} onCheckedChange={(v) => setCandidateAware(v === true)} />
              <span>
                Sei que a voz do entrevistador vai ser transcrita e que muitas empresas não permitem assistência
                durante a entrevista; confirmei que posso usar.
              </span>
            </Flex>
          </Text>
          <Button size="3" disabled={!candidateAware || !profileId || !deepgramReady} onClick={start}>
            Iniciar
          </Button>
          {!profileId && (
            <Text size="1" color="gray">
              Crie seu perfil na aba Perfil primeiro.
            </Text>
          )}
      </Section>
    </Flex>
  );

  // Modo foco: na entrevista, a aba Sessão fica só com a barra, a resposta e a transcrição.
  const focused = phase === "running" && focus && tab === "sessao";

  const noInterviewerSound =
    phase === "running" && hasOtherSide.current && !heardSistema.current && now - startedAt > SILENCE_WARNING_MS;
  const slowStt = Math.max(...SOURCES.map((s) => average(latency[s]) ?? 0));
  const slowAnswer = average(answers.map((a) => a.latencyMs)) ?? 0;
  // Um sinal só: o pior problema de agora. A engrenagem muda de cor e o menu diz qual é.
  const health: { color: "gray" | "amber" | "red"; text: string } =
    phase !== "running"
      ? { color: "gray", text: "Sessão encerrada" }
      : sttError
        ? { color: "red", text: "A transcrição parou" }
        : llmError
          ? { color: "red", text: "A resposta não veio" }
          : reconnecting
            ? { color: "amber", text: "Reconectando a transcrição" }
            : paused
              ? { color: "amber", text: "Transcrição pausada" }
              : noInterviewerSound
                ? { color: "amber", text: "Sem som do entrevistador" }
                : slowStt > SLOW_STT_MS
                  ? { color: "amber", text: `Transcrição lenta (${formatMs(slowStt)})` }
                  : slowAnswer > SLOW_ANSWER_MS
                    ? { color: "amber", text: `Respostas lentas (${formatMs(slowAnswer)})` }
                    : { color: "gray", text: "Tudo certo" };

  const liveView = (
    <Flex
      direction="column"
      gap="3"
      className={phase === "running" ? "live running" : "live"}
      display={tab === "sessao" ? "flex" : "none"}
    >
      <Card size="1">
        <Flex align="center" gap="2">
          {phase === "running" ? (
            <Badge size="2" color={paused ? "gray" : "red"} variant="soft" className="tabular">
              <span className={`rec-dot ${paused ? "paused" : ""}`} /> {formatClock(now - startedAt)}
            </Badge>
          ) : (
            <Text size="2" color="gray">
              {phase === "stopping" ? "Salvando…" : "Sessão salva"}
            </Text>
          )}
          <LevelMeters active={phase === "running"} />
          {phase === "running" && (
            <>
              <Tooltip content="Marcar este momento (Ctrl+Shift+M, mesmo com a chamada na frente)">
                <IconButton variant="soft" color="gray" onClick={markMoment} aria-label="Marcar este momento">
                  <StarIcon />
                </IconButton>
              </Tooltip>
              <Tooltip content={paused ? "Retomar a transcrição" : "Pausar a transcrição"}>
                <IconButton
                  variant="soft"
                  color={paused ? "orange" : "gray"}
                  onClick={togglePause}
                  aria-label={paused ? "Retomar a transcrição" : "Pausar a transcrição"}
                >
                  {paused ? <PlayIcon /> : <PauseIcon />}
                </IconButton>
              </Tooltip>
            </>
          )}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              <IconButton
                variant={health.color === "gray" ? "soft" : "solid"}
                color={health.color}
                aria-label={`Opções da tela. ${health.text}`}
                title={health.text}
              >
                <GearIcon />
              </IconButton>
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end">
              <DropdownMenu.Label>
                <span className={`health-dot ${health.color}`} /> {health.text}
              </DropdownMenu.Label>
              <DropdownMenu.Separator />
              <DropdownMenu.CheckboxItem checked={onTop} onCheckedChange={toggleOnTop}>
                Sempre no topo
              </DropdownMenu.CheckboxItem>
              <DropdownMenu.CheckboxItem checked={hidden} onCheckedChange={toggleHidden}>
                Esconder do compartilhamento de tela
              </DropdownMenu.CheckboxItem>
              <DropdownMenu.CheckboxItem checked={!readingOnly} onCheckedChange={(v) => toggleReading(!v)}>
                Mostrar a transcrição
              </DropdownMenu.CheckboxItem>
              <DropdownMenu.CheckboxItem checked={focus} onCheckedChange={toggleFocus}>
                Modo foco (esconde as abas)
              </DropdownMenu.CheckboxItem>
              <DropdownMenu.Separator />
              <DropdownMenu.Label className="tabular">
                latência{" "}
                {SOURCES.map((s) => `${SOURCE_LABEL[s].toLowerCase()} ${formatMs(average(latency[s]))}`).join(", ")}
                {echoes > 0 ? ` · ${echoes} ecos` : ""}
              </DropdownMenu.Label>
              {answers.length > 0 && (
                <DropdownMenu.Label className="tabular">
                  resposta: {formatMs(average(answers.map((a) => a.latencyMs)))} até a primeira palavra
                </DropdownMenu.Label>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
          {phase === "running" && (
            <Button color="red" onClick={stop}>
              <StopIcon /> Parar
            </Button>
          )}
          {phase === "done" && (
            <Button
              onClick={() => {
                setPhase("setup");
                refreshSetup();
              }}
            >
              Nova sessão
            </Button>
          )}
        </Flex>
      </Card>

      {noInterviewerSound && (
          <Callout.Root color="amber" size="1">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>
              Não chegou nenhum som do entrevistador. Confira se a chamada está tocando no alto-falante ou fone
              padrão do Windows e se o volume não está no mudo. Se ele já falou, troque a opção para "Todo o áudio
              do PC" e inicie de novo.
            </Callout.Text>
          </Callout.Root>
        )}

      {phase === "done" && finished && (
        <div className="print-area">
          <Notes session={finished} onChanged={loadFinished} />
        </div>
      )}

      {paused && (
        <Callout.Root color="gray" size="1">
          <Callout.Text>Transcrição pausada: o áudio não está saindo do computador.</Callout.Text>
        </Callout.Root>
      )}
      {reconnecting && (
        <Callout.Root color="amber" size="1">
          <Callout.Text>Reconectando a transcrição ({SOURCE_LABEL[reconnecting]})…</Callout.Text>
        </Callout.Root>
      )}

      {phase === "running" && sttError && (
        <Callout.Root color="red" size="1">
          <Callout.Icon>
            <ExclamationTriangleIcon />
          </Callout.Icon>
          <Callout.Text>A transcrição parou ({sttError}). Pare e inicie a sessão de novo.</Callout.Text>
        </Callout.Root>
      )}
      {phase === "running" && llmError && (
        <Callout.Root color="red" size="1">
          <Callout.Icon>
            <ExclamationTriangleIcon />
          </Callout.Icon>
          <Callout.Text>
            A resposta não veio: {llmError}. O app tenta de novo na próxima pergunta.
          </Callout.Text>
        </Callout.Root>
      )}

      {phase === "running" && (
        <AnswerFeed
          answers={answers}
          question={question}
          active={tab === "sessao"}
          onRedo={redoAnswer}
          late={lateAnswer}
          onUseLate={useLateAnswer}
          waiting={segments.some((s) => s.source === "sistema")}
          segments={segments}
          // Com o entrevistador falando, parcial no microfone quase sempre é eco.
          micPartial={partials.sistema ? "" : partials.mic}
        />
      )}

      {!(phase === "running" && readingOnly) && (
        <Card size="1" className="transcript-card">
          <ScrollArea type="auto" scrollbars="vertical" className="transcript-scroll">
            <Box p="2" pr="4">
              <Transcript segments={segments} partials={partials} marks={marks} follow />
            </Box>
          </ScrollArea>
        </Card>
      )}

      {!focused && phase === "running" && (
        <Text size="1" color="gray">
          Dica: com Sempre no topo (na engrenagem), deixe a janela logo abaixo da câmera. Assim você lê olhando
          quase pra lente.
        </Text>
      )}
    </Flex>
  );

  if (onboarded === false) {
    return (
      <>
        <TitleBar />
        <main className="app">
        <Onboarding
          onDone={() => {
            setOnboarded(true);
            refreshSetup();
            refreshDevices();
          }}
        />
        </main>
      </>
    );
  }

  return (
    <>
    <TitleBar recording={phase === "running"} />
    <main className="app">
      <Tabs.Root
        value={tab}
        onValueChange={(v) => {
          setTab(v as Tab);
          if (v === "sessao" && phase === "setup") refreshSetup();
        }}
      >
        <Tabs.List size="1" className="no-print" style={focused ? { display: "none" } : undefined}>
          <Tabs.Trigger value="sessao">
            Sessão
            {phase === "running" && <span className="rec-dot tab-dot" />}
          </Tabs.Trigger>
          <Tabs.Trigger value="problema">Problema</Tabs.Trigger>
          <Tabs.Trigger value="codigo">Código</Tabs.Trigger>
          <Tabs.Trigger value="historico">Histórico</Tabs.Trigger>
          <Tabs.Trigger value="perfil">Perfil</Tabs.Trigger>
          <Tabs.Trigger value="config" aria-label="Configurações" title="Configurações">
            <GearIcon />
          </Tabs.Trigger>
        </Tabs.List>
      </Tabs.Root>

      <Box className={phase === "running" && tab === "sessao" ? "content fill" : "content"}>
        {tab === "sessao" && phase === "setup" && setupView}
        {/* Fica montada: trocar de aba no meio da entrevista não muda a resposta que você
            estava lendo nem a posição da transcrição. */}
        {phase !== "setup" && liveView}
        {/* Fica montada: os atalhos globais funcionam de qualquer aba e a resolução não
            se perde ao trocar. */}
        <Box display={tab === "problema" ? "block" : "none"}>
          <Problem windowHidden={hidden} onOpen={() => setTab("problema")} />
        </Box>
        {/* Fica montada: o acompanhamento e as explicações seguem ao trocar de aba. */}
        <Box display={tab === "codigo" ? "block" : "none"}>
          <Code />
        </Box>
        {tab === "historico" && <History />}
        {tab === "perfil" && <Profiles onChanged={refreshSetup} />}
        {tab === "config" && <Settings onLog={addLog} />}
      </Box>

      <details className="disclosure log no-print" hidden={focused}>
        <summary>
          <Text size="1" color="gray">
            Registro
          </Text>
        </summary>
        <ol>
          {log.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ol>
      </details>
    </main>
    </>
  );
}

export default App;

/** Troca a resposta da mesma pergunta ou acrescenta, mantendo a ordem das perguntas. */
function upsertAnswer(list: Answer[], answer: Answer) {
  const next = list.filter((a) => a.turn !== answer.turn);
  next.push(answer);
  return next.sort((a, b) => a.turn - b.turn);
}
