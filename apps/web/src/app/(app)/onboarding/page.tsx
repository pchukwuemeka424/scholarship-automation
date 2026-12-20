"use client";

import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import { DoneStep, PermissionsStep, ProcessingStep, QuestionsStep, ReviewStep, UploadStep, type CvJob } from "@/components/onboarding-steps";
import { PageHeader, Spinner } from "@/components/ui";
import { useApi, useMe } from "@/lib/hooks";
import { cn } from "@/lib/utils";

type Step = "upload" | "processing" | "review" | "questions" | "permissions" | "done";
const STEPS: { id: Step; label: string }[] = [
  { id: "upload", label: "Upload CV" },
  { id: "processing", label: "Processing" },
  { id: "review", label: "Review & confirm" },
  { id: "questions", label: "A few questions" },
  { id: "permissions", label: "AI permissions" },
];

export default function OnboardingPage() {
  const { data: me } = useMe();
  const { data: job, isPending } = useApi<CvJob>("/cv/status");
  const [step, setStep] = useState<Step | null>(null);

  useEffect(() => {
    if (step || isPending || !me) return;
    const ob = me.onboarding ?? {};
    if (!job || job.status === "failed") setStep("upload");
    else if (job.status === "awaiting_review") setStep("review");
    else if (job.status !== "confirmed") setStep("processing");
    else if (!ob.permissionsReviewed) setStep("questions");
    else setStep("done");
  }, [step, isPending, me, job]);

  const index = STEPS.findIndex((s) => s.id === step);

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Set up your profile" description="Your CV is the only document we need. We extract your academic profile, you confirm it, and we only ask about what is genuinely missing." />
      <ol className="mb-8 flex flex-wrap gap-2">
        {STEPS.map((s, i) => (
          <li key={s.id} className={cn("flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium", i < index || step === "done" ? "border-green-200 bg-success-bg text-success" : i === index ? "border-brand-600 bg-brand-50 text-brand-700" : "border-line text-subtle")}>
            {i < index || step === "done" ? <Check className="h-3.5 w-3.5" /> : <span>{i + 1}</span>}
            {s.label}
          </li>
        ))}
      </ol>
      {!step && <Spinner />}
      {step === "upload" && <UploadStep previousError={job?.status === "failed" ? job.error : undefined} onUploaded={() => setStep("processing")} />}
      {step === "processing" && <ProcessingStep onDone={(s) => setStep(s === "awaiting_review" ? "review" : "upload")} />}
      {step === "review" && <ReviewStep onConfirmed={() => setStep("questions")} onReupload={() => setStep("upload")} />}
      {step === "questions" && <QuestionsStep onDone={() => setStep("permissions")} />}
      {step === "permissions" && <PermissionsStep onDone={() => setStep("done")} />}
      {step === "done" && <DoneStep onReupload={() => setStep("upload")} />}
    </div>
  );
}

