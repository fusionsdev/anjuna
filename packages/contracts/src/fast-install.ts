/** Fast Mode install: the panel screen, the panel Worker and the template MCP binding. */
import { z } from "zod";
import { BrandDraftKeyword, BrandProfile } from "./brand-draft.js";
import { BrandName } from "./common.js";
import { TemplateSubmitIssue } from "./template-review.js";

/** How a template version was sealed (factory D1 template_versions.seal_mode). */
export const TemplateSealMode = z.enum(["reviewed", "fast"]);
export type TemplateSealMode = z.infer<typeof TemplateSealMode>;

/** The text fields of a Fast Mode submit. The panel parses `domain` with its own DraftDomain. Contact is optional. */
export const FastInstallFields = z.strictObject({
  domain: z.string().min(1).max(253),
  name: BrandName,
  keyword_default: BrandDraftKeyword,
  contact: BrandProfile.shape.contact,
});
export type FastInstallFields = z.infer<typeof FastInstallFields>;

/** Answer of the template MCP binding. Only `sealed` and `reused` carry a version a brand may use. */
export const FastSealResult = z.strictObject({
  status: z.enum(["sealed", "reused", "needs_confirmation", "rejected", "already_reviewed", "awaiting_approval"]),
  template_version_id: z.string().min(1).max(128).nullable(),
  issues: z.array(TemplateSubmitIssue),
  warnings: z.array(TemplateSubmitIssue),
});
export type FastSealResult = z.infer<typeof FastSealResult>;

/** A revision config without the Fast Mode flag: a brand that moves to a reviewed template gets the flow gate back. */
export function withoutDirectForm(configJson: string): string {
  const config = JSON.parse(configJson) as Record<string, unknown>;
  if (!("direct_form" in config)) return configJson;
  delete config.direct_form;
  return JSON.stringify(config);
}

export const FastInstallResponse = z.strictObject({ brand_id: z.string().min(1), install_id: z.string().min(1) });
export type FastInstallResponse = z.infer<typeof FastInstallResponse>;

/** Brand hostname accepted by both the panel and the published Fast Mode import. */
export const FastInstallDomain = z.string().min(1).max(253)
  .transform((value) => value.toLowerCase().replace(/\.$/, ""))
  .refine((value) => !value.startsWith("www."), "Use the apex domain, not a www hostname")
  .refine((value) => /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*\.)+[a-z]{2,}$/.test(value), "Must be a valid apex domain");

export const McpFastInstallRequest = FastInstallFields.pick({ keyword_default: true, contact: true }).extend({
  import_id: z.string().min(1).max(128),
  confirm_warnings: z.boolean().optional(),
});
export type McpFastInstallRequest = z.infer<typeof McpFastInstallRequest>;

/** Written by the authenticated MCP gateway and forwarded only on the private panel binding. */
export const VERIFIED_MCP_BUILDER_HEADER = "x-anjuna-verified-builder";
