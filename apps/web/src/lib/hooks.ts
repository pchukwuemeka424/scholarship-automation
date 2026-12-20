"use client";

import { useMutation, useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { api, errorMessage } from "./api";
import { toast } from "./toast";

export type Me = {
  id: string;
  email: string;
  name: string;
  roles: string[];
  mfaEnabled: boolean;
  automationPaused?: boolean;
  onboarding?: { cvUploaded?: boolean; profileConfirmed?: boolean; permissionsReviewed?: boolean };
  notificationPrefs?: Record<string, unknown>;
  dataRetention?: Record<string, unknown>;
  createdAt?: string;
};

export function useMe() {
  return useQuery({ queryKey: ["me"], queryFn: () => api.get<Me>("/auth/me"), staleTime: 60_000 });
}

/** GET helper keyed by path. */
export function useApi<T = any>(path: string | null, opts: Omit<UseQueryOptions<T>, "queryKey" | "queryFn"> = {}) {
  return useQuery<T>({ queryKey: [path], queryFn: () => api.get<T>(path!), enabled: path !== null, ...opts });
}

/** Mutation with toast feedback; all queries are invalidated on success by the provider. */
export function useAction<TVars = void, TData = any>(fn: (vars: TVars) => Promise<TData>, opts: { success?: string | ((d: TData) => string); onSuccess?: (d: TData, v: TVars) => void; onError?: (e: unknown) => void } = {}) {
  return useMutation({
    mutationFn: fn,
    onSuccess: (data, vars) => {
      if (opts.success) toast.success(typeof opts.success === "function" ? opts.success(data) : opts.success);
      opts.onSuccess?.(data, vars);
    },
    onError: (e) => {
      toast.error(errorMessage(e));
      opts.onError?.(e);
    },
  });
}
