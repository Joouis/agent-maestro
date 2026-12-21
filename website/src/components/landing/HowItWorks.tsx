import { ArrowUpRight, Plus } from "lucide-react";

const questions = [
  {
    question: "Do I need a Copilot account?",
    answer:
      "To use the model proxy, sign in to GitHub Copilot in VS Code. Your account determines which models you can use and how much usage you have. Podium works independently with the providers your agents already use.",
  },
  {
    question: "Can I connect a tool that isn’t listed?",
    answer:
      "If it accepts a custom API endpoint, you can try the local proxy. It supports OpenAI Chat Completions and Responses, Anthropic Messages and Gemini requests. Podium reads sessions from Codex, Claude Code, GitHub Copilot and Antigravity CLI.",
  },
  {
    question: "What stays on my computer?",
    answer:
      "Your agent runs commands and changes files on the computer hosting the session. Podium streams history and file previews to your browser. Model requests go to the configured provider. If you use the proxy’s web search, Exa receives the query and page URLs.",
  },
  {
    question: "How do I connect my phone?",
    answer: (
      <>
        <ol className="list-decimal space-y-2 pl-5 marker:font-semibold marker:text-blue-300">
          <li>
            In VS Code, run{" "}
            <strong className="font-medium text-slate-100">
              Agent Maestro: Set Up Podium Anywhere
            </strong>
            .
          </li>
          <li>
            Save your Admin API Key and forward the port as{" "}
            <strong className="font-medium text-slate-100">Private</strong>.
          </li>
          <li>
            Scan the QR code on your phone and sign in with the same GitHub
            account you use in VS Code.
          </li>
          <li>Enter your Admin API Key in Podium.</li>
        </ol>
        <p className="mt-4 text-sm text-slate-400">
          Keep your computer awake and VS Code open.
        </p>
      </>
    ),
  },
  {
    question: "Can I reply to a session I started in a terminal?",
    answer:
      "Opening a session leaves the original client in control. Podium checks whether it can deliver a reply to that session. Some clients support approvals or live viewing only. Choose your client above for details.",
  },
  {
    question: "What changes when I upgrade from v2?",
    answer:
      "Version 3 retires the Roo and Cline task APIs and the MCP task server. The Admin key protects Podium and the control API. Set a separate LLM key to require authentication for direct local model requests. Podium Anywhere requires the Admin key even on a private VS Code tunnel.",
  },
];

export default function HowItWorks() {
  return (
    <section
      aria-labelledby="questions-title"
      id="questions"
      className="border-y bg-[#0b1425]/70"
    >
      <div className="page-section grid items-start gap-8 lg:grid-cols-[2fr_3fr] lg:gap-16">
        <div>
          <h2 id="questions-title" className="section-heading">
            Before you{" "}
            <span className="font-newsreader text-blue-300">start.</span>
          </h2>
          <a
            href="https://github.com/Joouis/agent-maestro/blob/main/docs/user-guide.md"
            className="mt-3 inline-flex min-h-11 items-center gap-1 text-sm font-medium text-blue-300 underline-offset-4 hover:underline"
          >
            Read the setup guide{" "}
            <ArrowUpRight className="size-4" aria-hidden="true" />
          </a>
        </div>
        <div className="divide-y border-y">
          {questions.map(({ question, answer }) => (
            <details className="group" key={question}>
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-base font-medium leading-snug text-slate-100 hover:text-blue-300 sm:text-lg [&::-webkit-details-marker]:hidden">
                {question}
                <Plus
                  aria-hidden="true"
                  className="size-5 shrink-0 text-blue-300 group-open:rotate-45 motion-safe:transition-transform"
                />
              </summary>
              <div className="max-w-prose pb-6 text-base leading-relaxed text-slate-300 sm:pr-7">
                {answer}
              </div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
