import { Eye, EyeOff, ShieldAlert } from "lucide-react";
import { type FormEvent, useState } from "react";

import { ApiError, loginWithAdminKey } from "../api";
import { THEME_META, type ThemePreference } from "../theme";
import { BrandIcon } from "./BrandIcon";

interface LoginScreenProps {
  adminKeyConfigured: boolean | undefined;
  theme: ThemePreference;
  onCycleTheme: () => void;
  onCheckAccess: () => void;
}

export function LoginScreen({
  adminKeyConfigured,
  theme,
  onCycleTheme,
  onCheckAccess,
}: LoginScreenProps) {
  const [shown, setShown] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const themeMeta = THEME_META[theme];
  const ThemeIcon = themeMeta.Icon;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setError("Enter your Admin API Key.");
      return;
    }

    setInvalid(false);
    setShown(false);
    setSubmitting(true);
    setError(null);
    try {
      await loginWithAdminKey(trimmed);
      setApiKey("");
      onCheckAccess();
    } catch (err) {
      if (err instanceof ApiError) {
        setInvalid(err.status === 401);
        setError(err.message);
      } else {
        setError("Unable to reach Agent Maestro server.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex h-full items-center justify-center bg-slate-50 px-4 dark:bg-slate-950">
      <button
        type="button"
        onClick={onCycleTheme}
        title={`Theme: ${themeMeta.label} — click to switch to ${themeMeta.nextLabel}`}
        aria-label={`Theme: ${themeMeta.label}. Switch to ${themeMeta.nextLabel}`}
        className="absolute top-4 right-4 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 shadow-2xs transition hover:bg-slate-50 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
      >
        <ThemeIcon className="h-3.5 w-3.5" />
        <span>{themeMeta.label}</span>
      </button>

      <div className="w-full max-w-sm rounded-2xl border border-slate-200/90 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:ring-1 dark:ring-white/5">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200/80 bg-slate-50/90 p-1.5 shadow-2xs dark:border-slate-700/80 dark:bg-slate-800/70">
            <BrandIcon className="h-full w-full" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              Agent Maestro <span className="font-newsreader">Podium</span>
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {adminKeyConfigured
                ? "Sign in with your Admin API Key"
                : "Connect to this host"}
            </p>
          </div>
        </div>

        {!adminKeyConfigured ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
            <div className="mb-1 flex items-center gap-2 font-medium">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              {adminKeyConfigured === undefined
                ? "Could not check access"
                : "Admin API Key required"}
            </div>
            <p className="text-xs leading-relaxed opacity-90">
              {adminKeyConfigured === undefined ? (
                "Check the connection and the host’s key storage. Podium will retry automatically."
              ) : (
                <>
                  Run{" "}
                  <code className="rounded bg-amber-200/60 px-1 py-0.5 dark:bg-amber-900/60">
                    Agent Maestro: Set Admin API Key
                  </code>{" "}
                  in VS Code on the host computer, then try again.
                </>
              )}
            </p>
            <button
              className="mx-auto mt-3 block min-h-10 rounded-lg bg-amber-900 px-4 text-sm font-medium text-white hover:bg-amber-800 dark:bg-amber-200 dark:text-amber-950"
              type="button"
              onClick={onCheckAccess}
            >
              Try again
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="admin-api-key"
                className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Admin API Key
              </label>
              <div className="relative">
                <input
                  id="admin-api-key"
                  aria-invalid={invalid || undefined}
                  aria-describedby={error ? "key-error" : undefined}
                  type={shown ? "text" : "password"}
                  autoComplete="current-password"
                  autoFocus
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setInvalid(false);
                    setError(null);
                  }}
                  placeholder="am_..."
                  disabled={submitting}
                  className="w-full rounded-xl border border-slate-300 bg-white pl-3 pr-12 min-h-12 text-base text-slate-900 outline-none transition placeholder:text-slate-600 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-indigo-400 dark:focus:ring-indigo-400/20"
                />
                <button
                  type="button"
                  aria-label={shown ? "Hide key" : "Show key"}
                  disabled={submitting}
                  onClick={() => setShown(!shown)}
                  className="absolute inset-y-0 right-0 grid w-11 place-items-center text-slate-600 dark:text-slate-300"
                >
                  {shown ? (
                    <EyeOff aria-hidden="true" className="size-[18px]" />
                  ) : (
                    <Eye aria-hidden="true" className="size-[18px]" />
                  )}
                </button>
              </div>
            </div>

            {error && (
              <p
                id="key-error"
                role="alert"
                className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/50 dark:text-red-300"
              >
                {invalid ? (
                  <>
                    <strong className="block text-sm font-semibold">
                      That key didn’t match.
                    </strong>
                    <span className="mt-1 block text-[13px] leading-5">
                      Check that you entered the Admin API Key. To set a new
                      one, run{" "}
                      <b className="font-semibold">
                        Agent Maestro: Set Admin API Key
                      </b>{" "}
                      in VS Code.
                    </span>
                  </>
                ) : (
                  error
                )}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full min-h-11 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-xs transition hover:bg-indigo-700 disabled:opacity-50 dark:bg-indigo-600 dark:hover:bg-indigo-500"
            >
              {submitting ? "Signing in..." : "Continue to Podium"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
