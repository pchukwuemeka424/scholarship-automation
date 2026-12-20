"use client";

import { TriangleAlert } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-24 text-center">
      <TriangleAlert className="h-8 w-8 text-warning" />
      <h1 className="text-lg font-semibold text-navy-900">This page couldn&apos;t be displayed</h1>
      <p className="text-sm text-muted">Something went wrong while showing this page. Your data is safe. Try again, or go back to the dashboard.</p>
      {error.digest && <p className="font-mono text-xs text-subtle">Reference: {error.digest}</p>}
      <div className="mt-2 flex gap-2">
        <Button onClick={reset}>Try again</Button>
        <ButtonLink href="/dashboard" variant="outline">Dashboard</ButtonLink>
      </div>
    </div>
  );
}
