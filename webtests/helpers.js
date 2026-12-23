// Shared helpers for the browser port's tests (node --test). Not served.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { set_table } from "../web/core/effects.js";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const bytes = (h) => (h === null ? null : Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16)));
export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const vectors = (name) => JSON.parse(readFileSync(`${ROOT}tests/vectors/${name}.json`, "utf8"));
set_table(JSON.parse(readFileSync(`${ROOT}src/sweetspot/data/effects_ms50gp.json`, "utf8")));
