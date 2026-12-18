import { Button } from "@/components/ui/button";
import {
  ArrowUpRight,
  ChevronRight,
  CornerDownLeft,
  Folder,
  PanelsTopLeft,
  Settings2,
  ShieldAlert,
} from "lucide-react";

function SetupPreview() {
  return (
    <figure className="mx-auto w-full max-w-xl min-w-0 select-none text-xs sm:text-sm">
      <figcaption className="sr-only">
        Example showing the Claude Code setup command in VS Code and a request
        to check release notes in Podium.
      </figcaption>
      <div
        aria-hidden="true"
        className="rounded-2xl border border-slate-700/70 bg-slate-900 p-2 pb-4 shadow-xl sm:mr-12"
      >
        <div className="-mx-2 mb-2 flex items-center gap-2 border-b border-slate-700/70 px-4 pb-3 pt-1.5">
          <PanelsTopLeft className="size-4" /> VS Code
          <span className="ml-auto text-xs text-slate-400">
            Command Palette
          </span>
        </div>
        <div className="mb-1.5 flex items-center gap-2 rounded-lg border border-blue-400/70 bg-slate-950/70 px-2 py-2.5">
          <ChevronRight className="size-4 shrink-0" />
          Agent Maestro: Configure
        </div>
        {["Claude Code", "Codex", "Gemini CLI"].map((name, i) => (
          <div
            key={name}
            className={`flex items-center gap-2 rounded-lg px-2.5 py-2 ${i === 0 ? "bg-blue-500/25 text-white" : "text-slate-300"}`}
          >
            <Settings2 className="size-4 shrink-0" />
            Configure {name} Settings
            {i === 0 && <CornerDownLeft className="ml-auto size-4 shrink-0" />}
          </div>
        ))}
      </div>
      <div
        aria-hidden="true"
        className="ml-auto mt-3 w-full max-w-xs space-y-2.5 rounded-2xl border border-[#7c86ff]/30 bg-slate-900 p-4 shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-slate-700/70 pb-3 font-semibold">
          <img src="/logo.svg" alt="" width="20" height="20" />
          Podium
          <span className="ml-auto text-xs font-medium text-slate-300">
            Needs you · 2
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-300">
          Claude CLI <Folder className="size-3.5" /> docs
        </div>
        <div className="text-sm font-semibold">Review release notes</div>
        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
          <ShieldAlert className="size-3.5 text-[#a3b3ff]" strokeWidth={2.15} />
          Approval needed
        </div>
        <code className="block break-words rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs leading-relaxed text-slate-200">
          pnpm exec prettier --check
          <br />
          docs/release/section-1.md …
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
      <h1 className="text-[clamp(1.75rem,8.5vw,3.75rem)] font-bold leading-[1.06] tracking-[-0.045em] lg:text-[clamp(2.75rem,4.75vw,4rem)]">
        Your coding agents,
        <br />
        <span className="text-blue-300">in concert.</span>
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
