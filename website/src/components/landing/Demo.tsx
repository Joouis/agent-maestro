import { ArrowUpRight } from "lucide-react";
import { useState } from "react";

const steps = [
  {
    label: "Activity",
    title: "Find the session",
    detail:
      "Open Activity on your phone. Claude’s request appears above the running sessions.",
    image: "activity",
    alt: "Activity shows a Claude approval and a Copilot question above two running sessions.",
  },
  {
    label: "File",
    title: "Read the change",
    detail:
      "Tap login.ts in the conversation. The redirect now waits for the session to be saved.",
    image: "inspect",
    alt: "Line 15 of login.ts highlights await saveSession(user) just before the redirect.",
  },
  {
    label: "Test",
    title: "Approve the tests",
    detail:
      "Check the folder and command. Tap “Allow for session” to approve matching pnpm test commands.",
    image: "approve",
    alt: "Claude asks to run pnpm test login.test.ts in /studio/web. The options are Allow for session, Allow once and Decline.",
  },
  {
    label: "Reply",
    title: "Send a follow-up",
    detail:
      "Three tests pass. Ask about expired sessions and see the fourth result in the same thread.",
    image: "reply",
    alt: "The developer asks about expired sessions. Claude adds the case and reports that all four tests pass.",
  },
];

export default function Demo() {
  const [selected, setSelected] = useState(0);
  const current = steps[selected];
  return (
    <section
      id="demo"
      aria-labelledby="demo-title"
      className="border-b bg-gradient-to-b from-[#0a1425] to-background"
    >
      <div className="page-section grid items-center gap-x-8 gap-y-5 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:gap-x-20">
        <div className="md:col-start-2 md:self-end">
          <div className="flex items-center gap-3 text-sm text-slate-400">
            <span className="font-newsreader text-xl text-blue-300">
              Podium
            </span>
            <span aria-hidden="true" className="h-px w-7 bg-slate-600" />
            Sample session
          </div>
          <h2 id="demo-title" className="section-heading mt-4">
            From desk{" "}
            <span className="font-newsreader text-blue-300">to phone.</span>
          </h2>
          <p className="section-copy mt-4">
            Claude Code needs permission to test a login fix. Follow the
            conversation in Podium while you’re away from your desk.
          </p>
          <div
            role="group"
            aria-label="Walk through the login fix"
            className="mt-6 grid grid-cols-4 max-md:border-y md:grid-cols-1"
          >
            {steps.map((step, index) => (
              <button
                type="button"
                key={step.image}
                aria-label={step.label + " · " + step.title}
                aria-pressed={selected === index}
                aria-controls="podium-screen"
                onClick={() => setSelected(index)}
                className="demo-step group relative flex min-w-0 items-center justify-center gap-4 py-3.5 text-sm text-slate-300 transition-colors hover:text-white aria-pressed:text-blue-300 md:justify-start md:py-3 md:text-left md:text-base"
              >
                <span className="absolute inset-x-0 bottom-0 h-0.5 group-aria-pressed:bg-blue-300 md:hidden" />
                <span
                  aria-hidden="true"
                  className="relative hidden size-8 shrink-0 self-start place-items-center rounded-full border border-slate-600 bg-[#0b1425] font-mono text-xs text-slate-300 transition-colors group-hover:border-blue-300 group-aria-pressed:border-blue-300 group-aria-pressed:bg-blue-300 group-aria-pressed:text-slate-950 md:grid"
                >
                  0{index + 1}
                </span>
                <span className="font-semibold md:hidden">{step.label}</span>
                <span className="hidden flex-1 md:block">
                  <span className="font-semibold">{step.title}</span>
                  <span className="mt-1 block max-w-md text-[0.9375rem] leading-relaxed text-slate-400 group-aria-pressed:text-slate-200">
                    {step.detail}
                  </span>
                </span>
              </button>
            ))}
          </div>
          <p
            className="mt-4 min-h-[4.5rem] text-[0.9375rem] leading-6 text-slate-300 md:sr-only"
            role="status"
          >
            {current.detail}
          </p>
        </div>
        <figure
          id="podium-screen"
          className="relative isolate mx-auto w-full max-w-[33rem] md:col-start-1 md:row-span-2 md:row-start-1"
        >
          <div className="demo-light" aria-hidden="true" />
          <div className="mx-auto w-[min(100%,17rem)] overflow-hidden rounded-[2rem] border-[6px] border-[#182942] shadow-2xl ring-1 ring-[#577598] md:w-[min(100%,19rem)] lg:w-[min(100%,20rem)]">
            <img
              src={"/demo/" + current.image + ".webp"}
              alt={current.alt}
              width="780"
              height="1596"
              loading="lazy"
              className="block w-full"
            />
          </div>
        </figure>
        <div className="flex flex-wrap items-center justify-center gap-x-6 text-sm font-medium text-blue-300 md:col-start-2 md:justify-start md:self-start">
          <a
            className="inline-flex min-h-11 items-center gap-1 underline-offset-4 hover:underline"
            href="/demo/desktop.png"
            target="_blank"
            rel="noopener noreferrer"
          >
            Desktop screenshot{" "}
            <ArrowUpRight aria-hidden="true" className="size-4" />
          </a>
          <a
            className="inline-flex min-h-11 items-center gap-1 underline-offset-4 hover:underline"
            href="/demo/handoff.gif"
            target="_blank"
            rel="noopener noreferrer"
          >
            12-second GIF <ArrowUpRight aria-hidden="true" className="size-4" />
          </a>
        </div>
      </div>
    </section>
  );
}
