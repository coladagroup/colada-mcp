import type { App } from '../app.js'
import { fail, ToolError } from '../errors.js'
import { hasuraApp } from '../hasura/apps.js'
import { type HasuraConnection, type HasuraTarget, hasuraPost, openHasura } from '../hasura/client.js'
import type { HasuraWriteToolContext, PlannedMutation } from '../tools/run.js'
import { ENTITY_FIELDS, type FieldValue, PRESET_FIELDS, type TorneoEntity } from './entities.js'
import { checkReferences, checkValues, STORED_REFERENCE_FIELDS } from './references.js'

export const TORNEO_CREATE = 'torneo_create'
export const TORNEO_UPDATE = 'torneo_update'

export interface CreateInput extends HasuraTarget {
  entity: TorneoEntity
  rows: Record<string, FieldValue>[]
}

export interface UpdateRow {
  id: string
  updated_at: string
  [field: string]: FieldValue
}

export interface UpdateInput extends HasuraTarget {
  entity: TorneoEntity
  rows: UpdateRow[]
}

interface WrittenRow {
  row: number
  id: string
  updated_at: string
}

interface Returned {
  affected_rows?: number
  returning?: ({ id: string; updated_at: string } & Record<string, FieldValue>)[]
}

const WRITE_NOT_SENT = new Set(['hasuraErrors', 'writeUnauthorized'])

const torneo = hasuraApp('torneo')

export async function createRows(app: App, ctx: HasuraWriteToolContext, input: CreateInput) {
  const allowed = ENTITY_FIELDS[input.entity].create
  input.rows.forEach((row, index) => {
    for (const field of Object.keys(row)) checkField(index, field, allowed, field === 'id')
    checkValues(input.entity, index, row)
  })
  const connection = await openHasura(app, ctx, torneo, input)
  await checkReferences(
    app,
    ctx,
    torneo,
    connection,
    input.entity,
    input.rows.map((values, index) => ({ index, values, changed: new Set(Object.keys(values)) }))
  )
  const planned: PlannedMutation = {
    mutation: `mutation TorneoCreate($objects: [${input.entity}_insert_input!]!) { insert_${input.entity}(objects: $objects) { returning { ${['id', 'updated_at', ...allowed].join(' ')} } } }`,
    variables: { objects: input.rows }
  }
  ctx.planned = planned
  if (ctx.preview) return { app: torneo.name, entity: input.entity, rows: input.rows.length }
  const data = (await send(app, ctx, connection, planned)) as Record<string, Returned>
  const written = data[`insert_${input.entity}`]?.returning ?? []
  return { app: torneo.name, entity: input.entity, written }
}

export async function updateRows(app: App, ctx: HasuraWriteToolContext, input: UpdateInput) {
  const allowed = ENTITY_FIELDS[input.entity].update
  const firstIndex = new Map<string, number>()
  const changes = input.rows.map((row, index) => {
    const { id, updated_at: updatedAt, ...set } = row
    const first = firstIndex.get(id)
    if (first !== undefined) throw fail.torneoDuplicateId(index, id, first)
    firstIndex.set(id, index)
    const fields = Object.keys(set)
    if (fields.length === 0) throw fail.torneoNoFields(index)
    for (const field of fields) checkField(index, field, allowed, false)
    checkValues(input.entity, index, set)
    return { id, updatedAt, set }
  })
  const connection = await openHasura(app, ctx, torneo, input)

  const stored = STORED_REFERENCE_FIELDS[input.entity] ?? []
  const current = (await hasuraPost(app, ctx, torneo, connection, {
    query: `query TorneoCheck($where: ${input.entity}_bool_exp!) { ${input.entity}(where: $where) { ${['id', 'updated_at', ...stored].join(' ')} } }`,
    variables: { where: { id: { _in: changes.map((change) => change.id) } } }
  })) as Record<string, ({ id: string; updated_at: string } & Record<string, FieldValue>)[]>
  const found = new Map((current[input.entity] ?? []).map((row) => [row.id, row]))
  const stale = changes.flatMap(({ id, updatedAt }, index) => {
    const now = found.get(id)?.updated_at
    if (now === undefined) return [`row ${index} (${id}) is not found in this workspace`]
    return now === updatedAt ? [] : [`row ${index} (${id}) has updated_at ${now}, you sent ${updatedAt}`]
  })
  if (stale.length > 0) throw fail.torneoStale(input.entity, stale)
  await checkReferences(
    app,
    ctx,
    torneo,
    connection,
    input.entity,
    changes.map(({ id, set }, index) => {
      const row = found.get(id) ?? {}
      const before = Object.fromEntries(
        stored.map((field) => [field, (row as Record<string, FieldValue>)[field] ?? null])
      )
      return { index, id, before, values: { ...before, ...set }, changed: new Set(Object.keys(set)) }
    })
  )

  const variables: Record<string, unknown> = {}
  const fields = changes.map(({ id, updatedAt, set }, index) => {
    variables[`w${index}`] = { id: { _eq: id }, updated_at: { _eq: updatedAt } }
    variables[`s${index}`] = set
    return `r${index}: update_${input.entity}(where: $w${index}, _set: $s${index}) { affected_rows returning { id updated_at } }`
  })
  const declarations = changes.map(
    (_change, index) => `$w${index}: ${input.entity}_bool_exp!, $s${index}: ${input.entity}_set_input!`
  )
  const planned: PlannedMutation = {
    mutation: `mutation TorneoUpdate(${declarations.join(', ')}) { ${fields.join(' ')} }`,
    variables
  }
  ctx.planned = planned
  if (ctx.preview) return { app: torneo.name, entity: input.entity, rows: changes.length, checked: changes.length }

  const data = (await send(app, ctx, connection, planned)) as Record<string, Returned>
  const written: WrittenRow[] = []
  const conflicts: string[] = []
  changes.forEach(({ id }, index) => {
    const returned = data[`r${index}`]?.returning?.[0]
    if (returned === undefined) conflicts.push(`row ${index} (${id})`)
    else written.push({ row: index, id: returned.id, updated_at: returned.updated_at })
  })
  if (conflicts.length > 0) {
    throw fail.torneoPartialConflict(
      input.entity,
      written.map((row) => `row ${row.row} (${row.id}, ${row.updated_at})`),
      conflicts
    )
  }
  return { app: torneo.name, entity: input.entity, written }
}

function checkField(index: number, field: string, allowed: readonly string[], isId: boolean) {
  if (isId) throw fail.torneoRowRefused(index, field, 'Hasura creates the id; do not send it.')
  if ((PRESET_FIELDS as readonly string[]).includes(field)) {
    throw fail.torneoRowRefused(index, field, 'Hasura sets it from your login and the time of the write.')
  }
  if (!allowed.includes(field)) {
    throw fail.torneoRowRefused(index, field, `it is not a field this tool writes. Allowed: ${allowed.join(', ')}.`)
  }
}

async function send(app: App, ctx: HasuraWriteToolContext, connection: HasuraConnection, planned: PlannedMutation) {
  try {
    return await hasuraPost(app, ctx, torneo, connection, {
      query: planned.mutation,
      variables: planned.variables,
      write: true
    })
  } catch (err) {
    if (err instanceof ToolError && err.outcome === 'backend_error' && !WRITE_NOT_SENT.has(err.reason ?? '')) {
      throw fail.torneoWriteUnknown(err.message)
    }
    throw err
  }
}
