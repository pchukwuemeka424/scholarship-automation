"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ApplicationDetail } from "@/components/application-detail";

export default function ApplicationPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <div>
      <Link href="/applications" className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-ink"><ArrowLeft className="h-4 w-4" /> Applications</Link>
      <ApplicationDetail id={id} />
    </div>
  );
}
