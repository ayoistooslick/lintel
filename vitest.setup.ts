import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// RTL only auto-registers cleanup when globals are enabled; do it manually.
afterEach(() => {
  cleanup();
});
