import { GraduationCap } from "lucide-react";
import Link from "next/link";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[1fr_1.1fr]">
      <aside className="hidden flex-col justify-between bg-navy-900 p-10 text-white lg:flex">
        <Link href="/" className="flex items-center gap-2 text-lg font-semibold">
          <GraduationCap className="h-6 w-6 text-brand-500" /> ScholarPilot AI
        </Link>
        <div className="max-w-md space-y-4">
          <h2 className="text-3xl font-semibold leading-tight">Your autonomous global funding assistant.</h2>
          <p className="text-slate-300">
            Upload your CV once. ScholarPilot builds a verified academic profile, finds funding from official sources, checks your eligibility,
            prepares evidence-backed applications and tracks every deadline — and never submits or declares anything without your approval.
          </p>
          <ul className="space-y-2 text-sm text-slate-300">
            <li>• Every opportunity verified against its official source</li>
            <li>• Every document claim traceable to your confirmed profile</li>
            <li>• You control exactly what the AI can access</li>
          </ul>
        </div>
        <p className="text-xs text-slate-400">Opportunity details can change. Always confirm requirements on the funder&apos;s official page.</p>
      </aside>
      <main className="flex items-center justify-center px-6 py-12">
        <div className="w-full max-w-sm">{children}</div>
      </main>
    </div>
  );
}
