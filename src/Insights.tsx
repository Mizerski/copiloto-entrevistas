// A resposta da sessão ao vivo: uma fala pronta por pergunta do entrevistador, com
// navegação entre as perguntas e a opção de acompanhar sempre a mais nova.

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, Flex, IconButton, Switch, Text } from "@radix-ui/themes";
import { ChevronLeftIcon, ChevronRightIcon } from "@radix-ui/react-icons";
import { formatClock } from "./format";
import type { Answer, Segment } from "./types";

/** Tamanhos da fonte da resposta, em px; o escolhido fica salvo neste computador. */
const FONT_SIZES = [15, 17, 19, 22, 25];
const FONT_KEY = "copiloto.fonte-resposta";
/** Fração das palavras de um parágrafo que, ouvida no microfone, conta como já falado. */
const SPOKEN_MIN = 0.6;
/** Sem som no seu microfone por esse tempo, você parou de falar. */
const SPEAKING_HOLD_MS = 2000;
/** Quanto esperar a versão nova depois de pedir pra refazer. */
const REDO_WAIT_MS = 12_000;

function loadFontStep() {
  try {
    const saved = localStorage.getItem(FONT_KEY);
    const n = saved === null ? NaN : Number(saved);
    return Number.isInteger(n) && n >= 0 && n < FONT_SIZES.length ? n : 1;
  } catch {
    return 1;
  }
}

function saveFontStep(n: number) {
  try {
    localStorage.setItem(FONT_KEY, String(n));
  } catch {
    // Sem armazenamento, o tamanho só vale até fechar o app.
  }
}

/** Minúsculas, sem acento e sem pontuação, pra comparar o texto com o que foi falado. */
function words(text: string) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\*\*/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);
}

/** Parágrafos separados por linha em branco e **negrito**; um ** sem par (texto ainda
 * chegando) some. Com `spoken`, os parágrafos que você já falou ficam apagados e o
 * próximo a falar fica marcado. */
function Rich({ text, spoken }: { text: string; spoken: Set<string> | null }) {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const said = paragraphs.map((p) => {
    if (!spoken?.size) return false;
    const list = words(p);
    return list.length > 0 && list.filter((w) => spoken.has(w)).length / list.length >= SPOKEN_MIN;
  });
  const next = spoken?.size ? said.findIndex((s, i) => !s && said.slice(i + 1).every((x) => !x)) : -1;
  return (
    <>
      {paragraphs.map((p, i) => (
        <p key={i} className={said[i] ? "spoken" : i === next ? "next" : undefined}>
          {p.split(/\*\*(.+?)\*\*/g).map((part, j) =>
            j % 2 ? <strong key={j}>{part}</strong> : part.replace(/\*\*/g, ""),
          )}
        </p>
      ))}
    </>
  );
}

/** As últimas palavras da pergunta, pra lembrar do que se trata. */
function tail(text: string, words = 28) {
  const all = text.split(/\s+/).filter(Boolean);
  return all.length > words ? `…${all.slice(-words).join(" ")}` : all.join(" ");
}

type Props = {
  /** Uma por pergunta, na ordem da entrevista. */
  answers: Answer[];
  /** A pergunta que o entrevistador está fazendo agora, antes de você responder. */
  question: { turn: number; question: string } | null;
  /** O entrevistador já falou, mas ainda não chegou resposta. */
  waiting: boolean;
  /** A aba da sessão está na frente: os atalhos de teclado valem. */
  active: boolean;
  /** Pede outra versão da resposta atual: mais curta, ou por outro caminho. */
  onRedo: (shorter: boolean) => void;
  /** Versão feita com a pergunta inteira, que chegou depois de você começar a falar. */
  late: Answer | null;
  /** Troca a resposta na tela por essa versão. */
  onUseLate: () => void;
  /** Suas falas, pra marcar o que da resposta você já falou. */
  segments: Segment[];
  micPartial: string;
};

export const AnswerFeed = memo(function AnswerFeed({ answers, question, active, onRedo, late, onUseLate, waiting, segments, micPartial }: Props) {
  const [follow, setFollow] = useState(true);
  const [index, setIndex] = useState(0);
  const [fontStep, setFontStep] = useState(loadFontStep);

  const last = answers.length - 1;

  // Você está falando agora? O parcial chega enquanto você fala; a fala final, logo depois.
  const micCount = useMemo(() => segments.filter((s) => s.source === "mic").length, [segments]);
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => {
    if (!micPartial && micCount === 0) return;
    setSpeaking(true);
    const timer = setTimeout(() => setSpeaking(false), SPEAKING_HOLD_MS);
    return () => clearTimeout(timer);
  }, [micPartial, micCount]);

  // A resposta que estava na tela quando você começou a falar. Enquanto você fala ela
  // fica, mesmo que o entrevistador comente algo e isso vire uma pergunta nova: trocar o
  // texto no meio da leitura faz perder o fio.
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (!speaking && last >= 0) setShown(last);
  }, [speaking, last]);

  const current = follow ? (speaking ? Math.min(shown, last) : last) : Math.min(index, last);
  const answer = answers[current];
  const behind = !follow && current < last;
  // O entrevistador começou outra pergunta e a resposta dela ainda não chegou.
  const asking = follow && question !== null && (!answers[last] || question.turn > answers[last].turn);
  // Você está no meio da fala: a resposta atual fica e a novidade vira só um aviso em cima.
  const holding = follow && speaking && answer !== undefined && (asking || current < last);
  // Fora isso, na pergunta nova a resposta da anterior sai da frente.
  const pending = asking && !holding;
  const live = current === last || holding;
  const questionText = question && answer && question.turn === answer.turn ? question.question : answer?.question;

  // O que você falou desde que esta resposta apareceu, até a próxima pergunta.
  const spoken = useMemo(() => {
    if (!answer || pending) return null;
    const until = live ? Infinity : (answers[current + 1]?.tMs ?? Infinity);
    const mine = segments.filter((s) => s.source === "mic" && s.startMs >= answer.tMs && s.startMs < until);
    const text = mine.map((s) => s.text).join(" ") + (live ? ` ${micPartial}` : "");
    return new Set(words(text));
  }, [answer, answers, current, live, pending, segments, micPartial]);

  // Depois de pedir outra versão, os botões esperam o texto mudar (ou desistem).
  const [redoFrom, setRedoFrom] = useState<string | null>(null);
  const redoing = redoFrom !== null && answer?.text === redoFrom;
  useEffect(() => {
    if (redoFrom === null) return;
    const timer = setTimeout(() => setRedoFrom(null), REDO_WAIT_MS);
    return () => clearTimeout(timer);
  }, [redoFrom]);

  function redo(shorter: boolean) {
    if (!answer) return;
    setRedoFrom(answer.text);
    onRedo(shorter);
  }

  /** Sai da resposta que ficou na tela e vai pra mais nova. */
  function release() {
    setShown(last);
    setSpeaking(false);
  }

  function go(to: number) {
    setIndex(Math.max(0, Math.min(last, to)));
    setFollow(false);
  }

  function toggleFollow(value: boolean) {
    setFollow(value);
    if (!value) setIndex(last);
  }

  function resize(delta: number) {
    const next = Math.max(0, Math.min(FONT_SIZES.length - 1, fontStep + delta));
    setFontStep(next);
    saveFontStep(next);
  }

  // A caixa da resposta tem altura fixa: pergunta nova começa do topo e, conforme você
  // fala, o próximo parágrafo sobe pra perto do topo, como num teleprompter.
  const scroller = useRef<HTMLDivElement>(null);
  const scrolledTo = useRef<Element | null>(null);
  const turn = answer?.turn;
  useEffect(() => {
    scrolledTo.current = null;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [turn]);
  useEffect(() => {
    const box = scroller.current;
    const next = box?.querySelector("p.next") ?? null;
    if (!box || !(next instanceof HTMLElement) || next === scrolledTo.current) return;
    scrolledTo.current = next;
    const top = next.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.scrollTo({ top: Math.max(0, top - box.clientHeight * 0.2), behavior: calm ? "auto" : "smooth" });
  }, [spoken, turn]);

  // Atalhos, com a janela do app na frente: setas trocam de resposta, End volta pra
  // atual, + e - mudam a letra.
  const keys = useRef({ go, toggleFollow, resize, current });
  keys.current = { go, toggleFollow, resize, current };
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable], [role=menu]");
      if (e.ctrlKey || e.altKey || e.metaKey || typing) return;
      const k = keys.current;
      if (e.key === "ArrowLeft") k.go(k.current - 1);
      else if (e.key === "ArrowRight") k.go(k.current + 1);
      else if (e.key === "End") k.toggleFollow(true);
      else if (e.key === "+" || e.key === "=") k.resize(1);
      else if (e.key === "-") k.resize(-1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  return (
    <Card size="2" className="answer-card">
      <Flex direction="column" gap="2">
        <Flex align="center" gap="2" wrap="wrap">
          <Text size="2" weight="medium" color="orange">
            {pending ? "Nova pergunta" : "Responda"}
          </Text>
          {answer && !pending && (
            <Text size="1" color="gray" className="tabular">
              {formatClock(answer.tMs)}
            </Text>
          )}
          <Flex align="center" gap="1" ml="auto">
            <IconButton size="1" variant="soft" color="gray" aria-label="Diminuir a letra" title="Diminuir a letra (-)" disabled={fontStep <= 0} onClick={() => resize(-1)}>
              <span className="font-step small">A</span>
            </IconButton>
            <IconButton size="1" variant="soft" color="gray" aria-label="Aumentar a letra" title="Aumentar a letra (+)" disabled={fontStep >= FONT_SIZES.length - 1} onClick={() => resize(1)}>
              <span className="font-step">A</span>
            </IconButton>
          </Flex>
          <Flex align="center" gap="1">
            <IconButton size="1" variant="soft" color="gray" aria-label="Resposta anterior" title="Resposta anterior (←)" disabled={current <= 0} onClick={() => go(current - 1)}>
              <ChevronLeftIcon />
            </IconButton>
            <Text size="1" color="gray" className="tabular answer-count">
              {answers.length ? `${current + 1} de ${answers.length}` : "0 de 0"}
            </Text>
            <IconButton size="1" variant="soft" color="gray" aria-label="Próxima resposta" title="Próxima resposta (→)" disabled={current >= last} onClick={() => go(current + 1)}>
              <ChevronRightIcon />
            </IconButton>
          </Flex>
          <Text as="label" size="1" color="gray" title="Seguir sempre a pergunta mais nova (End)">
            <Flex gap="1" align="center">
              <Switch size="1" checked={follow} onCheckedChange={toggleFollow} />
              Acompanhar
            </Flex>
          </Text>
        </Flex>

        {holding && (
          <Flex align="center" gap="2" className="held-notice">
            <Text size="1" color="gray" className="grow truncate">
              {current < last ? "Resposta nova pronta" : "Nova pergunta, preparando"}
              {question ? `: ${tail(question.question, 10)}` : ""}
            </Text>
            {current < last && (
              <Button size="1" variant="soft" onClick={release}>
                Ver
              </Button>
            )}
          </Flex>
        )}

        {late && answer && !pending && late.turn === answer.turn && (
          <Flex align="center" gap="2" className="held-notice">
            <Text size="1" color="gray" className="grow">
              A pergunta continuou depois desta resposta. Há uma versão com ela inteira.
            </Text>
            <Button size="1" variant="soft" onClick={onUseLate}>
              Ver
            </Button>
          </Flex>
        )}

        {pending ? (
          <>
            <Text as="p" size="2" className="answer-question live-question">
              {tail(question.question)}
            </Text>
            <Text size="2" color="gray" className="preparing">
              preparando a resposta…
            </Text>
          </>
        ) : answer ? (
          <>
            <Text as="p" size="2" className="answer-question asked">
              {tail(questionText ?? "")}
            </Text>
            <div className="answer-scroll" ref={scroller}>
              {/* A chave muda só com a pergunta: o texto que vai chegando não pisca. */}
              <div className="balloon-text" key={answer.turn} style={{ fontSize: FONT_SIZES[fontStep] }}>
                <Rich text={answer.text} spoken={live ? spoken : null} />
                {!answer.done && <span className="typing" aria-label="chegando" />}
              </div>
            </div>
          </>
        ) : (
          <Text size="2" color="gray">
            {waiting ? "ouvindo…" : "A resposta aparece quando o entrevistador perguntar."}
          </Text>
        )}

        {answer && !pending && current === last && answer.done && (
          <Flex align="center" gap="2">
            <Button size="1" variant="soft" color="gray" disabled={redoing} onClick={() => redo(true)}>
              Mais curta
            </Button>
            <Button size="1" variant="soft" color="gray" disabled={redoing} onClick={() => redo(false)}>
              Refazer
            </Button>
            {redoing && (
              <Text size="1" color="gray" className="preparing">
                refazendo…
              </Text>
            )}
          </Flex>
        )}

        {behind && (
          <Flex align="center" gap="2">
            <Badge color="orange" variant="soft">
              {last - current === 1 ? "1 pergunta nova" : `${last - current} perguntas novas`}
            </Badge>
            <Button size="1" variant="soft" onClick={() => toggleFollow(true)}>
              Ir pra atual
            </Button>
          </Flex>
        )}
      </Flex>
    </Card>
  );
});
