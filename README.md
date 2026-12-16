![Octopus Audit architecture](docs/octopus_audit.png)

# Shopify Collection Audit 

A third-party POS / inventory management integration was syncing products
to my Shopify store incorrectly. This tool documents the resulting problems
so they can be tracked and fixed.

Octopus Audit is a daily Shopify collection audit. It only reads from Shopify. 
It never changes anything in the store. Each day it runs on google's servers and
sends a read only GraphQL query to the shopify API for your store. Then it
generates 3 google sheets reports and a summary which get saved to a google drive location you choose. 

At its core, Octopus Audit makes sure products are where customers can find them: in the right collections, 
and with their sizes in order. Checking this by hand across a whole catalog isn't realistic, and the apps that
do it cost money. This one is free and runs on its own every morning.

# What it checks

Each run reports:

- Missing from collections: active products that have photos but aren't
  in a menu collection (or whichever collections you set in the config)
- Removed since last run: products that have left a collection since
  the previous run
- Sizes out of order: products whose size variants aren't in the
  correct order

# Using it for your own store

These problems may be specific to my store, but the checks are general
enough that you can fork this repo and adapt them to yours. 

# Ideas for extending it

Right now the tool only reports problems. You could extend it to write
to the Shopify Admin API and fix them automatically, for example by adding
products back to collections or reordering size variants.


Each day a new folder inside the Drive folder you choose:

```
Octopus Audit/                     <- the Drive folder you choose
  2026-12-08 1015/
    summary                        Google Doc: short metrics for each report
    reports                        Google Sheet, one tab per report
  snapshots/
    snapshot-2026-12-08_101502.json  who was in which collection (used for report 2)
```

The Google Sheet has three tabs:

| Tab | What it lists |
|---|---|
| 1. Not in menu | Products that are in stock, photographed and active, but in none of the menu collections. A product only in "shop all" counts as missing |
| 2. Left a collection | Products that left a collection since the previous run, including partial drops (still in Jackets but out of Leather Jackets) |
| 3. Size order | Products whose sizes are out of order, with the correct order next to them |

The first run has nothing to compare with, so tab 2 starts from the second morning.

You can also have the summary emailed to you each morning.

What info is included for each report:

1. Not in menu 
| product | SKU | Type | Inventory | collection | handle | ID | link | 
2. Left a collection
| product | SKU | left_collection | Inventory | handle | ID | link | 
3. Size order
| product | SKU | Type | Inventory | collection | current order | correct order | ID | link |  


# Setup (about 15 minutes)

# 1. Make a Shopify app



1. Navigate to the Dev Dashboard in Shopify admin:
   
   Settings -> Apps -> Develop Apps -> Open Dev Dashboard

In the Dev Dashboard, click **Apps** in the left menu, then **Create app** at the top right. Choose **Create app manually** (not the Shopify CLI option, which is for building full apps).



2. Fill in the form:
   - **App name:** Octopus Audit, or whatever you want it to show up as in the logs (the name doesn't matter for the script).
   - **App URL:** leave `https://example.com`. It's required but never used.
   - Untick **Embed app in Shopify admin**. The app has no screen.
   - Leave **Allowed redirection URL(s)** empty and **Use legacy install flow** unticked.
   - Under **API access**, click **Select from list** next to the scopes box, search for `read_products` and select it. Nothing else.
   - Then click create app.
3. Back on the **Apps** list, click the ... button on your app's row and choose **Install app**. It opens your Shopify admin: pick your store if asked, check that the approval screen only asks to view products, and click **Install**. Shopify then sends you to the App URL (example.com). That's normal: the app has no page of its own. To confirm the install, look for it under **Settings** → **Apps** → **Installed** in your Shopify admin.
4. Go back to the app list then click on the app to go to app overview. We will need the **Client ID** and **Client secret** for step 4, so leave this page open. 

Dev Dashboard apps don't give you a token to copy. Each run, the script uses the client ID and secret to get a new token, and Shopify keeps that token valid for 24 hours. This only works when the app and the store are in the same Shopify organization. If the run fails with `shop_not_permitted`, that's the reason.

# 2. Make the Drive folder

Create a folder in Google Drive (a shared company drive works), for example **Octopus Audit**. Open it and copy the ID from the address bar: the part after `/folders/`.

# 3. Create the script

1. Go to [script.google.com](https://script.google.com) and click **New project**. Name it **Octopus Audit**.
2. The new project starts with a file called 'Code.gs'. Replace everything in it with the contents of this folder's octopus_audit.gs. You can rename it octopus_audit to match this repo or something else (click the three dots next to it → Rename), but the name doesn't affect how it runs.
3. Edit the config.examples.gs to set up the script for your store. Choose the hour you want the script to run each day (RUN_HOUR), choose which collection you want to track (MENU_COLLECTIONS), and choose which size options you want to track. More details are in the example doc in this repo. You will add this config to the app script.
   - `MENU_COLLECTIONS`: your menu collection handles, the part after `/collections/` in each menu link. Leave out "shop all" and other catch-all collections, so a product that is only in those is reported.
   - `RUN_HOUR`: the hour the daily run starts.
   - Add only **one** Config file to the project. Two files that both set `MENU_COLLECTIONS` cause an error.

 Click + next to **Files**, choose **Script** and name it `Config`. Paste in this folder's `Config.gs` (or `Config.example.gs` if you're setting it up for a different store) and edit it:

4. Click the gear icon (**Project Settings**) and tick **Show "appsscript.json" manifest file in editor**. Back in the editor, replace the contents of `appsscript.json` with this folder's `appsscript.json`.

# 4. Add the settings

In **Project Settings** → **Script Properties**, add:

| Property | Value |
|---|---|
| SHOPIFY_STORE | your store's .myshopify.com address, for example abc123.myshopify.com. Find it in Shopify admin under **Settings** → **Domains** (the one ending in .myshopify.com), or take the part after /store/ in your admin's address bar and add .myshopify.com. Don't use your public domain here |
| SHOPIFY_CLIENT_ID | the client ID from step 1 |
| SHOPIFY_CLIENT_SECRET | the client secret from step 1 |
| DRIVE_FOLDER_ID | the folder ID from step 2 |
| SHOPIFY_PUBLIC_DOMAIN | optional: the website address customers use, for example example.com. Type only the domain, without https:// or a slash at the end. Used for the product links in the reports. Leave it out and the links use the .myshopify.com address |
| REPORT_EMAIL | optional: an address to email the summary to each morning |

# 5. Test it, then schedule it

1. In the editor, pick **runCheck** from the function menu and click **Run**. Google asks you to approve access the first time. Check that a dated folder appears in Drive.
2. Pick **setup** and click **Run**. This schedules `runCheck` once a day, starting some time within the hour set by `RUN_HOUR` (Pacific time). To change the hour, edit `RUN_HOUR` in `Config` and run **setup** again. The exact hour doesn't matter much: report 2 compares each run with the one before, so it catches changes made at any time of day.

To see past runs or errors, open **Executions** in the left sidebar. Google emails the script's owner if a run fails.

## Keep the client secret private

- The client ID and secret live in Script Properties, not in the code, so `octopus_audit.gs` is safe to share or post.
- Anyone who can **edit** the script can see Script Properties. Keep the script owned by you and don't share it for editing. As long as your google account is secure there is no risk of a bad actor getting a shopify API access token. And if the token does leak it is read only.
- If the secret ever leaks, rotate it on the app's **Settings** page in the Dev Dashboard and update `SHOPIFY_CLIENT_SECRET`, or uninstall the app from the store.
