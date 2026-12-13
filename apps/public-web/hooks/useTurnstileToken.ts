"use client";

import { useCallback, useMemo, useRef } from "react";
import type { TurnstileInstance } from "@marsidev/react-turnstile";

/**
 * One invisible Turnstile widget's token. Render `<Turnstile {...widgetProps} />`
 * once, then call `consume()` to take the token for a single request.
 */
export function useTurnstileToken() {
  const ref = useRef<TurnstileInstance>(null);
  const tokenRef = useRef<string | null>(null);

  const consume = useCallback((): string | null => {
    const token = tokenRef.current;
    if (token) {
      tokenRef.current = null;
      ref.current?.reset();
    }
    return token;
  }, []);

  const widgetProps = useMemo(
    () => ({
      ref,
      siteKey: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "",
      options: {
        appearance: "interaction-only" as const,
        size: "invisible" as const,
        execution: "render" as const,
      },
      onSuccess: (token: string) => {
        tokenRef.current = token;
      },
      onError: () => {
        tokenRef.current = null;
      },
      onExpire: () => {
        tokenRef.current = null;
      },
    }),
    [],
  );

  return { consume, widgetProps };
}
