import type { Source } from "./workspace.js";
import type { Issue } from "./types.js";

export interface CheckContext {
  source: Source;
  denyDomains: string[];
  denyIdentifiers: string[];
  /** Fast Mode: the CTA form may hold submit buttons only. */
  directCta: boolean;
  /** Also check navigation fragments in the static build. */
  checkFragments?: boolean;
}

export type Check = (ctx: CheckContext) => Issue[];
