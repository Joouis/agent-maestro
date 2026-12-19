import { ArrowUpRight, ChevronRight, Command } from "lucide-react";
import { useState } from "react";

const clients = [
  {
    name: "Claude Code",
    setup:
      "Choose a Copilot model and save the settings for this project or your user account. Start a new Claude session.",
    podium:
      "Watch local sessions and start chats. For approvals in a session you started in Claude, enable the optional hook and turn on Away Mode.",
  },
  {
    name: "Codex",
    setup:
      "Pick a model. The command writes to ~/.codex/config.toml. Run codex in a new terminal to load the settings.",
    podium:
      "Watch sessions and start chats. On macOS, you can reply in an open CLI or Desktop thread when Podium confirms it’s ready.",
  },
  {
    name: "GitHub Copilot",
    setup: null,
    podium:
      "Watch CLI and Desktop sessions. Install the connector from Environment Doctor on the host, then allow it in Copilot to reply when a session is idle.",
  },
  {
    name: "Antigravity CLI",
    setup:
      "Review the user environment changes before confirming. They also affect other Gemini clients. Open a new terminal and run agy.",
    podium:
      "Watch an open terminal session and handle its approvals in the terminal. For direct control in Podium, start a new chat there.",
  },
  {
    name: "Gemini CLI",
    setup:
      "Select a model and choose project or user settings. Start a fresh Gemini CLI session in the configured directory.",
    podium: null,
  },
  {
    name: "Grok Build",
    setup:
      "Choose a model. The command updates the user config in your Grok home directory. Start a new Grok session.",
    podium: null,
  },
  {
    name: "Claude Desktop",
    setup:
      "The command writes Claude Desktop’s gateway configuration. Fully quit the app, reopen it and start a new conversation.",
    podium:
      "The Claude permission hook can forward eligible requests from local Claude Code sessions. Ordinary Claude Desktop chats stay in the app.",
  },
];

export default function Features() {
  const [selected, setSelected] = useState(0);
  const client = clients[selected];
  return (
    <section
      id="features"
      className="page-section"
      aria-labelledby="clients-title"
    >
      <h2 id="clients-title" className="section-heading">
        What works with{" "}
        <span className="font-newsreader text-blue-300">your client?</span>
      </h2>
      <p className="section-copy mt-4 max-w-2xl">
        Choose a client to see its setup command and Podium controls. You can
        keep your current model provider when you use Podium.
      </p>
      <div className="mt-8 grid min-w-0 gap-5 md:mt-12 md:grid-cols-[minmax(14rem,1fr)_2fr] md:gap-10 lg:gap-16">
        <select
          aria-label="Choose a client"
          value={selected}
          onChange={(e) => setSelected(Number(e.target.value))}
          className="min-h-12 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 text-base md:hidden"
        >
          {clients.map((entry, i) => (
            <option key={entry.name} value={i}>
              {entry.name}
            </option>
          ))}
        </select>
        <div
          role="group"
          aria-label="Choose a client"
          className="hidden flex-col self-start divide-y border-y md:flex"
        >
          {clients.map((entry, i) => (
            <button
              type="button"
              key={entry.name}
              aria-controls="client-details"
              aria-pressed={selected === i}
              onClick={() => setSelected(i)}
              className="group flex items-center justify-between gap-2 py-4 text-left font-medium text-slate-300 hover:text-white aria-pressed:text-blue-300 lg:text-lg"
            >
              {entry.name}
              <ChevronRight
                className="invisible size-4 group-aria-pressed:visible"
                aria-hidden="true"
              />
            </button>
          ))}
        </div>
        <div
          id="client-details"
          className="min-w-0 rounded-2xl border border-slate-700/80 bg-gradient-to-br from-[#12223a] to-[#0b1322] p-5 sm:p-8 lg:p-10"
          aria-live="polite"
          aria-atomic="true"
        >
          <h3 className="text-2xl font-semibold tracking-tight">
            {client.name}
          </h3>
          <h4 className="mt-6 font-semibold text-blue-300">
            GitHub Copilot models
          </h4>
          {client.setup ? (
            <>
              <span className="mt-3 block text-sm text-slate-300">
                In the VS Code Command Palette
              </span>
              <div className="mt-2 flex items-start gap-3 rounded-lg border border-blue-300/30 bg-background px-4 py-3">
                <Command
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 text-slate-400"
                />
                <code className="text-sm leading-6">
                  Agent Maestro: Configure {client.name} Settings
                </code>
              </div>
              <p className="mt-3 leading-relaxed text-slate-300">
                {client.setup}
              </p>
            </>
          ) : (
            <p className="mt-2 leading-relaxed text-slate-300">
              Copilot in VS Code supplies the models for the local API proxy.
              Copilot CLI and Desktop use their own sign-in.
            </p>
          )}
          <div className="my-6 border-t" />
          <h4 className="font-newsreader text-base text-blue-300">Podium</h4>
          <p className="mt-2 leading-relaxed text-slate-300">
            {client.podium ??
              "Podium doesn’t list " +
                client.name +
                " sessions. Keep the conversation and approvals in the original client."}
          </p>
        </div>
      </div>
      <div className="mt-8 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t pt-6 text-base text-slate-300">
        <p>The local proxy supports OpenAI, Anthropic and Gemini APIs.</p>
        <a
          href="https://github.com/Joouis/agent-maestro/blob/main/docs/llm-compatibility.md#request-examples"
          className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-blue-300 underline-offset-4 hover:underline"
        >
          See API examples{" "}
          <ArrowUpRight className="size-4" aria-hidden="true" />
        </a>
      </div>
    </section>
  );
}
