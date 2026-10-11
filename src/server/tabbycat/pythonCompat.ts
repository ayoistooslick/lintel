import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { config } from "../config";

let compatDir: string | null = null;

/**
 * Tabbycat 2.11 can return Decimal values from exportconfig. Python's default
 * JSON encoder cannot serialize Decimal, so install a tiny process-local shim
 * through PYTHONPATH for management commands that read preferences.
 */
export function pythonCompatEnv(): Record<string, string> {
  if (!compatDir) {
    compatDir = path.join(config.cacheDir, "python-compat");
    mkdirSync(compatDir, { recursive: true });
    writeFileSync(
      path.join(compatDir, "sitecustomize.py"),
      "import json\nfrom decimal import Decimal\n\n_original_default = json.JSONEncoder.default\n\ndef _default(self, obj):\n    if isinstance(obj, Decimal):\n        return float(obj)\n    return _original_default(self, obj)\n\njson.JSONEncoder.default = _default\n",
      { mode: 0o600 },
    );
  }
  const current = process.env.PYTHONPATH;
  return { PYTHONPATH: current ? `${compatDir}:${current}` : compatDir };
}
