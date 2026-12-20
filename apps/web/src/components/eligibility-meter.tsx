import { Progress } from "@/components/ui";
import { cn } from "@/lib/utils";

export function scoreTone(score: number) {
  return score >= 75 ? "success" : score >= 50 ? "brand" : "warning";
}

export function scoreLabel(score: number) {
  if (score === 0) return "Not eligible";
  return score >= 75 ? "Strong fit" : score >= 50 ? "Good fit" : "Partial fit";
}

/** How much of the scholarship's criteria the user's CV meets. */
export function EligibilityMeter({ score, size = "sm", className }: { score?: number | null; size?: "sm" | "lg"; className?: string }) {
  if (score === undefined || score === null) return <span className={cn("text-xs text-subtle", className)}>Not assessed</span>;
  const ineligible = score === 0;
  const tone = scoreTone(score);
  const text = ineligible ? "text-danger" : { success: "text-success", brand: "text-brand-700", warning: "text-warning" }[tone];
  if (size === "lg")
    return (
      <div className={className}>
        <div className="flex items-baseline justify-between">
          <span className={cn("text-3xl font-semibold", text)}>{score}%</span>
          <span className={cn("text-sm font-medium", ineligible ? "text-danger" : "text-muted")}>{scoreLabel(score)}</span>
        </div>
        <Progress value={score} tone={tone} className="mt-2" />
      </div>
    );
  return (
    <div className={cn("w-28", className)} title={ineligible ? "Your CV background does not match this scholarship's field" : `${score}% of the criteria matched by your CV`}>
      <div className="flex items-baseline justify-between text-xs">
        <span className={cn("font-semibold", text)}>{score}%</span>
        <span className={ineligible ? "font-medium text-danger" : "text-subtle"}>{ineligible ? "Not eligible" : "eligible"}</span>
      </div>
      <Progress value={score} tone={tone} className="mt-1 h-1.5" />
    </div>
  );
}
