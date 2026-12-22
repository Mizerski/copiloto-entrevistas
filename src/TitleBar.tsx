// A barra de cima da janela. A do Windows fica desligada: esta segue a cara do app e
// serve de alça pra arrastar.

import { Cross2Icon, MinusIcon, SquareIcon } from "@radix-ui/react-icons";
import { getCurrentWindow } from "@tauri-apps/api/window";

const inTauri = "__TAURI_INTERNALS__" in window;

function act(action: "minimize" | "toggleMaximize" | "close") {
  if (!inTauri) return;
  getCurrentWindow()[action]().catch(() => {});
}

export function TitleBar({ recording = false }: { recording?: boolean }) {
  return (
    <header className="titlebar no-print" data-tauri-drag-region>
      <span className="titlebar-mark" aria-hidden />
      <span className="titlebar-name">Copiloto</span>
      {recording && (
        <span className="titlebar-state">
          <span className="rec-dot" /> Gravando
        </span>
      )}
      <span className="grow" />
      <button type="button" className="titlebar-button" aria-label="Minimizar" title="Minimizar" onClick={() => act("minimize")}>
        <MinusIcon />
      </button>
      <button type="button" className="titlebar-button" aria-label="Maximizar ou restaurar" title="Maximizar" onClick={() => act("toggleMaximize")}>
        <SquareIcon />
      </button>
      <button type="button" className="titlebar-button close" aria-label="Fechar" title="Fechar" onClick={() => act("close")}>
        <Cross2Icon />
      </button>
    </header>
  );
}
