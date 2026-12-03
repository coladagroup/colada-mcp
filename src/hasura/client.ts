import { callBackend } from '../api/backend.js'
import type { App } from '../app.js'
import { decodeClaims, realmRolesOf } from '../auth/jwt.js'
import type { RealmSession } from '../auth/session.js'
import { fail, messages, ResponseTooLargeError, ToolError } from '../errors.js'
import { MAX_RESPONSE_BYTES } from '../policy/size.js'
import { openRealm, type ToolContext } from '../tools/run.js'
import { graphqlPath, type HasuraApp } from './apps.js'

export interface HasuraTarget {
  realm?: string
  workspace?: string
}

export interface HasuraRequest {
  query: string
  variables?: Record<string, unknown>
  maxBytes?: number
}

const MAX_ERRORS_SHOWN = 5
const SERVER_ERROR_CODES = new Set(['postgres-error', 'unexpected', 'internal-error'])

export interface HasuraConnection {
  session: RealmSession
  workspaceId: string
}

export async function hasuraQuery(
  app: App,
  ctx: ToolContext,
  hasura: HasuraApp,
  target: HasuraTarget,
  request: HasuraRequest
): Promise<unknown> {
  return hasuraPost(app, ctx, hasura, await openHasura(app, ctx, hasura, target), request)
}

export async function openHasura(
  app: App,
  ctx: ToolContext,
  hasura: HasuraApp,
  target: HasuraTarget
): Promise<HasuraConnection> {
  const { session, directory } = await openRealm(app, ctx, target.realm)
  const workspace = await directory.resolve(target.workspace, ctx.state)
  ctx.workspace = workspace
  const roles = realmRolesOf(decodeClaims(await session.workspaceToken(workspace.id)))
  if (!roles.includes(hasura.role)) throw fail.hasuraNoAccess(hasura.name, workspace.name ?? workspace.id, hasura.role)
  return { session, workspaceId: workspace.id }
}

export async function hasuraPost(
  app: App,
  ctx: ToolContext,
  hasura: HasuraApp,
  connection: HasuraConnection,
  request: HasuraRequest & { write?: boolean }
): Promise<unknown> {
  const write = request.write === true
  let body: unknown
  try {
    const response = await callBackend(
      app.api,
      connection.session,
      {
        workspaceId: connection.workspaceId,
        method: 'POST',
        path: graphqlPath(hasura),
        headers: { 'x-hasura-role': hasura.role },
        body: { query: request.query, ...(request.variables === undefined ? {} : { variables: request.variables }) },
        maxBytes: request.maxBytes ?? MAX_RESPONSE_BYTES,
        write
      },
      ctx.state
    )
    body = response.body
  } catch (err) {
    if (err instanceof ResponseTooLargeError && request.maxBytes === undefined) throw fail.hasuraResultTooLarge()
    throw err
  }
  const { data, errors } = (body ?? {}) as { data?: unknown; errors?: unknown }
  if (Array.isArray(errors) && errors.length > 0) {
    const outcome = errors.some((error) => SERVER_ERROR_CODES.has(codeOf(error))) ? 'backend_error' : 'refused'
    throw new ToolError(messages.hasuraErrors(hasura.name, errorText(errors), write), outcome, 'hasuraErrors')
  }
  if (data === undefined || data === null) throw fail.failed('POST', graphqlPath(hasura), ctx.state.httpStatus)
  return data
}

function errorText(errors: unknown[]): string {
  const shown = errors.slice(0, MAX_ERRORS_SHOWN).map((error) => {
    const { message } = (error ?? {}) as { message?: unknown }
    const code = codeOf(error)
    return `${typeof message === 'string' ? message : 'unknown error'}${code === '' ? '' : ` [${code}]`}`
  })
  const more = errors.length > MAX_ERRORS_SHOWN ? ` … and ${errors.length - MAX_ERRORS_SHOWN} more` : ''
  return `${shown.join('; ')}${more}`
}

function codeOf(error: unknown): string {
  const code = (error as { extensions?: { code?: unknown } } | null)?.extensions?.code
  return typeof code === 'string' ? code : ''
}
