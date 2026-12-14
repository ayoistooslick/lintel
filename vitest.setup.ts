import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach } from "vitest";

if (globalThis.document === undefined) {
  throw new Error("vitest.setup.js: jsdom is not available; web-test environment must be jsdom or happy-dom");
}

// RTL only auto-registers cleanup when globals are enabled; do it manually.
afterEach(() => {
  cleanup();
});

// Provide vi.shape when tests access vi.stubGlobal/vi.fn standalone.
// This is a minimal placeholder; tests using it should run under the vitest
// runner so the real API is available.
(globalThis as any).vi = (globalThis as any).vi || {
  stubGlobal: (key: string, value: unknown) => {
    (globalThis as any)[key] = value;
    return {}
  },
  fn: () => () => {
    // no-op
  },
};

// jsdom does not implement the full DOM API needed by @testing-library/react
// We polyfill the minimal set before rendering
function setupJsDom() {
  if (typeof document !== "undefined") return;
  const dom = new DOMParser().parseFromString("<!doctype html><html><body></body></html>", "text/html");
  Object.defineProperty(globalThis, "document", { value: dom, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "node.js" }, writable: true });
  Object.defineProperty(globalThis, "window", { value: {}, writable: true });
}

// Sonner asks for the reduced-motion preference; jsdom has no matchMedia.
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

beforeEach(() => {
  setupJsDom();
});
