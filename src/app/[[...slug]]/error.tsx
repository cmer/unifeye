"use client";
import { useEffect } from "react";
import { api } from "@/ui/api";

/**
 * Shown when the app hits an error it can't recover from. Same words as Next's own page, which this
 * replaces so the error reaches the server log (`POST /api/client-error`): otherwise it exists only
 * in the browser's console, and nobody can tell what went wrong.
 */
export default function AppError({ error }: { error: unknown }) {
  useEffect(() => {
    const e = error instanceof Error ? error : new Error(String(error));
    console.error(e);
    void api("/client-error", { method: "POST", record: false, body: { message: e.message, stack: e.stack, component: (e as { componentStack?: string }).componentStack, page: location.pathname, agent: navigator.userAgent } }).catch(() => {});
  }, [error]);
  return (
    <div className="grid min-h-dvh place-items-center bg-background p-6 text-foreground">
      <div className="max-w-sm space-y-3">
        <h1 className="text-2xl font-semibold">This page couldn&apos;t load</h1>
        <p className="text-muted-foreground">Reload to try again, or go back.</p>
        <div className="flex gap-2 pt-2">
          <button type="button" onClick={() => location.reload()} className="rounded-lg bg-foreground px-4 py-2 text-sm font-medium text-background">Reload</button>
          <button type="button" onClick={() => history.back()} className="rounded-lg border px-4 py-2 text-sm font-medium">Back</button>
        </div>
      </div>
    </div>
  );
}
