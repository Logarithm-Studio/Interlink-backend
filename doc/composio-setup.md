# Composio setup

Composio brokers OAuth + API access to the long tail of third-party apps (HubSpot, Salesforce,
Stripe, Zendesk, Intercom, QuickBooks, Linear, Asana, Greenhouse, DocuSign, Mailchimp, Zoom,
Calendly, Dropbox, Airtable, Telegram, Discord, **Canvas**).

**The point:** every native integration in this repo (Google, Slack, Notion, Jira, GitHub, Trello,
Todoist) required registering an OAuth app, holding a client secret, and
writing a bespoke service. Composio owns the OAuth apps, so a toolkit connects with
`composio.toolkits.authorize(userId, slug)` and **we register nothing and store no tokens**.

## Setup (one key, ~2 minutes)

1. Create an account at [composio.dev](https://composio.dev) and copy your API key.
2. Add it to `.env`:
   ```
   COMPOSIO_API_KEY=<your-key>
   ```
3. Run `npm run migrate` to apply pending migrations, including the Composio connection table and
   the Marketing workflow schemas (`066_marketing_workflow.sql`, `067_marketing_lead_operations.sql`,
   `068_marketing_content_revisions.sql`).
4. Restart the server. The app's **Settings → Connected accounts** screen now shows a
   **More Apps** section; each row connects in one tap.

That's the whole setup. There is no per-vendor configuration.

Marketing-focused OAuth connections now include Mailchimp, Kit, Google Analytics, Google Search
Console, Canva, Facebook Pages, Instagram Business/Creator, LinkedIn, and YouTube. The Campaigns
workspace uses Mailchimp for provider-side email audience, suppression, schedule, and report state;
other connected tools remain available to the assistant with confirmation for writes. Google Ads is
also curated, but its first connection requires `GOOGLE_ADS_DEVELOPER_TOKEN` on the Interlink server.
The toolkit uses that token on its Composio auth config; without it, Interlink blocks the connect flow
instead of creating a connection whose ad tools cannot execute. LinkedIn Ads is a separate toolkit
and currently does not use Composio's managed OAuth. See
[the marketing workflow roadmap](../../plan/marketing-professional-workflows.md) for the current
workflow map and provider-specific constraints.

## What it costs

Composio **meters tool executions** — not a free lunch, just a different bill:

| Plan | Tool calls / month | Price |
|---|---|---|
| Free | 20,000 | $0 |
| Ridiculously Cheap | 200,000 | $29/mo |
| Serious Business | 2,000,000 | $229/mo |

Premium tools (search APIs, code sandboxes) bill at 3x. Only Composio-brokered tool calls are
metered — the native integrations (Google, Slack, Notion, …) stay free, which is one reason they
were deliberately **not** migrated onto Composio.

Composio also does not pay for the underlying services: Stripe, Twilio, RentCast etc. still bill
you directly, and it cannot bypass vendor-side account rules (e.g. a vendor's Dev-Mode allow-list).

## How it's wired

- **Service:** [src/services/composio/composio.service.ts](../src/services/composio/composio.service.ts)
- **Routes:** `/api/v1/composio/*` — see [API.md](../API.md)
- **Table:** `composio_connections` — stores only a pointer (`connected_account_id`), never a token.
- **Agent:** tools are merged into both command centers. A Composio tool is an `UPPER_SNAKE` slug
  (`HUBSPOT_CREATE_CONTACT`); native tools are `lower_snake` (`send_gmail`), so dispatch is
  unambiguous.

### Tool budget (important)

Gemini's function-calling degrades badly past a few dozen declarations, and the native tool set
already spends ~60. So Composio tools are loaded **only for toolkits the user actually connected**,
capped at `MAX_COMPOSIO_TOOLS` (40) with `MAX_TOOLS_PER_TOOLKIT` (12), and cached for 5 minutes.
Connecting 300 toolkits will not load 3,000 tools. If you need to scale past ~8 connected toolkits
per user, the next step is Composio's semantic tool-search rather than raising the cap.

### Read vs. write

Composio slugs are classified by action verb: `GET_/LIST_/FETCH_/SEARCH_/FIND_/READ_/RETRIEVE_/
COUNT_/EXPORT_` are read-only and auto-chain inside the agent loop. **Everything else defaults to a
write**, so it goes through the app's existing confirm-before-execute sheet. This default is
deliberate — silently auto-running an unknown connector write (say `STRIPE_CREATE_REFUND`) is not
an acceptable failure mode.

## Toolkits without a managed sign-in

Most toolkits use Composio's **managed** OAuth app, so you register nothing. `getOrCreateAuthConfig()` in
[composio.service.ts](../src/services/composio/composio.service.ts) handles the exceptions:

| Toolkit | How users connect | Optional own app |
|---|---|---|
| **Canvas** | Their school's Canvas address and an access token (Account, Settings, New Access Token), pasted on Composio's page. Canvas has no sign-in that works across schools. | `CANVAS_CLIENT_ID`, `CANVAS_CLIENT_SECRET`, `CANVAS_BASE_URL`: a developer key from **one** school. Set it only when all users belong to that school. |
| **Telegram** | A bot token from @BotFather. | none |
| **Discord** (`discordbot`) | Adding the bot to a server they manage. The bot posts in channels and can mention people. | `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN`: needed for private messages, which the shared bot does not allow. |

Register the callback address shown on Composio's auth config page as the redirect URI of your own app.

> Note: music does **not** go through Composio. Spotify was removed; music runs on the native
> YouTube Music integration (Google `youtube` scope). See the backend `CLAUDE.md`.

## Known hardening follow-ups

- **Toolkit version pinning.** `tools.execute` is called with `dangerouslySkipVersionCheck: true`,
  which resolves each toolkit to `latest`. That means a connector's schema can change under us.
  The hardened alternative is a pinned `toolkitVersions` map (e.g. `{ github: '20250909_00' }`) —
  deferred because it means hand-maintaining a version per connector.
- **Adding a toolkit** to the catalog: add one entry to `COMPOSIO_CATALOG` in the service and an
  icon/color to `TOOLKIT_STYLE` in
  [components/settings/composio-section.tsx](../../Interlink-app/components/settings/composio-section.tsx).
  Nothing else — no OAuth registration, no new service module.
