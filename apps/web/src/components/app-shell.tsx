"use client";

import { Bell, BookOpenCheck, FileText, GraduationCap, LayoutDashboard, LogOut, Menu, Search, Shield, User, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { use, useEffect, useRef, useState, type ReactNode } from "react";
import { browser } from "react-dom";
import { Alert, ButtonLink, Spinner } from "@/components/ui";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useAction, useApi, useMe } from "@/lib/hooks";
import { useActivityStream } from "@/lib/sse";
import { toast } from "@/lib/toast";
import { cn, timeAgo } from "@/lib/utils";

export const NAV = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/cv", label: "My CV", icon: BookOpenCheck },
  { href: "/profile", label: "Profile", icon: User },
  { href: "/opportunities", label: "Scholarships", icon: Search },
  { href: "/applications", label: "Applications", icon: FileText },
  { href: "/settings", label: "Settings", icon: Shield },
] as const;

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav className="flex h-full flex-col bg-navy-900 text-slate-300">
      <Link href="/dashboard" className="flex h-14 items-center gap-2 px-5 text-base font-semibold text-white" onClick={onNavigate}>
        <GraduationCap className="h-5 w-5 text-brand-500" /> ScholarPilot AI
      </Link>
      <ul className="flex-1 space-y-0.5 overflow-y-auto px-3 py-2">
        {NAV.map(({ href, label, icon: Icon }) => {
          const active = pathname === href || pathname.startsWith(`${href}/`);
          return (
            <li key={href}>
              <Link
                href={href}
                onClick={onNavigate}
                aria-current={active ? "page" : undefined}
                className={cn("flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors", active ? "bg-navy-700 font-medium text-white" : "hover:bg-navy-800 hover:text-white")}
              >
                <Icon className={cn("h-4 w-4", active ? "text-brand-500" : "text-slate-400")} />
                {label}
              </Link>
            </li>
          );
        })}
      </ul>
      <p className="px-5 py-4 text-xs leading-relaxed text-slate-400">Always confirm requirements on the funder&apos;s official page before applying.</p>
    </nav>
  );
}

type Notification = { _id: string; type: string; title: string; body?: string; link?: string; readAt?: string | null; createdAt: string; priority?: string };

function NotificationsBell() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { data } = useApi<{ items: Notification[]; unread: number }>("/notifications?pageSize=15", { refetchInterval: 60_000 });
  const readAll = useAction(() => api.post("/notifications/read-all"));
  const read = useAction((id: string) => api.post(`/notifications/${id}/read`));
  const router = useRouter();

  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((o) => !o)} className="relative rounded-md p-2 text-muted hover:bg-surface hover:text-ink" aria-label={`Notifications${data?.unread ? `, ${data.unread} unread` : ""}`}>
        <Bell className="h-5 w-5" />
        {!!data?.unread && <span className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-brand-600 px-1 text-[10px] font-semibold text-white">{data.unread > 9 ? "9+" : data.unread}</span>}
      </button>
      {open && (
        <div className="absolute right-0 z-40 mt-2 w-96 max-w-[calc(100vw-2rem)] rounded-lg border border-line bg-white shadow-sm">
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <p className="text-sm font-semibold text-navy-900">Notifications</p>
            {!!data?.unread && (
              <button className="text-xs font-medium text-brand-600 hover:underline" onClick={() => readAll.mutate()}>
                Mark all read
              </button>
            )}
          </div>
          <ul className="max-h-96 divide-y divide-line overflow-y-auto">
            {!data?.items.length && <li className="px-4 py-8 text-center text-sm text-muted">No notifications yet.</li>}
            {data?.items.map((n) => (
              <li key={n._id}>
                <button
                  className={cn("block w-full px-4 py-3 text-left hover:bg-surface", !n.readAt && "bg-brand-50/60")}
                  onClick={() => {
                    if (!n.readAt) read.mutate(n._id);
                    if (n.link) {
                      setOpen(false);
                      router.push(n.link);
                    }
                  }}
                >
                  <p className="flex items-center gap-2 text-sm font-medium text-ink">
                    {!n.readAt && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-600" />}
                    {n.title}
                  </p>
                  {n.body && <p className="mt-0.5 line-clamp-2 text-xs text-muted">{n.body}</p>}
                  <p className="mt-1 text-[11px] text-subtle">{timeAgo(n.createdAt)}</p>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function OnboardingBanner() {
  const { data: me } = useMe();
  const pathname = usePathname();
  const ob = me?.onboarding;
  if (!ob || (ob.cvUploaded && ob.profileConfirmed && ob.permissionsReviewed) || pathname.startsWith("/onboarding")) return null;
  return (
    <Alert tone="info" className="mb-6" title="Finish setting up your profile">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>
          {!ob.cvUploaded ? "Upload your CV so ScholarPilot can build your academic profile." : !ob.profileConfirmed ? "Review and confirm what we extracted from your CV." : "Choose what information the AI may use on your behalf."}
        </span>
        <ButtonLink href="/onboarding" size="sm">
          Continue setup
        </ButtonLink>
      </div>
    </Alert>
  );
}

/** Refreshes cached data when agents finish work, notifications arrive or the CV pipeline advances. */
function LiveUpdates() {
  const qc = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useActivityStream((e) => {
    if (e.type === "notification" && e.data.title) toast.success(e.data.title);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void qc.invalidateQueries(), 800);
  });
  return null;
}

function ShellInner({ children }: { children: ReactNode }) {
  use(browser("The authenticated app renders in the browser only."));
  const { data: me, isPending, error } = useMe();
  const [mobileOpen, setMobileOpen] = useState(false);
  const router = useRouter();
  const logout = useAction(() => api.post("/auth/logout"), { onSuccess: () => router.replace("/login") });

  if (isPending) return <ShellFallback />;
  if (error || !me) return <ShellFallback label="Redirecting to sign in" />;

  return (
    <div className="flex min-h-screen">
      <LiveUpdates />
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 lg:block">
        <Sidebar />
      </aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="w-64">
            <Sidebar onNavigate={() => setMobileOpen(false)} />
          </div>
          <button className="flex-1 bg-navy-950/40" aria-label="Close menu" onClick={() => setMobileOpen(false)}>
            <X className="absolute right-4 top-4 h-6 w-6 text-white" />
          </button>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-line bg-white px-4 lg:px-8">
          <button className="rounded-md p-2 text-muted lg:hidden" aria-label="Open menu" onClick={() => setMobileOpen(true)}>
            <Menu className="h-5 w-5" />
          </button>
          <div className="hidden lg:block" />
          <div className="flex items-center gap-3">
            <NotificationsBell />
            <div className="hidden text-right sm:block">
              <p className="text-sm font-medium leading-tight text-ink">{me.name || me.email}</p>
              <p className="text-xs leading-tight text-subtle">{me.email}</p>
            </div>
            <button onClick={() => logout.mutate()} className="rounded-md p-2 text-muted hover:bg-surface hover:text-ink" aria-label="Sign out" title="Sign out">
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 lg:px-8 lg:py-8">
          <OnboardingBanner />
          {children}
        </main>
      </div>
    </div>
  );
}

export function ShellFallback({ label = "Loading ScholarPilot" }: { label?: string }) {
  return (
    <div className="flex min-h-screen items-center justify-center">
      <Spinner label={label} />
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  return <ShellInner>{children}</ShellInner>;
}
