/**
 * Store settings for Octopus Audit. octopus_audit.gs reads these.
 *
 * In the Apps Script editor, add a file named "Config" and paste this in, then edit it.
 * Add only ONE of Config / Config.example to the project, not both.
 */

// Daily run between RUN_HOUR:00 and RUN_HOUR+1:00 (time zone in appsscript.json).
// After changing it, run setup() again.
const RUN_HOUR = 10;

// Collection HANDLES that make up the store menu (the part after /collections/).
// Leave out "shop all" and other catch-all collections.
const MENU_COLLECTIONS = [
  'sweaters', 'dress-shirts', 'casual-shirts', 'jackets', 'dress-shoes',
];

// Product options whose name matches this are treated as sizes.
const SIZE_OPTION = /size|waist/i;
