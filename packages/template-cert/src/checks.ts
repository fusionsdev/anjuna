import type { Source } from "./workspace.js";
import type { Issue } from "./types.js";

export interface CheckContext {
  source: Source;
  denyDomains: string[];
  denyIdentifiers: string[];
  /** Fast Mode: the CTA form may hold submit buttons only. */
  directCta: boolean;
}

export type Check = (ctx: CheckContext) => Issue[];