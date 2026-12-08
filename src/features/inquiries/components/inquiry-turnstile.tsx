"use client";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";

type Turnstile = {
  render(el: HTMLElement, options: {
    sitekey: string; action: "contact" | "quote"; theme: "light";
    appearance: "always"; execution: "render"; size: "compact" | "normal";
    retry: "auto"; "refresh-expired": "auto"; "refresh-timeout": "auto";
    "response-field": false;
    callback: (token: string) => void;
    "error-callback": () => void;
    "expired-callback": () => void;
    "timeout-callback": () => void;
  }): string;
  reset(id: string): void;
  remove(id: string): void;
};
const browser = () => window as Window & { turnstile?: Turnstile };
let loadingScript: Promise<Turnstile> | undefined;
function loadScript() {
  if (browser().turnstile) return Promise.resolve(browser().turnstile!);
  loadingScript ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    const timer = window.setTimeout(fail, 10000);
    function fail() { window.clearTimeout(timer); script.remove(); reject(new Error("turnstile_load")); }
    script.onerror = fail;
    script.onload = () => {
      const api = browser().turnstile;
      if (!api) return fail();
      window.clearTimeout(timer);
      resolve(api);
    };
    document.head.append(script);
  }).catch((error: unknown) => { loadingScript = undefined; throw error; });
  return loadingScript;
}

async function loadSiteKey(controller: AbortController): Promise<string> {
  const timer = window.setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch("/api/turnstile/config", {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("turnstile_config");
    const config: unknown = await response.json();
    const sitekey = typeof config === "object" && config !== null &&
      "siteKey" in config && typeof config.siteKey === "string"
      ? config.siteKey.trim() : "";
    if (!sitekey || sitekey.length > 256) throw new Error("turnstile_config");
    return sitekey;
  } finally {
    window.clearTimeout(timer);
  }
}

export type InquiryTurnstileHandle = { consume(): string | null; refresh(): void };
export default function InquiryTurnstile({ action, ref, onReadyChange }: {
  action: "contact" | "quote"; ref: Ref<InquiryTurnstileHandle>;
  onReadyChange: (ready: boolean) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const api = useRef<Turnstile | null>(null);
  const token = useRef<string | null>(null);
  const readyCallback = useRef(onReadyChange);
  const [status, setStatus] = useState("Loading security check…");
  const [failed, setFailed] = useState(false);
  const [retryGeneration, setRetryGeneration] = useState(0);
  useEffect(() => { readyCallback.current = onReadyChange; }, [onReadyChange]);
  useImperativeHandle(ref, () => ({
    consume() {
      const value = token.current;
      token.current = null;
      readyCallback.current(false);
      return value;
    },
    refresh() {
      token.current = null;
      readyCallback.current(false);
      setStatus("");
      setFailed(false);
      if (api.current && widget.current) {
        try {
          api.current.reset(widget.current);
          return;
        } catch { /* Restart initialization if the provider cannot reset. */ }
      }
      setStatus("Loading security check…");
      setRetryGeneration((generation) => generation + 1);
    },
  }), []);
  useEffect(() => {
    let active = true;
    let observer: ResizeObserver | undefined;
    let size: "normal" | "compact" | undefined;
    const controller = new AbortController();
    const initialize = async () => {
      const sitekey = await loadSiteKey(controller);
      if (!active) return;
      if (controller.signal.aborted) throw new Error("turnstile_config");
      const loaded = await loadScript();
      if (!active || !container.current) return;
      api.current = loaded;
      const showFailure = () => {
        if (!active) return;
        token.current = null;
        readyCallback.current(false);
        setFailed(true);
        setStatus("Security check could not finish. Please retry.");
      };
      const render = () => {
        const element = container.current;
        if (!active || !element) return;
        const nextSize = element.clientWidth < 300 ? "compact" : "normal";
        if (nextSize === size) return;
        size = nextSize;
        token.current = null;
        readyCallback.current(false);
        try {
          if (widget.current) loaded.remove(widget.current);
          widget.current = null;
          setStatus("");
          widget.current = loaded.render(element, {
            sitekey, action, theme: "light", appearance: "always", execution: "render",
            size: nextSize,
            retry: "auto", "refresh-expired": "auto", "refresh-timeout": "auto",
            "response-field": false,
            callback: (value) => { if (!active) return; token.current = value; setFailed(false); setStatus(""); readyCallback.current(true); },
            "error-callback": showFailure,
            "expired-callback": () => { if (!active) return; token.current = null; readyCallback.current(false); setStatus(""); },
            "timeout-callback": () => { if (!active) return; token.current = null; readyCallback.current(false); setStatus(""); },
          });
        } catch {
          showFailure();
        }
      };
      render();
      observer = new ResizeObserver(render);
      observer.observe(container.current);
    };
    initialize().catch(() => {
      if (active) {
        token.current = null;
        readyCallback.current(false);
        setFailed(true);
        setStatus("Security check unavailable. Please try again later.");
      }
    });
    return () => {
      active = false;
      controller.abort();
      observer?.disconnect();
      token.current = null;
      readyCallback.current(false);
      if (api.current && widget.current) {
        try { api.current.remove(widget.current); } catch { /* Provider may already have removed it. */ }
      }
      widget.current = null;
      api.current = null;
    };
  }, [action, retryGeneration]);
  return <div className="inquiry-security-check">
    <div ref={container} />
    <p role="status" aria-live="polite" className="inquiry-security-status">{status}</p>
    {failed && <button type="button" className="inquiry-text-action" onClick={() => {
      token.current = null;
      readyCallback.current(false);
      setFailed(false);
      setStatus("Loading security check…");
      setRetryGeneration((generation) => generation + 1);
    }}>Retry security check</button>}
  </div>;
}
