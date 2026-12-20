"use client";

import { useEffect, useRef, useState } from "react";

export type ActivityEvent = { type: "agent_run" | "notification" | "cv_job" | "application"; data: Record<string, any>; at: number };
const TYPES = ["agent_run", "notification", "cv_job", "application"] as const;

/** Subscribes to the per-user activity stream (Server-Sent Events). Reconnects automatically. */
export function useActivityStream(onEvent: (e: ActivityEvent) => void) {
  const handler = useRef(onEvent);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    handler.current = onEvent;
  });
  useEffect(() => {
    const es = new EventSource("/api/v1/agents/activity/stream", { withCredentials: true });
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    const listeners = TYPES.map((type) => {
      const l = (m: MessageEvent) => {
        try {
          handler.current({ type, data: JSON.parse(m.data), at: Date.now() });
        } catch {
          /* ignore malformed event */
        }
      };
      es.addEventListener(type, l);
      return [type, l] as const;
    });
    return () => {
      listeners.forEach(([t, l]) => es.removeEventListener(t, l));
      es.close();
    };
  }, []);
  return connected;
}
