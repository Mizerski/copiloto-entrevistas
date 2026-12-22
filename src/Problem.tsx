// Aba Problema: tira um print da tela e mostra a resolução pra conduzir em voz alta.
// O backend manda o texto em streaming (evento `problema`); aqui ele vira seções,
// código e, quando é arquitetura, o desenho.

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button, Callout, Card, Flex, Kbd, Spinner, Text, TextField } from "@radix-ui/themes";
import { CameraIcon, ExclamationTriangleIcon, PlusIcon } from "@radix-ui/react-icons";
import type { SolveEvent } from "./types";

type Entry = {
  id: number;
  followUp: boolean;
  image: string | null;
  text: string;
  done: boolean;
  error?: string;
};

type Block =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "code"; lang: string; text: string; closed: boolean };

/** Markdown simples: títulos, parágrafos, listas e blocos cercados. Um bloco ainda sem
 * o fechamento (texto chegando) já aparece como código. */
function parse(markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = markdown.replace(/\r/g, "").split("\n");
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```\s*([\w+#-]*)/);
    if (fence) {
      flush();
      const body: string[] = [];
      let closed = false;
      for (i++; i < lines.length; i++) {
        if (/^\s*```\s*$/.test(lines[i])) {
          closed = true;
          break;
        }
        body.push(lines[i]);
      }
      blocks.push({ kind: "code", lang: fence[1].toLowerCase(), text: body.join("\n"), closed });
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", text: heading[1].trim() });
      continue;
    }
    const item = line.match(/^\s*(?:(\d+)[.)]|[-*•])\s+(.*)$/);
    if (item) {
      flush();
      const ordered = item[1] !== undefined;
      const last = blocks[blocks.length - 1];
      if (last?.kind === "list" && last.ordered === ordered) last.items.push(item[2]);
      else blocks.push({ kind: "list", ordered, items: [item[2]] });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    // Linha recuada depois de um item continua o item.
    const last = blocks[blocks.length - 1];
    if (/^\s+/.test(line) && !paragraph.length && last?.kind === "list") {
      last.items[last.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/** `código`, **negrito** e o resto como texto. */
function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\*\*.+?\*\*|`[^`\n]+`)/g).map((part, i) => {
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4)
          return <strong key={i}>{part.slice(2, -2)}</strong>;
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return <code key={i}>{part.slice(1, -1)}</code>;
        return part.replace(/\*\*/g, "");
      })}
    </>
  );
}

let diagramCount = 0;

/** O desenho da arquitetura. Se o Mermaid não entender o texto, fica o texto. */
function Diagram({ code }: { code: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    (async () => {
      try {
        const { default: mermaid } = await import("mermaid");
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          // As cores do app: caixas de vidro escuro com contorno laranja.
          theme: "base",
          themeVariables: {
            darkMode: true,
            background: "transparent",
            primaryColor: "#2b2421",
            primaryBorderColor: "#f77f1e",
            primaryTextColor: "#eeeeec",
            secondaryColor: "#3a2a22",
            tertiaryColor: "#221d1b",
            lineColor: "#b5b3ad",
            fontFamily: "Poppins, Segoe UI, sans-serif",
            fontSize: "13px",
          },
          flowchart: { useMaxWidth: true },
        });
        if (!(await mermaid.parse(code, { suppressErrors: true }))) throw new Error("diagrama inválido");
        const { svg } = await mermaid.render(`desenho-${++diagramCount}`, code);
        if (!cancelled) setSvg(svg);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code]);

  if (failed) {
    return (
      <pre>
        <code>{code}</code>
      </pre>
    );
  }
  if (!svg) {
    return (
      <Flex align="center" gap="2" py="2">
        <Spinner size="1" />
        <Text size="2" color="gray">
          Desenhando…
        </Text>
      </Flex>
    );
  }
  return <div className="diagram" dangerouslySetInnerHTML={{ __html: svg }} />;
}

function CodeBlock({ block }: { block: Extract<Block, { kind: "code" }> }) {
  const [copied, setCopied] = useState(false);
  if (block.lang === "mermaid") {
    // Só desenha com o bloco fechado: pela metade o Mermaid não entende.
    return block.closed ? (
      <Diagram code={block.text} />
    ) : (
      <Flex align="center" gap="2" py="2">
        <Spinner size="1" />
        <Text size="2" color="gray">
          Montando o desenho…
        </Text>
      </Flex>
    );
  }
  return (
    <div className="code-block">
      <pre>
        <code>{block.text}</code>
      </pre>
      {block.closed && (
        <Button
          size="1"
          variant="ghost"
          color="gray"
          className="copy"
          onClick={() => {
            navigator.clipboard.writeText(block.text).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? "Copiado" : "Copiar"}
        </Button>
      )}
    </div>
  );
}

/** A seção que a pessoa fala logo de cara ganha destaque. */
function isSayFirst(title: string) {
  return /diga primeiro/i.test(title);
}

function Solved({ text }: { text: string }) {
  const sections: { title: string; blocks: Block[] }[] = [];
  for (const block of parse(text)) {
    if (block.kind === "heading") sections.push({ title: block.text, blocks: [] });
    else {
      if (!sections.length) sections.push({ title: "", blocks: [] });
      sections[sections.length - 1].blocks.push(block);
    }
  }
  return (
    <div className="solution">
      {sections.map((section, i) => (
        <section key={i} className={isSayFirst(section.title) ? "say-first" : undefined}>
          {section.title && <h3>{section.title}</h3>}
          {section.blocks.map((block, j) => {
            if (block.kind === "code") return <CodeBlock key={j} block={block} />;
            if (block.kind === "list") {
              const List = block.ordered ? "ol" : "ul";
              return (
                <List key={j}>
                  {block.items.map((item, k) => (
                    <li key={k}>
                      <Inline text={item} />
                    </li>
                  ))}
                </List>
              );
            }
            if (block.kind === "paragraph")
              return (
                <p key={j}>
                  <Inline text={block.text} />
                </p>
              );
            return null;
          })}
        </section>
      ))}
    </div>
  );
}

function EntryCard({ entry }: { entry: Entry }) {
  return (
    <Card size="2">
      <Flex direction="column" gap="2">
        {entry.followUp && (
          <Text size="1" color="gray" weight="medium">
            Continuação
          </Text>
        )}
        {entry.text ? (
          <Solved text={entry.text} />
        ) : entry.error ? null : (
          <Flex align="center" gap="2">
            <Spinner size="1" />
            <Text size="2" color="gray">
              Lendo a tela e pensando…
            </Text>
          </Flex>
        )}
        {entry.error && (
          <Callout.Root color="red" size="1">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>Não deu pra resolver: {entry.error}</Callout.Text>
          </Callout.Root>
        )}
        {entry.image && (
          <details className="disclosure shot">
            <summary>Ver o print enviado</summary>
            <img src={entry.image} alt="Print da tela enviado" />
          </details>
        )}
      </Flex>
    </Card>
  );
}

export function Problem({ windowHidden, onOpen }: {
  /** A janela já está fora da captura de tela (opção "Esconder do compartilhamento"). */
  windowHidden: boolean;
  /** Um pedido começou: a aba deve aparecer. */
  onOpen: () => void;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [note, setNote] = useState("");
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = capturing || entries.some((e) => !e.done && !e.error);
  const canFollowUp = entries.some((e) => e.done && e.text);

  // Os atalhos globais chamam a versão mais nova sem reinscrever o ouvinte.
  const latest = useRef({ note, windowHidden, canFollowUp, onOpen });
  latest.current = { note, windowHidden, canFollowUp, onOpen };

  const solve = useCallback(async (followUp: boolean) => {
    const now = latest.current;
    now.onOpen();
    setError(null);
    setCapturing(true);
    try {
      await invoke("solve_screen", {
        note: now.note.trim() || null,
        followUp: followUp && now.canFollowUp,
        hideWindow: !now.windowHidden,
      });
    } catch (e) {
      setError(String(e));
    } finally {
      setCapturing(false);
    }
  }, []);

  useEffect(() => {
    const offEvents = listen<SolveEvent>("problema", ({ payload: e }) => {
      if (e.kind === "started") {
        const entry: Entry = { id: e.id, followUp: e.followUp, image: e.image, text: "", done: false };
        setEntries((prev) => (e.followUp ? [...prev.filter((p) => p.done && p.text), entry] : [entry]));
      } else if (e.kind === "text") {
        setEntries((prev) => prev.map((p) => (p.id === e.id ? { ...p, text: e.text, done: e.done } : p)));
      } else {
        setEntries((prev) => prev.map((p) => (p.id === e.id ? { ...p, done: true, error: e.message } : p)));
      }
    });
    const offShortcut = listen<boolean>("atalho-problema", ({ payload: followUp }) => {
      solve(followUp);
    });
    return () => {
      offEvents.then((f) => f());
      offShortcut.then((f) => f());
    };
  }, [solve]);

  return (
    <Flex direction="column" gap="3">
      <Card size="2">
        <Flex direction="column" gap="3">
          <Text as="p" size="2" color="gray">
            Tira um print do monitor onde está o mouse e monta a resolução com o que foi dito na entrevista. A janela
            do copiloto não sai no print.
          </Text>
          <TextField.Root
            placeholder="Detalhe opcional, ex.: em Python, sem recursão"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <Flex gap="2" wrap="wrap" align="center">
            <Button onClick={() => solve(false)} loading={capturing} disabled={busy}>
              <CameraIcon /> Resolver a tela
            </Button>
            <Button variant="soft" onClick={() => solve(true)} disabled={busy || !canFollowUp}>
              <PlusIcon /> Continuar
            </Button>
          </Flex>
          <Text as="p" size="1" color="gray">
            De qualquer lugar: <Kbd>Ctrl+Alt+S</Kbd> problema novo, <Kbd>Ctrl+Alt+D</Kbd> continua o mesmo (o
            entrevistador mudou algo ou a tela avançou).
          </Text>
        </Flex>
      </Card>

      {error && (
        <Callout.Root color="red" size="1">
          <Callout.Icon>
            <ExclamationTriangleIcon />
          </Callout.Icon>
          <Callout.Text>{error}</Callout.Text>
        </Callout.Root>
      )}

      {entries.map((entry) => (
        <EntryCard key={entry.id} entry={entry} />
      ))}
    </Flex>
  );
}
