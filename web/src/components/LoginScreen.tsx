import { KeyRound, ShieldAlert } from "lucide-react";
import { type FormEvent, useState } from "react";

import { ApiError, loginWithAdminKey } from "../api";

interface LoginScreenProps {
  adminKeyConfigured: boolean;
  onAuthenticated: () => void;
}

export function LoginScreen({
  adminKeyConfigured,
  onAuthenticated,
}: LoginScreenProps) {
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setError("Enter your Admin API Key.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await loginWithAdminKey(trimmed);
      setApiKey("");
      onAuthenticated();
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Unable to reach Agent Maestro server.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full items-center justify-center bg-slate-50 px-4 dark:bg-slate-950">
      <div className="w-full max-w-sm rounded-2xl border border-slate-200/90 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-xs shadow-indigo-500/20">
            <KeyRound className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight">
              Agent Maestro Podium
            </h1>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Sign in with your Admin API Key
            </p>
          </div>
        </div>

        {!adminKeyConfigured ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
            <div className="mb-1 flex items-center gap-2 font-medium">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              Admin API Key required
            </div>
            <p className="text-xs leading-relaxed opacity-90">
              An LLM API Key is configured, so control routes are locked until
              an Admin API Key is set. Run{" "}
              <code className="rounded bg-amber-200/60 px-1 py-0.5 dark:bg-amber-900/60">
                Agent Maestro: Set Admin API Key
              </code>{" "}
              in VS Code, then refresh this page.
            </p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="admin-api-key"
                className="mb-1.5 block text-xs font-medium text-zinc-700 dark:text-zinc-300"
              >
                Admin API Key
              </label>
              <input
                id="admin-api-key"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="am_..."
                disabled={submitting}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-950 dark:focus:border-indigo-400 dark:focus:ring-indigo-400/20"
              />
            </div>

            {error && (
              <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/50 dark:text-red-300">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-xs transition hover:bg-indigo-500 disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-400"
            >
              {submitting ? "Signing in..." : "Continue to Podium"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
