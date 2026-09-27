"use client";

import { type ReactNode, useEffect } from "react";
import { RealtimeClient } from "@/lib/realtime/realtime-client";

export function RealtimeProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const client = new RealtimeClient();
    client.start();
    return () => client.stop();
  }, []);
  return children;
}
