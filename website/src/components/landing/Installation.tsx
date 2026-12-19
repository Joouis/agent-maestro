import { Button } from "@/components/ui/button";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";

const Installation = () => {
  const [copyState, setCopyState] = useState<
    "ready" | "copying" | "copied" | "failed"
  >("ready");
  const command = "ext install Joouis.agent-maestro";

  useEffect(() => {
    if (copyState !== "copied") return;
    const timer = window.setTimeout(() => setCopyState("ready"), 2000);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const handleCopy = async () => {
    setCopyState("copying");
    try {
      await navigator.clipboard.writeText(command);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  return (
    <section
      id="installation"
      aria-labelledby="install-title"
      className="install"
    >
      <div className="page-section grid items-center gap-9 lg:grid-cols-2 lg:gap-16">
        <div>
          <h2 id="install-title" className="section-heading">
            Install Agent Maestro
          </h2>
          <p className="section-copy mt-4 max-w-lg">
            Use VS Code 1.142 or later. Open your project and keep the window
            running while you use Agent Maestro.
          </p>
          <div className="mt-7 flex flex-wrap items-center gap-3">
            <Button
              asChild
              size="lg"
              className="bg-blue-400 px-5 text-slate-950 hover:bg-blue-300"
            >
              <a href="https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro">
                VS Code Marketplace <ArrowUpRight aria-hidden="true" />
              </a>
            </Button>
            <Button
              variant="outline"
              size="lg"
              asChild
              className="px-5 hover:bg-slate-800"
            >
              <a href="https://open-vsx.org/extension/Joouis/agent-maestro">
                Open VSX <ArrowUpRight aria-hidden="true" />
              </a>
            </Button>
          </div>
        </div>
        <div className="min-w-0 text-sm text-slate-300">
          <p>
            Or paste this into VS Code Quick Open (<kbd>Ctrl+P</kbd> or{" "}
            <kbd>⌘P</kbd>).
          </p>
          <div className="mt-3 flex items-center justify-between gap-1 rounded-xl border border-slate-700 bg-slate-900 py-2 pl-3 pr-2 sm:pl-5">
            <code className="min-w-0 select-all break-words text-xs text-foreground sm:text-sm">
              <span className="text-blue-300">ext install</span>{" "}
              Joouis.agent-maestro
            </code>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Copy installation command"
              disabled={copyState === "copying"}
              onClick={handleCopy}
              className="size-11 shrink-0 hover:bg-slate-800"
            >
              {copyState === "copied" ? (
                <Check className="text-emerald-400" />
              ) : (
                <Copy />
              )}
            </Button>
          </div>
          <p
            role="status"
            className={
              copyState === "failed" ? "mt-3 text-foreground" : "sr-only"
            }
          >
            {copyState === "failed"
              ? "Couldn’t copy. Select the command above and copy it manually."
              : copyState === "copied"
                ? "Installation command copied."
                : ""}
          </p>
          <p className="mt-4 leading-relaxed">
            Then open the Command Palette and search for{" "}
            <strong className="font-medium text-white">Agent Maestro</strong> to
            configure a client or set up Podium Anywhere.
          </p>
        </div>
      </div>
    </section>
  );
};

export default Installation;
