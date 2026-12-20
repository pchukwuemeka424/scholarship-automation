import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-sm font-medium text-brand-600">404</p>
      <h1 className="text-2xl font-semibold text-navy-900">Page not found</h1>
      <p className="text-sm text-muted">The page you are looking for doesn&apos;t exist or has moved.</p>
      <Link href="/dashboard" className="mt-2 rounded-md bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700">Go to dashboard</Link>
    </div>
  );
}
