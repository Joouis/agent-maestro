import Footer from "@/components/landing/Footer";
import Header from "@/components/landing/Header";
import { ArrowLeft } from "lucide-react";
import { Link } from "react-router-dom";

const NotFound = () => {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <Header />
      <main
        id="main"
        className="page-width flex flex-1 flex-col items-center justify-center py-28 text-center"
      >
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-blue-400">
          404
        </p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight text-white sm:text-4xl">
          Page not found
        </h1>
        <p className="mt-3 max-w-md text-sm leading-relaxed text-slate-400">
          The page you requested doesn’t exist or may have moved.
        </p>
        <Link
          to="/"
          className="mt-7 inline-flex h-11 items-center gap-2 rounded-[10px] bg-blue-400 px-5 text-sm font-medium text-slate-950 transition hover:bg-blue-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back to Agent Maestro
        </Link>
      </main>
      <Footer />
    </div>
  );
};

export default NotFound;
