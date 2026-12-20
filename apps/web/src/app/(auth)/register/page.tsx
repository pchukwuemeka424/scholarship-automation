"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, Button, Field, Input } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

export default function RegisterPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    if (form.get("password") !== form.get("confirm")) return setError("Passwords do not match.");
    setLoading(true);
    setError(null);
    try {
      await api.post("/auth/register", {
        name: String(form.get("name") ?? "").trim() || undefined,
        email: String(form.get("email") ?? "").trim(),
        password: form.get("password"),
        acceptTerms: form.get("acceptTerms") === "on",
      });
      router.replace("/onboarding");
    } catch (err) {
      setError(errorMessage(err));
      setLoading(false);
    }
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold text-navy-900">Create your account</h1>
      <p className="mt-1 text-sm text-muted">Next, you&apos;ll upload your CV — the only document we need to get started.</p>
      <form method="post" onSubmit={onSubmit} className="mt-8 space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Full name">
          <Input name="name" autoComplete="name" />
        </Field>
        <Field label="Email">
          <Input name="email" type="email" autoComplete="email" required />
        </Field>
        <Field label="Password" hint="At least 6 characters with upper and lower case letters and a number.">
          <Input name="password" type="password" autoComplete="new-password" minLength={6} required />
        </Field>
        <Field label="Confirm password">
          <Input name="confirm" type="password" autoComplete="new-password" required />
        </Field>
        <label className="flex items-start gap-2 text-sm text-muted">
          <input type="checkbox" name="acceptTerms" required className="mt-0.5 accent-brand-600" />
          <span>I agree to the terms of service and privacy policy, including encrypted storage of my CV and profile data.</span>
        </label>
        <Button type="submit" className="w-full" loading={loading}>
          Create account
        </Button>
      </form>
      <p className="mt-6 text-sm text-muted">
        Already registered?{" "}
        <Link href="/login" className="font-medium text-brand-600 hover:underline">
          Sign in
        </Link>
      </p>
    </div>
  );
}
