import { describe, expect, it } from "vitest";
import { FastInstallFields, withoutDirectForm } from "../src/index.js";

describe("FastInstallFields", () => {
  const fields = { domain: "fast.example", name: "Fast Brand", keyword_default: "Loan Options" };
  it("needs no contact", () => expect(FastInstallFields.parse(fields)).toEqual(fields));
  it("refuses extra keys and a missing keyword", () => {
    expect(FastInstallFields.safeParse({ ...fields, seal_mode: "fast" }).success).toBe(false);
    expect(FastInstallFields.safeParse({ ...fields, keyword_default: "" }).success).toBe(false);
  });
});

it("withoutDirectForm removes the flag and leaves other configs byte for byte", () => {
  expect(withoutDirectForm('{"a":1,"direct_form":true}')).toBe('{"a":1}');
  expect(withoutDirectForm('{ "a": 1 }')).toBe('{ "a": 1 }');
});
