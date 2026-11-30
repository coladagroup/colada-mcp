import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { App } from '../app.js'
import { HASURA_APP_NAMES, hasuraApp } from '../hasura/apps.js'
import { hasuraQuery } from '../hasura/client.js'
import { checkQueryDocument } from '../hasura/guard.js'
import { readSchema } from '../hasura/schema.js'
import { realmShape, runHasuraTool, workspaceInput } from './run.js'

const appInput = z
  .string()
  .min(1)
  .max(50)
  .describe(`Hasura app. Allowed: ${HASURA_APP_NAMES.map((name) => `"${name}"`).join(', ')}.`)

export function registerHasuraSchema(server: McpServer, app: App) {
  server.registerTool(
    'hasura_schema',
    {
      description:
        'Tables of a Hasura app as your role in one workspace sees them: columns with GraphQL types, object and array relations, and whether <table>_by_pk and <table>_aggregate exist. Call it before hasura_query. Read the "Torneo (Hasura)" part of get_conventions first.',
      inputSchema: { ...realmShape(app), workspace: workspaceInput, app: appInput },
      annotations: { readOnlyHint: true }
    },
    (params) =>
      runHasuraTool(app, 'hasura_schema', params.realm, { app: params.app, fields: [] }, (ctx) =>
        readSchema(app, ctx, hasuraApp(params.app), params)
      )
  )
}

export function registerHasuraQuery(server: McpServer, app: App) {
  server.registerTool(
    'hasura_query',
    {
      description:
        'Runs one GraphQL query against a Hasura app in one workspace, with your own role. Exactly one operation, and it must be a query: mutations and subscriptions are refused. Hasura permissions limit rows to the workspace. Results over 500 KB are refused: select fewer fields or add limit. Returns "data".',
      inputSchema: {
        ...realmShape(app),
        workspace: workspaceInput,
        app: appInput,
        query: z
          .string()
          .min(1)
          .max(20_000)
          .describe('GraphQL document with one query, for example "{ match(limit: 10) { id match_datetime } }".'),
        variables: z.record(z.string(), z.unknown()).optional().describe('Values for the $variables of the query.')
      },
      annotations: { readOnlyHint: true }
    },
    (params) =>
      runHasuraTool(app, 'hasura_query', params.realm, { app: params.app, fields: [] }, async (ctx) => {
        const hasura = hasuraApp(params.app)
        ctx.call.fields = checkQueryDocument(params.query)
        const data = await hasuraQuery(app, ctx, hasura, params, {
          query: params.query,
          variables: params.variables
        })
        return { app: hasura.name, data }
      })
  )
}
