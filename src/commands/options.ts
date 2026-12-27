/** Platforms Crisper accepts (data/platforms.ts on the server; it validates too). */
export const SITE_TYPES = [
  "wordpress",
  "clickfunnels",
  "kajabi",
  "gohighlevel",
  "shopify",
  "medusa",
  "magento",
  "bigCommerce",
  "prestaShop",
  "wix",
  "salla",
  "webflow",
  "squarespace",
  "treez",
  "blaze",
  "dutchie",
  "other",
] as const;

/** The command's own tool for each key-events command (see tool-map.ts). */
export const KEY_EVENTS_TOOLS = {
  get: "get_key_events",
  update: "update_key_events",
  default: "get_new_site_key_events",
  "set-default": "update_new_site_key_events",
  apply: "update_key_events_for_sites",
} as const;
