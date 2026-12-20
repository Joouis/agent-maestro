import { Button } from "@/components/ui/button";
import { ExternalLink, Github } from "lucide-react";

const Header = () => {
  return (
    <header className="fixed top-0 left-0 right-0 z-50 bg-[#080f1f]/85 backdrop-blur-xl">
      <div className="mx-auto max-w-[1320px] px-4 sm:px-10 h-16 lg:h-[4.5rem] flex items-center justify-between">
        <div className="flex items-center gap-2 sm:gap-3">
          <img src="/logo.svg" alt="" className="size-7 sm:size-8" />
          <span className="font-semibold text-base sm:text-lg">
            Agent Maestro
          </span>
        </div>

        <nav
          aria-label="Main"
          className="hidden md:flex items-center gap-5 lg:gap-8"
        >
          <a
            href="/#demo"
            className="text-slate-300 hover:text-white transition-colors text-sm"
          >
            Podium
          </a>
          <a
            href="/#features"
            className="text-slate-300 hover:text-white transition-colors text-sm"
          >
            Clients
          </a>
          <a
            href="/#questions"
            className="text-slate-300 hover:text-white transition-colors text-sm"
          >
            FAQ
          </a>
          <a
            href="/#installation"
            className="text-slate-300 hover:text-white transition-colors text-sm"
          >
            Installation
          </a>
        </nav>

        <div className="flex items-center gap-2 sm:gap-3">
          <Button variant="ghost" size="sm" asChild>
            <a
              aria-label="Agent Maestro on GitHub"
              href="https://github.com/Joouis/agent-maestro/"
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-2"
            >
              <Github className="w-4 h-4" />
              <span className="hidden sm:inline">GitHub</span>
            </a>
          </Button>
          <Button
            size="sm"
            asChild
            className="min-h-10 bg-blue-400 text-slate-950 hover:bg-blue-300"
          >
            <a
              href="https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro"
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-2"
            >
              <span>Install</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </Button>
        </div>
      </div>
    </header>
  );
};

export default Header;
