import { Github } from "lucide-react";

import fontLicense from "../../../../assets/fonts/OFL.txt?url";

export default function Footer() {
  return (
    <footer className="border-t">
      <div className="page-width flex flex-col justify-between gap-7 py-10 text-sm text-slate-400 lg:flex-row lg:items-center">
        <div className="flex items-center gap-3">
          <img src="/logo.svg" alt="" width="30" height="30" />
          <span className="text-base font-semibold text-foreground">
            Agent Maestro
          </span>
          <span>© 2025–{new Date().getFullYear()}</span>
        </div>
        <nav
          aria-label="Resources"
          className="flex flex-wrap items-center gap-x-6 gap-y-4 [&_a:hover]:text-white"
        >
          <a href="https://github.com/Joouis/agent-maestro/blob/main/docs/user-guide.md">
            User guide
          </a>
          <a href="https://github.com/Joouis/agent-maestro/releases">
            Releases
          </a>
          <a href="https://github.com/Joouis/agent-maestro/blob/main/LICENSE">
            MIT license
          </a>
          <a href={fontLicense}>Font licenses</a>
          <a
            href="https://github.com/Joouis/agent-maestro"
            className="flex items-center gap-2"
          >
            <Github className="size-4" aria-hidden="true" />
            GitHub
          </a>
        </nav>
      </div>
    </footer>
  );
}
