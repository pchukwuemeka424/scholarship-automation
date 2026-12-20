"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, Button, Field, Input } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

export default function MfaPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const code = String(new FormData(e.currentTarget).get("code") ?? "").replace(/\s/g, "");
    setLoading(true);
    setError(null);
    try {
      await api.post("/auth/mfa/verify", { code });
      const n = new URLSearchParams(window.location.search).get("next");
      router.replace(n && n.startsWith("/") && !n.startsWith("//") ? n : "/dashboard");
    } catch (err) {
      setError(errorMessage(err));
      setLoading(false);
    }
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold text-navy-900">Two-step verification</h1>
      <p className="mt-1 text-sm text-muted">Enter the 6-digit code from your authenticator app.</p>
      <form method="post" onSubmit={onSubmit} className="mt-8 space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Verification code">
          <Input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required autoFocus className="tracking-[0.4em]" />
        </Field>
        <Button type="submit" className="w-full" loading={loading}>
          Verify
        </Button>
      </form>
    </div>
  );
}
