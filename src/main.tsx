import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { flushSync } from "react-dom";
import "@fontsource/poppins/400.css";
import "@fontsource/poppins/400-italic.css";
import "@fontsource/poppins/500.css";
import "@fontsource/poppins/600.css";
import "@radix-ui/themes/styles.css";
import "./theme.css";
import { Theme } from "@radix-ui/themes";
import App from "./App";

/** O app é sempre escuro. Só o parecer impresso sai no claro, pra não gastar tinta. */
function usePrinting() {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    // Precisa estar aplicado antes de o navegador montar a página impressa.
    const before = () => flushSync(() => setPrinting(true));
    const after = () => setPrinting(false);
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, []);
  return printing;
}

function Root() {
  const printing = usePrinting();
  return (
    <Theme
      appearance={printing ? "light" : "dark"}
      accentColor="orange"
      grayColor="sand"
      radius="full"
      scaling="105%"
      panelBackground="translucent"
    >
      <div className="shell">
        <App />
      </div>
    </Theme>
  );
}

async function main() {
  // Fora do Tauri (navegador comum, em desenvolvimento), simula o backend.
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    const { installDevMock } = await import("./devMock");
    installDevMock();
  }
  // No app a janela é transparente; no navegador o fundo precisa ser fechado.
  if ("__TAURI_INTERNALS__" in window) document.documentElement.classList.add("tauri");
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <Root />
    </React.StrictMode>,
  );
}

main();
