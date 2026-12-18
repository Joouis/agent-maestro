import { Button } from "@/components/ui/button";
import {
  ArrowUpRight,
  Blocks,
  ChevronRight,
  CornerDownLeft,
  Files,
  Folder,
  GitBranch,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Search,
  ShieldAlert,
} from "lucide-react";

function CommandPalettePreview() {
  return (
    <div
      aria-hidden="true"
      className="overflow-hidden rounded-xl border border-slate-700 bg-[#101620] sm:mr-12"
    >
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-slate-700/70 bg-[#171e2a] px-3 py-2.5 text-xs font-medium text-slate-300">
        <div className="flex gap-1.5">
          <span className="size-2 rounded-full bg-red-400" />
          <span className="size-2 rounded-full bg-amber-300" />
          <span className="size-2 rounded-full bg-emerald-400" />
        </div>
        <span>
          login.ts — <span className="sm:hidden">VS Code</span>
          <span className="hidden sm:inline">Visual Studio Code</span>
        </span>
        <div className="hidden justify-end gap-2 text-slate-400 sm:flex">
          <PanelLeft className="size-3.5" />
          <PanelBottom className="size-3.5" />
          <PanelRight className="size-3.5" />
        </div>
      </div>
      <div className="flex">
        <div className="hidden flex-col items-center gap-5 border-r border-slate-700/60 px-3 py-5 text-slate-400 sm:flex">
          <Files className="size-5 text-slate-200" strokeWidth={1.5} />
          <Search className="size-5" strokeWidth={1.5} />
          <GitBranch className="size-5" strokeWidth={1.5} />
          <Blocks className="size-5" strokeWidth={1.5} />
        </div>
        <div className="mx-2 my-4 min-w-0 flex-1 rounded-lg bg-[#202939] p-1.5 text-[0.8125rem] font-medium leading-5 shadow-lg [container-type:inline-size] sm:m-5 sm:text-sm">
          <div className="mb-1.5 flex items-center rounded border border-blue-400 bg-[#101722] px-2 py-1.5">
            <ChevronRight className="mr-1 size-4 shrink-0 text-blue-300" />
            <span>
              Agent Maestro: Configure
              <span className="ml-px inline-block h-4 w-px bg-blue-200 align-text-bottom" />
            </span>
          </div>
          {["Claude Code", "Codex", "Gemini CLI"].map((name, i) => (
            <div
              key={name}
              className={`flex items-center gap-1 rounded px-2 py-1.5 ${i === 0 ? "bg-[#164978] text-white" : "text-slate-200"}`}
            >
              <span>
                <span className="hidden font-normal opacity-80 [@container(min-width:23rem)]:inline">
                  Agent Maestro:{" "}
                </span>
                <span className={i === 0 ? "text-sky-200" : "text-blue-300"}>
                  Configure
                </span>{" "}
                {name} Settings
              </span>
              {i === 0 && (
                <CornerDownLeft className="ml-auto size-3.5 shrink-0" />
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function SetupPreview() {
  return (
    <figure className="mx-auto w-full max-w-xl min-w-0 select-none text-xs sm:text-sm">
      <figcaption className="sr-only">
        VS Code shows the Claude Code setup command. In Podium, Claude is
        waiting for approval to run a test for a login redirect loop.
      </figcaption>
      <CommandPalettePreview />
      <div
        aria-hidden="true"
        className="ml-auto mt-3 w-full max-w-xs space-y-2.5 rounded-2xl border border-[#7c86ff]/30 bg-slate-900 p-4 shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-slate-700/70 pb-3">
          <img src="/logo.svg" alt="" width="20" height="20" />
          <span className="font-newsreader">Podium</span>
          <span className="ml-auto text-xs font-medium text-slate-300">
            Needs you · 2
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-300">
          Claude CLI <Folder className="size-3.5" /> web
        </div>
        <div className="text-sm font-semibold">Fix the login redirect loop</div>
        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
          <ShieldAlert className="size-3.5 text-[#a3b3ff]" strokeWidth={2.15} />
          Approval needed
        </div>
        <code className="block break-words rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs leading-relaxed text-slate-200">
          pnpm test login.test.ts
        </code>
        <div className="grid grid-cols-2 items-center gap-2 text-center text-xs font-medium">
          <span className="rounded-lg bg-emerald-400 py-2.5 text-emerald-950">
            Allow once
          </span>
          <span className="rounded-lg border border-slate-700 py-2.5">
            Decline
          </span>
        </div>
      </div>
    </figure>
  );
}

const Hero = () => (
  <section className="mx-auto grid max-w-[1320px] items-center gap-10 px-5 pb-16 pt-28 sm:px-10 lg:min-h-[95svh] lg:grid-cols-2 lg:gap-12 lg:pb-20 lg:pt-36">
    <div className="mx-auto min-w-0 max-w-xl">
      <h1 className="text-[clamp(1.75rem,8.5vw,3.75rem)] font-[650] leading-[1.06] tracking-[-0.038em] lg:text-[clamp(2.75rem,4.75vw,4rem)]">
        Your coding agents,{" "}
        <span className="font-newsreader block pt-[0.08em] text-[1.12em] leading-[1.08] tracking-[-0.03em] text-blue-300">
          in concert.
        </span>
      </h1>
      <div className="mt-6 max-w-lg space-y-3 text-base leading-relaxed text-slate-300 sm:text-lg">
        <p>
          Connect Claude Code, Codex and Gemini CLI to GitHub Copilot models
          from the VS Code Command Palette.
        </p>
        <p>
          Podium brings your sessions together, even across model providers.
          Review requests and reply from your phone.
        </p>
      </div>
      <div className="mt-7 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button
          size="lg"
          asChild
          className="max-w-full bg-blue-400 px-5 text-slate-950 hover:bg-blue-300"
        >
          <a
            href="https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro"
            target="_blank"
            rel="noopener noreferrer"
          >
            Install for VS Code <ArrowUpRight className="size-4" />
          </a>
        </Button>
        <Button variant="ghost" asChild>
          <a
            href="https://open-vsx.org/extension/Joouis/agent-maestro"
            target="_blank"
            rel="noopener noreferrer"
          >
            Open VSX <ArrowUpRight className="size-4" />
          </a>
        </Button>
      </div>
      <div className="mt-7 space-y-1 text-sm text-slate-300">
        <p className="font-semibold text-foreground">Local API proxy</p>
        <p>Compatible with OpenAI, Anthropic and Gemini APIs.</p>
      </div>
    </div>
    <SetupPreview />
  </section>
);

export default Hero;
