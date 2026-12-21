-- Migration 0031: per-brand Microsoft Ads conversion route, edited in the control panel.
-- Core adds these to each entry of GET /api/conversions/routing; the VPS drain uploads msclkid rows per brand.
-- NULL means "not routed": the drain falls back to its env route until account and conversion name are both set.
-- Core validates values on save; the CHECKs bound the shape.

ALTER TABLE brand_runtime ADD COLUMN microsoft_ads_account TEXT
  CHECK (microsoft_ads_account IS NULL OR (length(microsoft_ads_account) BETWEEN 6 AND 12 AND microsoft_ads_account NOT GLOB '*[^0-9]*'));
ALTER TABLE brand_runtime ADD COLUMN microsoft_conversion_name TEXT
  CHECK (microsoft_conversion_name IS NULL OR (length(microsoft_conversion_name) BETWEEN 1 AND 100
    AND microsoft_conversion_name = trim(microsoft_conversion_name)
    AND microsoft_conversion_name NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*')));
ALTER TABLE brand_runtime ADD COLUMN microsoft_adkit_project TEXT
  CHECK (microsoft_adkit_project IS NULL OR (length(microsoft_adkit_project) BETWEEN 1 AND 64 AND microsoft_adkit_project NOT GLOB '*[^A-Za-z0-9_-]*'));
