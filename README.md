# colada-mcp

Local MCP server for Colada support (VFIVE-5977). It runs on your laptop next to Claude Desktop, Claude Code or Cursor and calls the Colada backoffice API with your own Colada login and roles.

Tools:

| Tool | What it does |
|---|---|
| `list_workspaces` | Lists the workspaces you can open. |
| `get_conventions` | Returns the Colada API conventions the model should read before a write: paging, filters, revisions and update rules. No backend call. |
| `get_api_doc` | Lists the backoffice services with API docs and a one-line description of each doc, or returns the OpenAPI YAML of one service. The descriptions come from the backend at run time (`s-ecosystem`); the package holds none. |
| `api_get` | Sends one GET to a backoffice service (`s-*`) in one workspace. Returns the status, the JSON body and the headers `Content-Range`, `ETag`, `X-ETag`, `Location`. |
| `api_write` | Sends one POST, PUT or PATCH with a JSON body. **It changes data.** |
| `api_write_batch` | Sends up to 25 `api_write` requests in one workspace with one approval; checks all items first and stops at the first failure. **It changes data.** |
| `api_update` | Reads one record, changes the given dot paths (`set`, `remove`) and sends the full record back with `If-Match` from the read. Answers only the changed paths. **It changes data.** |
| `rtdb_get` | Reads one node of the Campaigns Realtime Database in one workspace. Optional `where`, `fields`, `groupBy` and `sum` run in the MCP, for exact totals. Read only. |
| `firestore_get` | Reads one document or one page of a collection of the Campaigns Firestore. Read only. |
| `campaigns_budget` | Computes the budget of one Campaigns project or offer with the app's rules (reserve fees, options, VAT, exchange rates). Read only. |
| `campaigns_kb_search` | Finds knowledge base items by a part of the name, at any depth. Read only. |
| `campaigns_add_timesheet_report` | Adds one entry to your own Campaigns timesheet, with its copy in the budget row. **It changes data.** |
| `campaigns_update_timesheet_report` | Changes or moves one of your own timesheet entries and its budget copy. **It changes data.** |
| `campaigns_create_offer` | Creates a Campaigns offer, optionally from a lead. **It changes data.** |
| `campaigns_update_offer` | Changes the settings of one offer. **It changes data.** |
| `campaigns_create_lead` | Creates a lead in the Pipeline. Needs `COLADA_ALLOW_PERSONAL_DATA=true`. **It changes data.** |
| `campaigns_update_lead` | Changes the fields of one lead; name and status are copied to its offer. **It changes data.** |
| `campaigns_add_budget_rows` | Adds knowledge base, free and group rows to an offer budget and recomputes its total; can replace the blank row of a new offer. **It changes data.** |
| `campaigns_update_budget_row` | Changes or moves one row of an offer budget. **It changes data.** |
| `campaigns_remove_budget_rows` | Removes rows from an offer budget (not rows with timesheet copies, not the last row). **It changes data.** |
| `campaigns_update_project` | Sets the status and/or type of one project. Nothing else of the project. **It changes data.** |
| `campaigns_create_task` | Creates a task on the task boards of a project, offer or lead, without notification or email. **It changes data.** |
| `campaigns_update_task` | Changes one task or moves it to another board, without notification or email. **It changes data.** |
| `hasura_schema` | Lists the tables, columns, types and relations of a Hasura app (only `torneo` today) as your role in one workspace sees them. Read only. |
| `hasura_query` | Runs one GraphQL query (no mutations, no subscriptions) against a Hasura app in one workspace. Read only. |
| `torneo_create` | Creates 1–25 rows of one torneo table (match, round, campaign, team, location, tile, explorer) in one mutation. Preview first; on prod the real call needs the `previewId`. |
| `torneo_update` | Changes 1–25 rows of one torneo table in one mutation, with an `updated_at` check per row. Archive and restore with `archived`; no delete. Preview first; on prod the real call needs the `previewId`. |
| `logout` | Ends the stored session. |

> **Breaking change in 0.3.0.** The typed read tools `list_events`, `get_event`, `list_email_templates`, `get_email_template` and `get_registration_form` are removed. Use `api_get` instead (read the service doc with `get_api_doc` first). The server is no longer read-only.

## Install

You only need Node.js 20 or later. Always use an exact version, as below.

To update, change the version in your config on purpose and restart the client (Claude Desktop, Claude Code or Cursor): `npx` starts the new version only on a restart. `list_workspaces` shows the running `version`.

### Claude Desktop

Open Settings → Developer → Edit Config and add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "colada": {
      "command": "npx",
      "args": ["-y", "@colada-ag/mcp@0.8.0"]
    }
  }
}
```

Restart Claude Desktop.

### Claude Code

```bash
claude mcp add colada -- npx -y @colada-ag/mcp@0.8.0
```

### Cursor

Open Cursor Settings → MCP → Add new global MCP server, or edit `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "colada": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@colada-ag/mcp@0.8.0"]
    }
  }
}
```

Use the global `~/.cursor/mcp.json`, not a project `.cursor/mcp.json`. In Cursor Settings → MCP, `colada` must be enabled and list the Colada tools. If it fails with `spawn npx ENOENT`, Cursor does not find `npx` (for example with nvm): put the full path from `which npx` into `command`.

Keep Privacy Mode on (Settings → General → Privacy) and do not turn on auto-run for these tools.

## Hosts and realms

`COLADA_HOSTS` is a comma-separated list of backoffice host names, without `https://`. The default is `admin.colada365.com`. Add it to `env` in the config above, for example for stage:

```json
"env": { "COLADA_HOSTS": "stage-admin.colada365.com" }
```

In Claude Code:

```bash
claude mcp add colada --env COLADA_HOSTS=stage-admin.colada365.com -- npx -y @colada-ag/mcp@0.8.0
```

To have prod and stage side by side, add a second server entry for stage. Its tools then show up as `colada-stage`:

```json
{
  "mcpServers": {
    "colada": {
      "command": "npx",
      "args": ["-y", "@colada-ag/mcp@0.8.0"]
    },
    "colada-stage": {
      "command": "npx",
      "args": ["-y", "@colada-ag/mcp@0.8.0"],
      "env": { "COLADA_HOSTS": "stage-admin.colada365.com" }
    }
  }
}
```

The server reads the Keycloak realm of each host from that host's public backoffice config. Tokens of a realm go only to its own host.

With one host, the tools have no realm parameter. With several hosts, for example `admin.colada365.com,<customer host>`, the tools get a `realm` parameter. Without it, they use the realm of the first host. Each host must have its own realm.

The old `COLADA_ENV` setting is no longer used. If it is set, the server stops with an error.

## Writes and approval

`api_write` is marked as a destructive tool, so the client asks you before each call. Read the request (method, path, body) before you approve it.

> **Do not choose "Always allow" for `api_write`.** After that the client sends every write without asking you, also writes the model made up or got wrong. You are the only check between the model and the customer's data.

The MCP refuses some requests before anything is sent, whatever your roles allow:

- every HTTP `DELETE`, and a fixed list of routes that delete data (bulk PATCH and delete jobs); deleting data stays a manual backoffice action;
- routes that read or change secrets (SMTP, Stripe, Firebase tokens, password and OTP reset);
- CONSR services (`s-consr-*`), paths outside `/api/`, and headers other than `Range` and `If-Match`.

## Personal data

Services that hold personal data (guests, contacts, users, speakers, invoices, payments, emails and others) are off by default; a few routes of mixed services stay open (for example workspace settings and document templates). To turn them on, set `COLADA_ALLOW_PERSONAL_DATA=true` in `env` and restart the client:

```json
"env": { "COLADA_ALLOW_PERSONAL_DATA": "true" }
```

Only the exact value `true` turns it on. Turn it on only when the task needs personal data, and turn it off again afterwards.

## Campaigns (Firebase)

Campaigns data is not in the backoffice API but in Firebase. `rtdb_get`, `firestore_get` and `campaigns_budget` only read. The Firebase tools never call Cloud Functions.

- The server gets a Firebase token with your own Colada login for the workspace of the call. The token stays in memory and is not stored; Firebase access ends with your Colada session.
- You see what the Campaigns app shows you: the MCP checks your Campaigns permissions per data node, keeps only your own timesheet rows when you have only "own timesheet" access, and leaves out projects you may not see.
- Personal data (for example timesheet descriptions, people on projects, contacts, chats, accounts) is removed unless `COLADA_ALLOW_PERSONAL_DATA=true`. Secrets are never returned.

### Campaigns writes

Twelve `campaigns_*` tools change Campaigns data in the Realtime Database: timesheet entries, offers, leads, budget rows, project status and type, and tasks. Each one writes the same nodes and fields as the matching action in the Campaigns app.

- They need your Campaigns permissions for that action, as in the app. Timesheet tools change only your own entries.
- `owner`, `updatedBy` and `createdBy` are always you. There is no undo. No tool deletes a Firebase node: `campaigns_remove_budget_rows` removes rows inside one budget only, and `campaigns_update_task` moves a task to another board in one write.
- Ids you pass (project, row, offer, lead, cost center, knowledge base item, unit) must exist in the workspace, or nothing is written.
- Personal fields (for example a timesheet description or a lead name) are accepted only with `COLADA_ALLOW_PERSONAL_DATA=true`.
- A change by someone else between read and write is kept: the tool reads again and applies your change on top, at most 3 times. campaigns_update_project and campaigns_update_task are the exception, as in the app: they write only the fields you change, but a board move writes the whole task as read, so read the task again right before a move.
- The tools write only to an allowlist of paths below your workspace. In `projects/` only `campaigns_update_project` writes, and only `status`, `type` and `updatedAt`.
- The task tools write the task only: no notification, email or files. Assignees are not told by the app.
- Every write gets its own line in the call log, without the body.

## Torneo (Hasura)

Torneo (the backoffice app "Matches": campaigns, rounds, matches, teams, locations) keeps its data in Hasura. `hasura_schema` and `hasura_query` with `app: "torneo"` read it through Kong (`hasura-torneo`) with your own workspace token, like the Matches app does.

- Only apps in the allowlist in code can be used; today that is `torneo`. Other Hasura apps are added one by one after their permissions are checked.
- You need the realm role `torneo_app_admin` in the workspace. Without it the tools send nothing. Hasura permissions limit every table to the workspace of the call; the MCP adds no filter of its own. `tickets` and `user_config` return only your own rows.
- `hasura_query` takes exactly one operation, and it must be a query. The MCP sends only the role header of the app and never headers from the tool input. Results over 500 KB are refused.
- `torneo_create` and `torneo_update` write only the fields the Matches app writes, per table. `id`, `workspace_id`, `created_*` and `updated_*` are set by Hasura and refused as input. Nothing is ever deleted.
- Before a write the MCP checks, in one read, that every referenced campaign, round, team and location exists in the workspace, that a match round belongs to the match campaign, that the two teams differ, and that a round with matches does not move to another campaign. Timestamps need an offset (`2026-06-12T21:00:00+02:00`); campaign dates are `YYYY-MM-DD`; `round.stage` takes the 9 stage values.
- `torneo_update` reads `updated_at` of all rows first. If one differs from the value in the call, nothing is written. A row changed between that read and the mutation is reported next to the rows that were written, because Hasura does not roll back a 0-row match.

## Login

The first tool call opens the Colada login in your browser. Log in, then ask Claude to retry. The session is kept in the OS keychain (service `colada-mcp`) and lasts about one working day, also after a restart.

The session ends when your Colada login in the browser ends (about 10 hours on prod), not 10 hours after the MCP login. If you were already logged in to Colada in the browser, the MCP login reuses that browser session and gets only the time it has left. `list_workspaces` shows the end time as `sessionEndsAt`, and a `sessionNote` when it is shorter than 9.5 hours. In the last 30 minutes every tool answer has a `notice`.

For a full session before long jobs: sign out of Colada in the browser, call `logout`, then log in again through the MCP. A series of writes then does not stop in the middle.

Without a browser (for example on a server or in a scheduled job), set `COLADA_NO_BROWSER=1`. The server then never opens a login: with a valid stored session the tools work, without one every tool answers `login_required` at once.

Each realm has its own login. The first call with another realm opens a second browser login on that realm's host. Log in there with your own user of that realm.

To end the session, ask Claude to call `logout`. With several hosts and no realm, it logs out from all realms.

## Call log

Every tool call writes one line to `~/.colada-mcp/calls.log`: time, process id (`pid`), MCP client name (`client`), realm, user, workspace, tool, HTTP status, `outcome` (`ok`, `login_required`, `refused`, `backend_error` or `conflict`) and for other outcomes a short `reason` code, and for `get_api_doc`, `api_get` and `api_write` also method, service, path, query and whether `If-Match` was sent. For the Firebase tools it holds app, store, path and the query options; `where` is logged without its values. For the Hasura tools it holds the app and, for `hasura_query`, the top-level fields of the query (for example `match`), never the query text or variables; `torneo_create` and `torneo_update` log the app, the entity and the number of rows, never row values. The `campaigns_*` write tools write one line per Firebase write (method, path, retries, HTTP status); a write tool that sent nothing writes one line with `method: null` and HTTP status `null`. The log never holds tokens, request or response bodies, or header values. Query values are logged as given, so a filter on a person's email appears there.

## Data and privacy

The server can only read and change what your Colada user may read and change. But every tool answer becomes part of the AI chat and is sent to Anthropic (in Cursor: to Cursor and the model provider selected there). Ask only for the customer data you need.

## Local development

```bash
npm ci
npm run build
npm test
npx biome check .
```

Add the local build to Claude Code:

```bash
claude mcp add colada -- node /path/to/colada-mcp/dist/index.js
```

## Release

Releases are published to npm only by the `publish.yml` workflow, through npm trusted publishing (no npm token). Set the new version in `package.json`, merge to `master`, then push the tag `v<version>`.
