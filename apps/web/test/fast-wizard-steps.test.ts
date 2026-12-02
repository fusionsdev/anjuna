import { describe, expect, it } from "vitest";
import { emptyForm, firstIncompleteStep, validateStep } from "../src/client/wizard/steps";

describe("wizard steps of a Fast Mode brand", () => {
  const form = { ...emptyForm(), name: "Fast Brand", domain: "fast.example", keyword: "Loan Options", template_version_id: "tv-fast" };
  const ctx = { hasDraft: true, canEditTracking: true, templates: [{ template_version_id: "tv-rev" }], currentTemplateId: "tv-fast", fast: true };
  it("needs no contact and accepts its own version", () => {
    expect(validateStep("brand", form, ctx)).toEqual({});
    expect(validateStep("template", form, ctx)).toEqual({});
    expect(firstIncompleteStep(undefined, { canEditTracking: true, fast: true })).toBe(1);
  });
  it("needs contact again for a reviewed template", () => {
    expect(Object.keys(validateStep("brand", { ...form, template_version_id: "tv-rev" }, ctx))).toEqual(["phone", "address", "email"]);
    expect(firstIncompleteStep(undefined, { canEditTracking: true })).toBe(0);
  });
});
