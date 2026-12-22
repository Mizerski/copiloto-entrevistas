// Modo código: acompanha um projeto Rust enquanto você programa. A cada salvamento o
// backend roda `cargo check`; aqui aparecem os erros, cada um com a explicação da LLM
// chegando em streaming.

import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { Badge, Box, Button, Callout, Card, Flex, Spinner, Switch, Text, TextField } from "@radix-ui/themes";
import { CheckCircledIcon, ExclamationTriangleIcon, ReloadIcon } from "@radix-ui/react-icons";
import { Section } from "./ui";
import type { CodeEvent, Diagnostic, LlmSettings } from "./types";

const DIR_KEY = "copiloto.pasta-rust";

type Status =
  | { state: "idle" }
  | { state: "checking"; previous: Status }
  | { state: "checked"; ok: boolean; errors: number; warnings: number; ms: number; at: number }
  | { state: "failed"; message: string };

type Explanation = { text: string; done: boolean; error?: string };

function loadDir() {
  try {
    return localStorage.getItem(DIR_KEY) ?? "";
  } catch {
    return "";
  }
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

/** Parágrafos e blocos ```rust. Um bloco ainda sem o fechamento (texto chegando) já
 * aparece como código. */
function Explained({ text }: { text: string }) {
  const parts = text.split(/```[\w-]*\n?/);
  return (
    <div className="explanation">
      {parts.map((part, i) =>
        i % 2 ? (
          <pre key={i}>
            <code>{part.replace(/\n$/, "")}</code>
          </pre>
        ) : (
          part
            .split(/\n\s*\n/)
            .map((p) => p.trim())
            .filter(Boolean)
            .map((p, j) => (
              <p key={`${i}-${j}`}>
                <Inline text={p} />
              </p>
            ))
        ),
      )}
    </div>
  );
}

function where(d: Diagnostic) {
  if (!d.file) return null;
  return `${d.file}${d.line ? `:${d.line}` : ""}${d.column ? `:${d.column}` : ""}`;
}

function DiagnosticCard({ d, explanation }: { d: Diagnostic; explanation?: Explanation }) {
  const isError = d.level === "error";
  return (
    <Card size="2">
      <Flex direction="column" gap="2">
        <Flex align="center" gap="2" wrap="wrap">
          <Badge color={isError ? "red" : "amber"} variant="soft">
            {isError ? "erro" : "aviso"}
            {d.code ? ` ${d.code}` : ""}
          </Badge>
          {where(d) && (
            <Text size="1" color="gray" className="tabular">
              {where(d)}
            </Text>
          )}
        </Flex>
        <Text size="2" weight="medium">
          <Inline text={d.message} />
        </Text>

        {explanation?.text ? (
          <Explained text={explanation.text} />
        ) : explanation?.error ? (
          <Text size="2" color="red">
            Não deu pra explicar: {explanation.error}
          </Text>
        ) : d.explained ? (
          <Flex align="center" gap="2">
            <Spinner size="1" />
            <Text size="2" color="gray">
              Explicando…
            </Text>
          </Flex>
        ) : null}

        <details className="disclosure compiler">
          <summary>
            <Text size="1" color="gray">
              Mensagem do compilador
            </Text>
          </summary>
          <pre>
            <code>{d.rendered.trimEnd()}</code>
          </pre>
        </details>
      </Flex>
    </Card>
  );
}

export function Code() {
  const [dir, setDir] = useState(loadDir);
  const [root, setRoot] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [status, setStatus] = useState<Status>({ state: "idle" });
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [explanations, setExplanations] = useState<Record<string, Explanation>>({});
  const [startError, setStartError] = useState<string | null>(null);
  const [llm, setLlm] = useState<LlmSettings | null>(null);
  const [onTop, setOnTop] = useState(false);

  useEffect(() => {
    invoke<LlmSettings>("llm_settings").then(setLlm).catch(() => {});
    const off = listen<CodeEvent>("codigo", ({ payload: e }) => {
      if (e.kind === "checking") setStatus((s) => (s.state === "checking" ? s : { state: "checking", previous: s }));
      else if (e.kind === "checked") {
        setStatus({ state: "checked", ok: e.ok, errors: e.errors, warnings: e.warnings, ms: e.ms, at: Date.now() });
        setDiagnostics(e.diagnostics);
        // Só as explicações dos erros que continuam.
        setExplanations((prev) =>
          Object.fromEntries(Object.entries(prev).filter(([id]) => e.diagnostics.some((d) => d.id === id))),
        );
      } else if (e.kind === "explanation") {
        setExplanations((prev) => ({ ...prev, [e.id]: { text: e.text, done: e.done } }));
      } else if (e.kind === "explanationError") {
        setExplanations((prev) => ({ ...prev, [e.id]: { text: "", done: true, error: e.message } }));
      } else if (e.kind === "error") {
        setStatus({ state: "failed", message: e.message });
        setDiagnostics([]);
      }
    });
    return () => {
      off.then((f) => f());
    };
  }, []);

  async function chooseDir() {
    const picked = await open({ directory: true, defaultPath: dir || undefined });
    if (typeof picked !== "string") return;
    setDir(picked);
    try {
      localStorage.setItem(DIR_KEY, picked);
    } catch {
      // Sem armazenamento, a pasta só vale até fechar o app.
    }
  }

  async function start() {
    setStarting(true);
    setStartError(null);
    setDiagnostics([]);
    setExplanations({});
    setStatus({ state: "idle" });
    try {
      setRoot(await invoke<string>("start_code_watch", { dir }));
    } catch (e) {
      setStartError(String(e));
    } finally {
      setStarting(false);
    }
  }

  async function stop() {
    await invoke("stop_code_watch");
    setRoot(null);
    setStatus({ state: "idle" });
  }

  async function toggleOnTop(value: boolean) {
    await getCurrentWindow().setAlwaysOnTop(value);
    setOnTop(value);
  }

  const errors = diagnostics.filter((d) => d.level === "error");
  const warnings = diagnostics.filter((d) => d.level === "warning");
  const shown = status.state === "checking" ? status.previous : status;
  const provider = llm ? `${llm.live.provider === "anthropic" ? "Anthropic" : "o provedor configurado"} (${llm.live.model})` : "a LLM configurada";

  return (
    <Flex direction="column" gap="3">
      <Section
        title="Projeto Rust"
        description="Escolha a pasta do projeto. A cada vez que você salvar um arquivo, o app roda cargo check e explica os erros."
      >
        <Flex gap="2">
          <Box className="grow" minWidth="0">
            <TextField.Root
              value={dir}
              placeholder="C:\\projetos\\meu-projeto"
              onChange={(e) => setDir(e.target.value)}
              disabled={root !== null}
            />
          </Box>
          <Button variant="soft" color="gray" onClick={chooseDir} disabled={root !== null}>
            Escolher pasta
          </Button>
        </Flex>
        <Flex gap="2" align="center" wrap="wrap">
          {root === null ? (
            <Button onClick={start} disabled={!dir.trim() || starting} loading={starting}>
              Acompanhar
            </Button>
          ) : (
            <>
              <Button color="gray" variant="soft" onClick={stop}>
                Parar
              </Button>
              <Button variant="soft" onClick={() => invoke("check_code_now")} disabled={status.state === "checking"}>
                <ReloadIcon /> Verificar agora
              </Button>
            </>
          )}
          <Text as="label" size="2">
            <Flex gap="2" align="center">
              <Switch size="1" checked={onTop} onCheckedChange={toggleOnTop} />
              Sempre no topo
            </Flex>
          </Text>
        </Flex>
        {root && (
          <Text size="1" color="gray">
            Acompanhando {root}
          </Text>
        )}
        <Text size="1" color="gray">
          A compilação roda neste computador. A mensagem de cada erro e as linhas em volta dele vão pra {provider}{" "}
          (o mesmo modelo das respostas ao vivo).
        </Text>
        {startError && (
          <Callout.Root color="red" size="1">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>{startError}</Callout.Text>
          </Callout.Root>
        )}
      </Section>

      {root && (
        <Flex align="center" gap="2" wrap="wrap">
          {status.state === "checking" && (
            <Badge size="2" color="gray" variant="soft">
              <Spinner size="1" /> Compilando…
            </Badge>
          )}
          {shown.state === "checked" &&
            (shown.ok ? (
              <Badge size="2" color="green" variant="soft">
                <CheckCircledIcon /> Compila sem erros
              </Badge>
            ) : (
              <Badge size="2" color="red" variant="soft">
                {shown.errors === 1 ? "1 erro" : `${shown.errors} erros`}
              </Badge>
            ))}
          {shown.state === "checked" && shown.warnings > 0 && (
            <Badge size="2" color="amber" variant="soft">
              {shown.warnings === 1 ? "1 aviso" : `${shown.warnings} avisos`}
            </Badge>
          )}
          {shown.state === "checked" && (
            <Text size="1" color="gray" className="tabular">
              cargo check em {(shown.ms / 1000).toFixed(1)} s, às {new Date(shown.at).toLocaleTimeString()}
            </Text>
          )}
        </Flex>
      )}

      {root && status.state === "failed" && (
        <Callout.Root color="red" size="1">
          <Callout.Icon>
            <ExclamationTriangleIcon />
          </Callout.Icon>
          <Callout.Text>
            O cargo falhou antes de compilar:
            <pre className="compiler-failure">{status.message}</pre>
          </Callout.Text>
        </Callout.Root>
      )}

      {root && errors.length > 0 && errors.some((d) => !d.explained) && (
        <Text size="1" color="gray">
          Os primeiros erros ganham explicação; os outros costumam sumir quando eles são corrigidos.
        </Text>
      )}

      {errors.map((d) => (
        <DiagnosticCard key={d.id} d={d} explanation={explanations[d.id]} />
      ))}

      {warnings.length > 0 && (
        <details className="disclosure">
          <summary>
            <Text size="2" color="gray">
              {warnings.length === 1 ? "1 aviso" : `${warnings.length} avisos`} (não impedem de compilar)
            </Text>
          </summary>
          <Flex direction="column" gap="2" mt="2">
            {warnings.map((d) => (
              <DiagnosticCard key={d.id} d={d} />
            ))}
          </Flex>
        </details>
      )}
    </Flex>
  );
}
