import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { App } from '../app.js'
import { ENTITY_FIELDS, TORNEO_ENTITIES } from '../torneo/entities.js'
import { createRows, TORNEO_CREATE, TORNEO_UPDATE, updateRows } from '../torneo/writes.js'
import {
  previewShape,
  realmShape,
  runHasuraWriteTool,
  WRITE_TOOL_ANNOTATIONS,
  withoutPreview,
  workspaceInput,
  writeInput
} from './run.js'

export const MAX_TORNEO_ROWS = 25

const value = z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()])

const entityInput = z.enum(TORNEO_ENTITIES).describe('Torneo table to write.')

function fieldList(kind: 'create' | 'update') {
  return TORNEO_ENTITIES.map((entity) => `${entity}: ${ENTITY_FIELDS[entity][kind].join(', ')}`).join('. ')
}

const SAFETY =
  'All rows go in one mutation, and the write cannot be undone. Call with preview: true first, show the user the planned mutation, and send the same input again after a yes; on prod hosts the real call needs the previewId from that preview. Hasura sets workspace_id, created_* and updated_*.'

export function registerTorneoTools(server: McpServer, app: App) {
  server.registerTool(
    TORNEO_CREATE,
    {
      description: `Creates 1–${MAX_TORNEO_ROWS} rows of one torneo (Matches) table in one workspace. Fields per table: ${fieldList('create')}. ${SAFETY} Returns the new id and updated_at of each row in "written".`,
      inputSchema: writeInput({
        ...realmShape(app),
        workspace: workspaceInput,
        ...previewShape,
        entity: entityInput,
        rows: z
          .array(z.record(z.string(), value))
          .min(1)
          .max(MAX_TORNEO_ROWS)
          .describe('New rows: field names as keys. No id.')
      }),
      annotations: WRITE_TOOL_ANNOTATIONS
    },
    (params) =>
      runHasuraWriteTool(
        app,
        TORNEO_CREATE,
        params,
        { app: 'torneo', entity: params.entity, rows: params.rows.length },
        (ctx) => createRows(app, ctx, withoutPreview(params))
      )
  )
  server.registerTool(
    TORNEO_UPDATE,
    {
      description: `Changes 1–${MAX_TORNEO_ROWS} rows of one torneo (Matches) table in one workspace. Each row has id, the updated_at you read with hasura_query (as the exact string), and only the fields to change. Fields per table: ${fieldList('update')}. Archive or restore a match or campaign with archived; rows cannot be deleted. If any row changed since you read it, nothing is written and the answer names the rows. ${SAFETY} Returns the new updated_at of each row in "written".`,
      inputSchema: writeInput({
        ...realmShape(app),
        workspace: workspaceInput,
        ...previewShape,
        entity: entityInput,
        rows: z
          .array(
            z
              .object({
                id: z.string().min(1).max(100).describe('Row id.'),
                updated_at: z.string().min(1).max(100).describe('updated_at of the row as hasura_query returned it.')
              })
              .catchall(value)
          )
          .min(1)
          .max(MAX_TORNEO_ROWS)
          .describe('Rows to change: id, updated_at and the changed fields.')
      }),
      annotations: WRITE_TOOL_ANNOTATIONS
    },
    (params) =>
      runHasuraWriteTool(
        app,
        TORNEO_UPDATE,
        params,
        { app: 'torneo', entity: params.entity, rows: params.rows.length },
        (ctx) => updateRows(app, ctx, withoutPreview(params))
      )
  )
}
