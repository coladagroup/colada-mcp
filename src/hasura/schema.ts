import {
  buildClientSchema,
  type GraphQLField,
  type GraphQLObjectType,
  getIntrospectionQuery,
  getNamedType,
  getNullableType,
  type IntrospectionQuery,
  isLeafType,
  isListType,
  isObjectType
} from 'graphql'
import type { App } from '../app.js'
import { fail, ResponseTooLargeError } from '../errors.js'
import { MAX_GET_DOWNLOAD_BYTES, MAX_RESPONSE_BYTES } from '../policy/size.js'
import type { ToolContext } from '../tools/run.js'
import type { HasuraApp } from './apps.js'
import { type HasuraTarget, hasuraQuery } from './client.js'

export interface TableSchema {
  name: string
  type: string
  byPk: boolean
  aggregate: boolean
  columns: Array<{ name: string; type: string }>
  relations: Array<{ name: string; kind: 'object' | 'array'; target: string }>
}

const SPECIAL_SUFFIXES = ['_aggregate', '_by_pk', '_stream']

export async function readSchema(app: App, ctx: ToolContext, hasura: HasuraApp, target: HasuraTarget) {
  let data: unknown
  try {
    data = await hasuraQuery(app, ctx, hasura, target, {
      query: getIntrospectionQuery({ descriptions: false }),
      maxBytes: MAX_GET_DOWNLOAD_BYTES
    })
  } catch (err) {
    if (err instanceof ResponseTooLargeError) throw fail.hasuraSchemaTooLarge(hasura.name)
    throw err
  }
  const tables = compactSchema(data as IntrospectionQuery)
  const result = {
    app: hasura.name,
    role: hasura.role,
    note: 'Each table is a query field that takes where, order_by, limit, offset and distinct_on. byPk: <table>_by_pk(id) exists. aggregate: <table>_aggregate exists. A type ending in "!" is not null.',
    tables
  }
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE_BYTES) throw fail.hasuraSchemaTooLarge(hasura.name)
  return result
}

export function compactSchema(introspection: IntrospectionQuery): TableSchema[] {
  const schema = buildClientSchema(introspection)
  const rootFields = schema.getQueryType()?.getFields() ?? {}
  const names = new Set(Object.keys(rootFields))
  const tables: TableSchema[] = []
  for (const field of Object.values(rootFields)) {
    if (SPECIAL_SUFFIXES.some((suffix) => field.name.endsWith(suffix)) || field.name.startsWith('__')) continue
    const listType = getNullableType(field.type)
    const rowType = getNamedType(field.type)
    if (!isListType(listType) || !isObjectType(rowType)) continue
    tables.push({
      name: field.name,
      type: rowType.name,
      byPk: names.has(`${field.name}_by_pk`),
      aggregate: names.has(`${field.name}_aggregate`),
      ...membersOf(rowType)
    })
  }
  return tables.sort((a, b) => a.name.localeCompare(b.name))
}

function membersOf(type: GraphQLObjectType): Pick<TableSchema, 'columns' | 'relations'> {
  const columns: TableSchema['columns'] = []
  const relations: TableSchema['relations'] = []
  for (const field of Object.values(type.getFields()) as GraphQLField<unknown, unknown>[]) {
    const named = getNamedType(field.type)
    if (isLeafType(named)) {
      columns.push({ name: field.name, type: String(field.type) })
    } else if (isObjectType(named) && !field.name.endsWith('_aggregate')) {
      const kind = isListType(getNullableType(field.type)) ? 'array' : 'object'
      relations.push({ name: field.name, kind, target: named.name })
    }
  }
  return { columns, relations }
}
