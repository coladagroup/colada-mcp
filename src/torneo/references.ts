import type { App } from '../app.js'
import { fail } from '../errors.js'
import type { HasuraApp } from '../hasura/apps.js'
import { type HasuraConnection, hasuraPost } from '../hasura/client.js'
import type { ToolContext } from '../tools/run.js'
import { type FieldValue, ROUND_STAGES, type TorneoEntity } from './entities.js'

type Table = 'campaign' | 'round' | 'team' | 'location'

const REFERENCES: Partial<Record<TorneoEntity, Record<string, Table>>> = {
  match: {
    campaign_id: 'campaign',
    round_id: 'round',
    first_team_id: 'team',
    second_team_id: 'team',
    location_id: 'location'
  },
  round: { campaign_id: 'campaign' }
}

const TIMESTAMP_FIELDS: Partial<Record<TorneoEntity, readonly string[]>> = {
  match: ['match_datetime'],
  round: ['start_date', 'end_date']
}

const DATE_FIELDS: Partial<Record<TorneoEntity, readonly string[]>> = { campaign: ['start_date', 'end_date'] }

export const STORED_REFERENCE_FIELDS: Partial<Record<TorneoEntity, readonly string[]>> = {
  match: ['campaign_id', 'round_id', 'first_team_id', 'second_team_id'],
  round: ['campaign_id']
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

export interface ReferenceRow {
  index: number
  values: Record<string, FieldValue>
  changed: ReadonlySet<string>
  id?: string
  before?: Record<string, FieldValue>
}

interface Found {
  id: string
  campaign_id?: string
  round_id?: string
}

export function checkValues(entity: TorneoEntity, index: number, row: Record<string, FieldValue>) {
  for (const [field, value] of Object.entries(row)) {
    if (TIMESTAMP_FIELDS[entity]?.includes(field) && value !== null) {
      const match = typeof value === 'string' ? TIMESTAMP.exec(value) : null
      if (match === null || !realDate(match[1] ?? '') || Number.isNaN(Date.parse(value as string))) {
        throw fail.torneoRowRefused(
          index,
          field,
          'give ISO 8601 with a UTC offset in the location timezone, for example 2026-06-12T21:00:00+02:00 (Z also counts).'
        )
      }
    }
    if (DATE_FIELDS[entity]?.includes(field) && !(typeof value === 'string' && DATE.test(value) && realDate(value))) {
      throw fail.torneoRowRefused(index, field, 'give a date as YYYY-MM-DD, for example 2026-06-12.')
    }
    if (entity === 'round' && field === 'stage' && !(ROUND_STAGES as readonly unknown[]).includes(value)) {
      throw fail.torneoRowRefused(index, field, `it must be one of ${ROUND_STAGES.join(', ')}.`)
    }
    if (REFERENCES[entity]?.[field] !== undefined && value !== null && typeof value !== 'string') {
      throw fail.torneoRowRefused(index, field, 'give the id as a string, or null.')
    }
  }
}

export async function checkReferences(
  app: App,
  ctx: ToolContext,
  hasura: HasuraApp,
  connection: HasuraConnection,
  entity: TorneoEntity,
  rows: ReferenceRow[]
) {
  const references = REFERENCES[entity]
  if (references === undefined) return
  const wanted: Record<Table, Set<string>> = {
    campaign: new Set(),
    round: new Set(),
    team: new Set(),
    location: new Set()
  }
  for (const { values, changed } of rows) {
    for (const [field, table] of Object.entries(references)) {
      const value = values[field]
      if (changed.has(field) && typeof value === 'string') wanted[table].add(value)
    }
    if (needsRoundCheck(entity, changed) && typeof values.round_id === 'string') wanted.round.add(values.round_id)
  }
  const moved = rows.filter(
    ({ id, before, values, changed }) =>
      entity === 'round' && id !== undefined && changed.has('campaign_id') && before?.campaign_id !== values.campaign_id
  )
  const tables = (Object.keys(wanted) as Table[]).filter((table) => wanted[table].size > 0)
  const reads: { name: Table | 'match'; where: unknown; select: string }[] = tables.map((table) => ({
    name: table,
    where: { id: { _in: [...wanted[table]] } },
    select: table === 'round' ? 'id campaign_id' : 'id'
  }))
  if (moved.length > 0) {
    reads.push({
      name: 'match',
      where: { round_id: { _in: moved.map((row) => row.id as string) } },
      select: 'id round_id campaign_id'
    })
  }
  const found = reads.length === 0 ? {} : await readReferences(app, ctx, hasura, connection, reads)
  const rounds = new Map((found.round ?? []).map((round) => [round.id, round.campaign_id]))
  const ids = Object.fromEntries(tables.map((table) => [table, new Set((found[table] ?? []).map((row) => row.id))]))

  const problems: string[] = []
  for (const { index, values, changed } of rows) {
    for (const [field, table] of Object.entries(references)) {
      const value = values[field]
      if (changed.has(field) && typeof value === 'string' && !ids[table]?.has(value)) {
        problems.push(`row ${index}, "${field}": ${table} ${value} is not found in this workspace`)
      }
    }
    const roundId = values.round_id
    const campaignId = values.campaign_id
    if (
      needsRoundCheck(entity, changed) &&
      typeof roundId === 'string' &&
      typeof campaignId === 'string' &&
      rounds.has(roundId)
    ) {
      const campaign = rounds.get(roundId)
      if (campaign !== campaignId) {
        problems.push(
          `row ${index}, "round_id": round ${roundId} belongs to campaign ${campaign}, not to campaign ${campaignId}`
        )
      }
    }
    const teamChanged = changed.has('first_team_id') || changed.has('second_team_id')
    if (entity === 'match' && teamChanged && values.first_team_id !== null && values.first_team_id !== undefined) {
      if (values.first_team_id === values.second_team_id) {
        problems.push(`row ${index}, "second_team_id": it is the same team as first_team_id`)
      }
    }
  }
  for (const { index, id, values } of moved) {
    const others = (found.match ?? []).filter(
      (match) => match.round_id === id && match.campaign_id !== values.campaign_id
    )
    if (others.length > 0) {
      problems.push(
        `row ${index}, "campaign_id": round ${id} has ${others.length} matches of campaign ${others[0]?.campaign_id}; a round with matches cannot move to another campaign`
      )
    }
  }
  if (problems.length > 0) throw fail.torneoReferences(problems)
}

function needsRoundCheck(entity: TorneoEntity, changed: ReadonlySet<string>): boolean {
  return entity === 'match' && (changed.has('campaign_id') || changed.has('round_id'))
}

async function readReferences(
  app: App,
  ctx: ToolContext,
  hasura: HasuraApp,
  connection: HasuraConnection,
  reads: { name: string; where: unknown; select: string }[]
) {
  const variables = Object.fromEntries(reads.map((read) => [read.name, read.where]))
  const declarations = reads.map((read) => `$${read.name}: ${read.name}_bool_exp!`).join(', ')
  const selections = reads.map((read) => `${read.name}(where: $${read.name}) { ${read.select} }`).join(' ')
  return (await hasuraPost(app, ctx, hasura, connection, {
    query: `query TorneoReferences(${declarations}) { ${selections} }`,
    variables
  })) as Partial<Record<Table | 'match', Found[]>>
}

function realDate(text: string): boolean {
  const [year, month, day] = text.split('-').map(Number)
  const date = new Date(Date.UTC(year ?? 0, (month ?? 0) - 1, day ?? 0))
  return date.getUTCFullYear() === year && date.getUTCMonth() === (month ?? 0) - 1 && date.getUTCDate() === day
}
