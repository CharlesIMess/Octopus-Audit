/**
 * Octopus Audit: daily Shopify collection audit (Google Apps Script).
 *
 * Runs every morning on Google's servers (no computer needs to be on), reads the
 * store through the Shopify Admin API, and saves a dated folder to Google Drive:
 *
 *   <Drive folder>/
 *     2026-12-08 1015/
 *       summary        (Google Doc: short metrics for each report)
 *       reports        (Google Sheet, one tab per report)
 *     snapshots/
 *       snapshot-2026-12-08_101502.json   (who was in which collection; used for report 2)
 *
 * Reports:
 *   1. Not in menu: in stock + photographed + active, but in none of the menu
 *      collections (a product only in "shop all" counts as missing)
 *   2. Left a collection: products that left a menu collection since the previous run
 *   3. Size order: sizes listed out of order (42 R, 44 R, 40 R)
 *
 * This script only READS from Shopify. It never changes the store.
 *
 * Store settings live in two places (see README):
 *   Config.gs                         MENU_COLLECTIONS, RUN_HOUR, SIZE_OPTION
 *   Project Settings -> Script Properties (secrets and IDs):
 *     SHOPIFY_STORE         your-store.myshopify.com
 *     SHOPIFY_CLIENT_ID     Dev Dashboard app with read_products
 *     SHOPIFY_CLIENT_SECRET (or SHOPIFY_TOKEN for an older app's fixed token)
 *     DRIVE_FOLDER_ID       the Drive folder to save reports in
 *     SHOPIFY_PUBLIC_DOMAIN optional, for product links (e.g. www.example.com)
 *     REPORT_EMAIL          optional, emails the summary to this address
 *
 * This file has nothing store-specific in it.
 */

const API_VERSION = '2026-10';

const QUERY = `
query($after: String) {
  products(first: 25, after: $after, query: "status:active") {
    nodes {
      id title handle productType status totalInventory
      featuredMedia { id }
      collections(first: 25) { nodes { handle title } }
      options { name optionValues { name } }
      variants(first: 1) { nodes { sku } }   # first size/color, for the sku column
    }
    pageInfo { hasNextPage endCursor }
  }
}`;


// ------------------------------------------------------------------ entry points

/** Run once by hand: creates the daily trigger (and removes any old one). */
function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'runCheck')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('runCheck').timeBased().everyDays(1).atHour(RUN_HOUR).create();
  Logger.log(`Daily run scheduled between ${RUN_HOUR}:00 and ${RUN_HOUR + 1}:00.`);
}

/** The daily job. You can also run it by hand from the editor. */
function runCheck() {
  const props = PropertiesService.getScriptProperties();
  const store = props.getProperty('SHOPIFY_STORE');
  const folderId = props.getProperty('DRIVE_FOLDER_ID');
  if (!store || !folderId) {
    throw new Error('Set SHOPIFY_STORE and DRIVE_FOLDER_ID in Script Properties.');
  }
  const token = getToken(store, props);
  // Accept "khakisofcarmel.com" or a pasted "https://khakisofcarmel.com/": keep only the domain.
  const publicDomain = (props.getProperty('SHOPIFY_PUBLIC_DOMAIN') || store)
    .trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const email = props.getProperty('REPORT_EMAIL');

  const products = fetchProducts(store, token);
  const results = audit(products);
  const current = membership(products);

  const root = DriveApp.getFolderById(folderId);
  const snapFolder = getOrCreateFolder(root, 'snapshots');
  const prev = latestSnapshot(snapFolder);
  const dropped = prev ? droppedSince(prev.membership, current, products) : null;

  const tz = Session.getScriptTimeZone();
  const now = new Date();
  const stamp = Utilities.formatDate(now, tz, 'yyyy-MM-dd_HHmmss');  // seconds: reruns never tie
  snapFolder.createFile(`snapshot-${stamp}.json`,
    JSON.stringify({ taken_at: now.toISOString(), membership: current }), 'application/json');

  const runFolder = root.createFolder(Utilities.formatDate(now, tz, 'yyyy-MM-dd HHmm'));
  const summary = summaryText(store, Utilities.formatDate(now, tz, 'yyyy-MM-dd HH:mm'),
                              products, results, prev && prev.name, dropped);
  writeSummaryDoc(runFolder, summary);
  writeReportSheet(runFolder, results, dropped, publicDomain);

  if (email) {
    MailApp.sendEmail(email, `Octopus Audit ${Utilities.formatDate(now, tz, 'yyyy-MM-dd')}`,
                      summary + `\n\nReports: ${runFolder.getUrl()}`);
  }
  Logger.log(summary);
}


// ------------------------------------------------------------------ Shopify

/**
 * Gets an Admin API token for this run.
 * Apps made in the Dev Dashboard have a client ID and secret instead of a fixed token.
 * Each run swaps them for a new token, which Shopify keeps valid for 24 hours.
 * An older app's fixed token in SHOPIFY_TOKEN also works.
 */
function getToken(store, props) {
  const clientId = props.getProperty('SHOPIFY_CLIENT_ID');
  const clientSecret = props.getProperty('SHOPIFY_CLIENT_SECRET');
  if (clientId && clientSecret) {
    const resp = UrlFetchApp.fetch(`https://${store}/admin/oauth/access_token`, {
      method: 'post',
      payload: { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret },
      muteHttpExceptions: true,
    });
    if (resp.getResponseCode() !== 200) {
      // Don't include the response: keep anything secret out of the logs.
      throw new Error(`Shopify refused the client ID and secret (HTTP ${resp.getResponseCode()}).`);
    }
    return JSON.parse(resp.getContentText()).access_token;
  }
  const token = props.getProperty('SHOPIFY_TOKEN');
  if (token) return token;
  throw new Error('Set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET in Script Properties.');
}

function graphql(store, token, query, variables) {
  const url = `https://${store}/admin/api/${API_VERSION}/graphql.json`;
  for (let attempt = 0; attempt < 6; attempt++) {
    const resp = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Shopify-Access-Token': token },
      payload: JSON.stringify({ query, variables }),
      muteHttpExceptions: true,
    });
    const code = resp.getResponseCode();
    if ([429, 502, 503].includes(code) && attempt < 5) {
      Utilities.sleep(1000 * 2 ** attempt);
      continue;
    }
    if (code !== 200) {
      throw new Error(`Shopify returned HTTP ${code}: ${resp.getContentText().slice(0, 500)}`);
    }
    const data = JSON.parse(resp.getContentText());
    if (data.errors) {
      const throttled = data.errors.some(e => (e.extensions || {}).code === 'THROTTLED');
      if (throttled && attempt < 5) {
        Utilities.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error('GraphQL error: ' + JSON.stringify(data.errors));
    }
    return data.data;
  }
  throw new Error('Gave up after repeated throttling.');
}

function fetchProducts(store, token) {
  let products = [];
  let after = null;
  while (true) {
    const page = graphql(store, token, QUERY, { after }).products;
    products = products.concat(page.nodes);
    if (!page.pageInfo.hasNextPage) return products;
    after = page.pageInfo.endCursor;
  }
}


// ------------------------------------------------------------------ size order

const LETTER_SIZES = {
  'XXS': 0, 'XS': 1, 'X SMALL': 1, 'S': 2, 'SMALL': 2, 'M': 3, 'MEDIUM': 3,
  'L': 4, 'LARGE': 4, 'XL': 5, 'X LARGE': 5, 'X-LARGE': 5,
  'XXL': 6, '2XL': 6, 'XX LARGE': 6, 'XXXL': 7, '3XL': 7, '4XL': 8,
};

/** Sort key for a size label: letter sizes, then numeric regular, then numeric long, then WxL. */
function sizeKey(value) {
  const s = value.trim().toUpperCase();
  if (s in LETTER_SIZES) return [0, 0, LETTER_SIZES[s]];
  let m = s.match(/^(\d+)\s*X\s*(\d+)$/);                       // 32x34
  if (m) return [2, Number(m[2]), Number(m[1])];
  m = s.match(/(\d+(?:\.\d+)?)(?:\s+(\d+)\/(\d+))?/);           // 42 R, 10 1/2 M, 15.75R
  if (!m) return null;
  const n = Number(m[1]) + (m[2] ? Number(m[2]) / Number(m[3]) : 0);
  const fit = /\d\s*L$/.test(s) ? 2 : 1;                       // longs after regulars
  return [1, fit, n];
}

function compareKeys(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function sortedSizes(values) {
  return values.slice().sort((a, b) => compareKeys(sizeKey(a), sizeKey(b)));
}

function sizesOutOfOrder(values) {
  const keys = values.map(sizeKey);
  if (values.length < 2 || keys.some(k => k === null)) return false;
  return keys.some((k, i) => i > 0 && compareKeys(keys[i - 1], k) > 0);
}


// ------------------------------------------------------------------ checks

/**
 * Runs reports 1 and 3 on the whole catalog. Report 2 (left a collection) is
 * done separately by droppedSince(), because it needs yesterday's snapshot.
 *
 * Reads MENU_COLLECTIONS and SIZE_OPTION from Config. Does not call Shopify and
 * changes nothing: it only looks at the products it is given.
 *
 * @param {Object[]} products  Every active product, as returned by fetchProducts()
 *   (the "nodes" from the GraphQL QUERY). Each product looks like:
 *     {
 *       id: "gid://shopify/Product/7515829764151",
 *       title: "isaia pink cashmere polo sweater",
 *       handle: "isaia-pink-cashmere-polo",
 *       productType: "SWEATER",            // may be "" or null
 *       totalInventory: 3,                 // may be null
 *       featuredMedia: { id: "..." },      // null if the product has no photo
 *       collections: { nodes: [ { handle: "polos", title: "POLOS" }, ... ] },
 *       options: [ { name: "Size", optionValues: [ { name: "S" }, { name: "M" } ] } ],
       variants: { nodes: [ { sku: "00002104920" } ] }   // first variant only
 *     }
 *
 * @return {Object} results
 *   {
 *     notInMenu: Row[],   // REPORT 1: in stock AND has a photo, but in none of
 *                         //   MENU_COLLECTIONS. A product only in "shop all" lands here.
 *     sizeOrder: Row[],   // REPORT 3: a size option whose values are out of order.
 *                         //   Each row also has current_order and correct_order,
 *                         //   e.g. "42 R, 44 R, 40 R" and "40 R, 42 R, 44 R".
 *                         //   A product with two size options (Size and Waist) that
 *                         //   are both out of order gets one row per option.
 *     sellable: number,   // how many products are in stock AND have a photo
 *                         //   (the "of 47" in the summary's report 1 line)
 *     multiSize: number,  // how many products have a size option with 2+ values,
 *                         //   counted once per product (the "of 5" in report 3)
 *   }
 *
 *   Each Row is:
 *     {
 *       product: "isaia pink cashmere polo sweater",   // title
 *       type: "SWEATER",                               // product type, trimmed; "" if none
 *       inventory: 3,                                  // total stock
 *       collections: "POLOS; shop all",                // titles of every collection it's in, or "(none)"
 *       handle: "isaia-pink-cashmere-polo",
 *       id: "7515829764151",                           // numeric ID, without the "gid://..." prefix
 *     }
 *
 * Notes:
 *   - Missing stock counts as 0, so a product with no inventory number is never "in stock".
 *   - The size check skips any option whose sizes it can't read (see sizeKey); it never
 *     guesses. Products with only one size are not checked.
 *   - Stock and photo don't matter for the size check: every active product is checked.
 */
function audit(products) {
  const menu = new Set(MENU_COLLECTIONS);
  const results = { notInMenu: [], sizeOrder: [], sellable: 0, multiSize: 0 };

  for (const p of products) {
    const cols = p.collections.nodes;
    const inStock = (p.totalInventory || 0) > 0;
    const hasPhoto = p.featuredMedia !== null && p.featuredMedia !== undefined;
    const base = {
      product: p.title,
      sku: firstSku(p),
      type: (p.productType || '').trim(),
      inventory: p.totalInventory,
      collections: cols.map(c => c.title).join('; ') || '(none)',
      handle: p.handle,
      id: p.id.split('/').pop(),
    };

    if (inStock && hasPhoto) {
      results.sellable++;
      // "shop all" and other non-menu collections don't count
      if (!cols.some(c => menu.has(c.handle))) results.notInMenu.push(base);
    }

    let counted = false;
    for (const opt of p.options || []) {
      if (!SIZE_OPTION.test(opt.name)) continue;
      const values = opt.optionValues.map(v => v.name);
      if (values.length > 1 && !counted) { results.multiSize++; counted = true; }
      if (sizesOutOfOrder(values)) {
        results.sizeOrder.push(Object.assign({}, base, {
          current_order: values.join(', '),
          correct_order: sortedSizes(values).join(', '),
        }));
      }
    }
  }
  return results;
}

function membership(products) {
  const out = {};
  for (const p of products) out[p.handle] = p.collections.nodes.map(c => c.handle).sort();
  return out;
}

/** Products that left a collection since the previous snapshot. */
/** The first variant's SKU (first size/color), or '' if it has none. */
function firstSku(p) {
  const v = ((p.variants || {}).nodes || [])[0];
  return (v && v.sku) || '';
}

/**
 * The SKU as shown in the reports, without leading zeros: 00002104920 -> 2104920.
 * All-digit SKUs become numbers; anything else (letters, dashes) stays as text.
 * Shopify itself still stores the SKU with its zeros.
 */
function plainSku(sku) {
  const s = String(sku).trim();
  if (!/^\d+$/.test(s)) return s;
  return Number(s.replace(/^0+(?=\d)/, ''));
}

function droppedSince(prev, current, products) {
  const byHandle = {};
  products.forEach(p => { byHandle[p.handle] = p; });
  const menu = new Set(MENU_COLLECTIONS);
  const rows = [];
  Object.keys(prev).forEach(handle => {
    if (!(handle in current)) return;  // deleted or no longer active: not a collection drop
    const now = new Set(current[handle]);
    // Only menu collections: leaving shop all, Khakis, holiday or duplicate collections is not reported.
    prev[handle].filter(c => menu.has(c) && !now.has(c)).sort().forEach(col => {
      const p = byHandle[handle];
      rows.push({ product: p.title, sku: firstSku(p), left_collection: col, inventory: p.totalInventory,
                  handle, id: p.id.split('/').pop() });
    });
  });
  return rows;
}


// ------------------------------------------------------------------ output

function summaryText(store, when, products, results, prevName, dropped) {
  const missing = results.notInMenu;
  const noCols = missing.filter(r => r.collections === '(none)').length;
  const lines = [
    `Octopus Audit: ${store}`,
    `Run: ${when}`,
    `Active products checked: ${products.length}`,
    '',
    '1. Not in a menu collection',
    `   Products: ${missing.length} of ${results.sellable} in stock and photographed`,
    `   Only in shop all / other non-menu collections: ${missing.length - noCols}`,
    `   In no collection at all: ${noCols}`,
    '',
    '2. Left a menu collection since the last run',
  ];
  if (dropped) {
    const byCol = {};
    dropped.forEach(r => { byCol[r.left_collection] = (byCol[r.left_collection] || 0) + 1; });
    lines.push(`   Compared with: ${prevName}`,
               `   Products affected: ${new Set(dropped.map(r => r.handle)).size}`,
               `   Collection removals: ${dropped.length}`);
    Object.keys(byCol)
      .sort((a, b) => byCol[b] - byCol[a] || a.localeCompare(b))
      .forEach(col => lines.push(`     ${String(byCol[col]).padStart(3)}  ${col}`));
  } else {
    lines.push('   No earlier run to compare with yet.');
  }
  lines.push('', '3. Sizes out of order',
             `   Products: ${results.sizeOrder.length} of ${results.multiSize} with more than one size`);
  return lines.join('\n');
}

function writeSummaryDoc(folder, text) {
  const doc = DocumentApp.create('summary');
  const body = doc.getBody();
  body.setText(text);
  body.editAsText().setFontFamily('Roboto Mono').setFontSize(10);
  doc.saveAndClose();
  DriveApp.getFileById(doc.getId()).moveTo(folder);
}

function writeReportSheet(folder, results, dropped, publicDomain) {
  const ss = SpreadsheetApp.create('reports');
  const tabs = [
    ['1. Not in menu', results.notInMenu,
     ['product', 'sku', 'type', 'inventory', 'collections', 'handle', 'id']],
    ['2. Left a collection', dropped,
     ['product', 'sku', 'left_collection', 'inventory', 'handle', 'id']],
    ['3. Size order', results.sizeOrder,
     ['product', 'sku', 'type', 'inventory', 'collections', 'current_order', 'correct_order', 'handle', 'id']],
  ];
  const first = ss.getSheets()[0];
  tabs.forEach(([name, rows, cols], i) => {
    const sheet = i === 0 ? first.setName(name) : ss.insertSheet(name);
    const header = cols.concat(['link']);
    sheet.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    if (rows === null) {
      sheet.getRange(2, 1).setValue('No earlier run to compare with yet.');
    } else if (!rows.length) {
      sheet.getRange(2, 1).setValue('None.');
    } else {
      const values = rows.map(r => cols.map(c => {
          const v = (r[c] === null || r[c] === undefined) ? '' : r[c];
          return c === 'sku' ? plainSku(v) : v;
        })
        .concat([`https://${publicDomain}/products/${r.handle}`]));
      sheet.getRange(2, 1, values.length, header.length).setValues(values);
      sheet.autoResizeColumns(1, header.length);
    }
  });
  DriveApp.getFileById(ss.getId()).moveTo(folder);
}


// ------------------------------------------------------------------ Drive helpers

function getOrCreateFolder(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

/** The newest snapshot file (names sort by date), or null. */
function latestSnapshot(folder) {
  const files = [];
  const it = folder.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    if (/^snapshot-.*\.json$/.test(f.getName())) files.push(f);
  }
  if (!files.length) return null;
  files.sort((a, b) => a.getName().localeCompare(b.getName()));
  const f = files[files.length - 1];
  return { name: f.getName(), membership: JSON.parse(f.getBlob().getDataAsString()).membership };
}
