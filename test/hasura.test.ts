import { buildSchema, introspectionFromSchema } from 'graphql'
import { afterEach, describe, expect, it } from 'vitest'
import { realmRolesOf } from '../src/auth/jwt.js'
import { CONVENTIONS, INSTRUCTIONS } from '../src/conventions.js'
import { createHarness, FakeWorld, type Harness, json, type Recorded, WS_A, WS_B, workspace } from './harness.js'

const GRAPHQL_PATH = '/_gw/hasura-torneo/api/v1/graphql'

const TORNEO_SDL = `
  scalar uuid
  scalar timestamptz
  scalar date
  type team { id: uuid! name: String! country: String workspace_id: uuid! }
  type location { id: uuid! name: String! timezone: String }
  type round { id: uuid! campaign_id: uuid! name: String stage: String number: Int start_date: date end_date: date updated_at: timestamptz! }
  type campaign { id: uuid! name: String! archived: Boolean! guests_campaign_id: uuid }
  type tickets { id: uuid! match_id: uuid user_id: uuid }
  type tickets_aggregate { count: Int }
  type match {
    id: uuid!
    campaign_id: uuid!
    round_id: uuid
    match_datetime: timestamptz
    guests_event_id: uuid
    updated_at: timestamptz!
    campaign: campaign!
    first_team: team
    second_team: team
    location: location
    round: round
    tickets: [tickets!]!
    tickets_aggregate: tickets_aggregate!
  }
  type match_aggregate { count: Int }
  type query_root {
    match(limit: Int): [match!]!
    match_by_pk(id: uuid!): match
    match_aggregate: match_aggregate!
    match_stream: [match!]!
    round(limit: Int): [round!]!
    round_by_pk(id: uuid!): round
    team: [team!]!
    location: [location!]!
    campaign: [campaign!]!
    tickets: [tickets!]!
  }
  schema { query: query_root }
`

interface HasuraWorld {
  world: FakeWorld
  answer: (body: Record<string, unknown>) => Response
}

const harnesses: Harness[] = []

afterEach(async () => {
  while (harnesses.length) await harnesses.pop()?.close()
})

async function setup(roles: Record<string, string[]> = { [WS_A]: ['torneo_app_admin'] }) {
  const world = new FakeWorld()
  world.addRealm('stage-admin.colada365.com', {
    user: 'frank',
    members: [WS_A, WS_B],
    workspaces: [workspace(WS_A, 'Alpha'), workspace(WS_B, 'Beta')]
  })
  for (const [id, list] of Object.entries(roles)) world.realmRoles.set(id, list)
  const fake: HasuraWorld = { world, answer: () => json(200, { data: { match: [{ id: 'm1' }] } }) }
  world.backendRaw.set(GRAPHQL_PATH, () => {
    const request = hasuraRequests(world).at(-1)
    return fake.answer(JSON.parse(request?.body ?? '{}'))
  })
  const h = await createHarness(world)
  world.seedRefreshToken('stage-admin.colada365.com', h.store)
  harnesses.push(h)
  return { h, world, fake }
}

function hasuraRequests(world: FakeWorld): Recorded[] {
  return world.requests.filter((r) => r.url.pathname === GRAPHQL_PATH)
}

function query(h: Harness, args: Record<string, unknown>) {
  return h.call('hasura_query', { workspace: WS_A, app: 'torneo', ...args })
}

function tokenClaims(request: Recorded | undefined): Record<string, unknown> {
  const token = (request?.headers.authorization ?? '').replace(/^Bearer /, '')
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
}

describe('realmRolesOf', () => {
  it('reads string roles of realm_access and ignores everything else', () => {
    expect(realmRolesOf({ realm_access: { roles: ['torneo_app_admin', 7, null, 'x'] } })).toEqual([
      'torneo_app_admin',
      'x'
    ])
    expect(realmRolesOf({})).toEqual([])
    expect(realmRolesOf({ realm_access: null })).toEqual([])
    expect(realmRolesOf({ realm_access: { roles: 'torneo_app_admin' } })).toEqual([])
  })
})

describe('hasura_query', () => {
  it('AC3: posts the query to Kong hasura-torneo with the workspace token and the app role, outside the write budget', async () => {
    const { h, world } = await setup()
    const result = await query(h, { query: 'query M($n: Int) { match(limit: $n) { id } }', variables: { n: 5 } })

    expect(result.isError).toBe(false)
    expect(result.body).toMatchObject({ workspace: { id: WS_A }, app: 'torneo', data: { match: [{ id: 'm1' }] } })
    const request = hasuraRequests(world).at(-1)
    expect(request?.method).toBe('POST')
    expect(request?.headers['x-hasura-role']).toBe('torneo_app_admin')
    expect(tokenClaims(request).COLADA_WORKSPACE_ID).toBe(WS_A)
    expect(JSON.parse(request?.body ?? '')).toEqual({
      query: 'query M($n: Int) { match(limit: $n) { id } }',
      variables: { n: 5 }
    })
    expect(h.app.api.remainingWrites()).toBe(60)
  })

  it('AC1: refuses mutations, subscriptions, several operations and invalid GraphQL before any request', async () => {
    const { h, world } = await setup()
    const before = world.requests.length
    const documents = [
      'mutation { delete_match(where: {}) { affected_rows } }',
      'subscription { match { id } }',
      'query A { match { id } } query B { team { id } }',
      '{ match { id } } mutation { delete_team(where: {}) { affected_rows } }',
      'query { match { id }',
      'fragment F on match { id }'
    ]
    for (const document of documents) {
      const result = await query(h, { query: document })
      expect(result.isError, document).toBe(true)
      expect(String(result.body.error), document).toMatch(/^The query was refused: .*Nothing was sent\.$/)
    }
    expect(world.requests.slice(before)).toEqual([])
    expect(h.logs.slice(-documents.length).map((entry) => entry.outcome)).toEqual(documents.map(() => 'refused'))
  })

  it('AC1: accepts an anonymous query, fragments, and the word mutation inside a string or a comment', async () => {
    const { h } = await setup()
    const documents = [
      '{ match { id } }',
      'query { match(where: {stage: {_eq: "mutation { x }"}}) { id } } # mutation { delete_match }',
      'query { ...Rows } fragment Rows on query_root { match { id } team { id } }'
    ]
    for (const document of documents) {
      expect((await query(h, { query: document })).isError, document).toBe(false)
    }
  })

  it('AC2: refuses an app outside the allowlist and lists the allowed apps, without any request', async () => {
    const { h, world } = await setup()
    const before = world.requests.length
    for (const tool of ['hasura_query', 'hasura_schema']) {
      const result = await h.call(tool, { workspace: WS_A, app: 'assets', query: '{ a { id } }' })
      expect(result.isError, tool).toBe(true)
      expect(result.body.error).toBe('Hasura app "assets" is not allowed. Allowed apps: torneo.')
    }
    expect(world.requests.slice(before)).toEqual([])
  })

  it('AC2: an inherited object key is not an app', async () => {
    const { h } = await setup()
    const result = await query(h, { app: 'constructor', query: '{ match { id } }' })
    expect(result.body.error).toBe('Hasura app "constructor" is not allowed. Allowed apps: torneo.')
  })

  it('AC4: without the realm role torneo_app_admin in the workspace nothing goes to Hasura', async () => {
    const { h, world } = await setup({ [WS_A]: ['torneo_app_admin'], [WS_B]: ['campaigns_app_planner'] })
    for (const tool of ['hasura_query', 'hasura_schema']) {
      const result = await h.call(tool, { workspace: 'Beta', app: 'torneo', query: '{ match { id } }' })
      expect(result.isError, tool).toBe(true)
      expect(String(result.body.error)).toContain('no torneo access in workspace Beta')
      expect(h.logs.at(-1)?.outcome).toBe('refused')
    }
    expect(hasuraRequests(world)).toEqual([])
  })

  it('AC4: a token without realm_access is refused too', async () => {
    const { h, world } = await setup({})
    const result = await query(h, { query: '{ match { id } }' })
    expect(String(result.body.error)).toContain('no torneo access in workspace')
    expect(hasuraRequests(world)).toEqual([])
  })

  it('review 4: Hasura server errors are logged as backend_error, query errors as refused', async () => {
    const { h, fake } = await setup()
    fake.answer = () =>
      json(200, { errors: [{ message: 'database query error', extensions: { code: 'postgres-error' } }] })
    await query(h, { query: '{ match { id } }' })
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'backend_error', reason: 'hasuraErrors' })
    fake.answer = () => json(200, { errors: [{ message: 'no field', extensions: { code: 'validation-failed' } }] })
    await query(h, { query: '{ match { id } }' })
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'refused', reason: 'hasuraErrors' })
  })

  it('review 5: a valid query with too many tokens is refused as too long, not as invalid GraphQL', async () => {
    const { h, world } = await setup()
    const ids = '1 '.repeat(5500)
    const result = await query(h, { query: `{ match(where: {number: {_in: [${ids}]}}) { id } }` })
    expect(result.isError).toBe(true)
    expect(result.body.error).toBe(
      'The query was refused: it is too long (more than 5000 tokens); split it into several queries. Nothing was sent.'
    )
    expect(hasuraRequests(world)).toEqual([])
  })

  it('AC5: an answer over 500 KB is refused with a hint to narrow the query', async () => {
    const { h, fake } = await setup()
    fake.answer = () => json(200, { data: { match: [{ id: 'x'.repeat(520_000) }] } })
    const result = await query(h, { query: '{ match { id } }' })
    expect(result.isError).toBe(true)
    expect(result.body.error).toBe(
      'The result is larger than 500 KB and is not returned. Select fewer fields, add "limit", or use a narrower "where".'
    )
  })

  it('AC6: Hasura errors in an HTTP 200 answer come back as a tool error with the Hasura message', async () => {
    const { h, fake } = await setup()
    fake.answer = () =>
      json(200, {
        errors: [
          {
            message: "field 'nope' not found in type: 'match'",
            extensions: { path: '$.selectionSet.match.selectionSet.nope', code: 'validation-failed' }
          }
        ]
      })
    const result = await query(h, { query: '{ match { nope } }' })
    expect(result.isError).toBe(true)
    expect(result.body.error).toBe(
      "torneo (Hasura) returned errors: field 'nope' not found in type: 'match' [validation-failed]"
    )
  })

  it('B5: x-hasura headers from the tool input are never forwarded', async () => {
    const { h, world } = await setup()
    await query(h, {
      query: '{ match { id } }',
      headers: { 'x-hasura-role': 'admin', 'x-hasura-workspace-id': WS_B, 'x-hasura-admin-secret': 'nope' },
      'x-hasura-role': 'admin'
    })
    const request = hasuraRequests(world).at(-1)
    const hasuraHeaders = Object.entries(request?.headers ?? {}).filter(([name]) => name.startsWith('x-hasura-'))
    expect(hasuraHeaders).toEqual([['x-hasura-role', 'torneo_app_admin']])
  })

  it('AC14: the call log holds the app and the top-level fields, never the query or variables', async () => {
    const { h } = await setup()
    await query(h, {
      query: 'query Q($id: uuid) { match(where: {id: {_eq: $id}}) { id } team { id } }',
      variables: { id: 'secret-filter-value' }
    })
    const entry = h.logs.at(-1) ?? {}
    expect(Object.keys(entry).sort()).toEqual(
      [
        'app',
        'client',
        'fields',
        'httpStatus',
        'outcome',
        'pid',
        'realm',
        'reason',
        'time',
        'tool',
        'user',
        'workspace'
      ].sort()
    )
    expect(entry).toMatchObject({ tool: 'hasura_query', app: 'torneo', fields: ['match', 'team'], outcome: 'ok' })
    expect(JSON.stringify(entry)).not.toContain('secret-filter-value')
  })

  it('AC14: a refused query is logged with outcome refused and no fields', async () => {
    const { h } = await setup()
    await query(h, { query: 'mutation { delete_match(where: {}) { affected_rows } }' })
    expect(h.logs.at(-1)).toMatchObject({ tool: 'hasura_query', app: 'torneo', fields: [], outcome: 'refused' })
  })
})

describe('hasura_schema', () => {
  function introspectionAnswer(fake: HasuraWorld, padding = 0) {
    const data = introspectionFromSchema(buildSchema(TORNEO_SDL))
    fake.answer = () => json(200, { data, ...(padding > 0 ? { extensions: { pad: 'x'.repeat(padding) } } : {}) })
  }

  it('AC7: returns tables with typed columns and relations, without aggregate, by_pk and stream fields', async () => {
    const { h, fake, world } = await setup()
    introspectionAnswer(fake)
    const result = await h.call('hasura_schema', { workspace: WS_A, app: 'torneo' })

    expect(result.isError).toBe(false)
    const tables = result.body.tables as Array<Record<string, unknown>>
    expect(tables.map((table) => table.name)).toEqual(['campaign', 'location', 'match', 'round', 'team', 'tickets'])
    expect(tables.find((table) => table.name === 'match')).toEqual({
      name: 'match',
      type: 'match',
      byPk: true,
      aggregate: true,
      columns: [
        { name: 'id', type: 'uuid!' },
        { name: 'campaign_id', type: 'uuid!' },
        { name: 'round_id', type: 'uuid' },
        { name: 'match_datetime', type: 'timestamptz' },
        { name: 'guests_event_id', type: 'uuid' },
        { name: 'updated_at', type: 'timestamptz!' }
      ],
      relations: [
        { name: 'campaign', kind: 'object', target: 'campaign' },
        { name: 'first_team', kind: 'object', target: 'team' },
        { name: 'second_team', kind: 'object', target: 'team' },
        { name: 'location', kind: 'object', target: 'location' },
        { name: 'round', kind: 'object', target: 'round' },
        { name: 'tickets', kind: 'array', target: 'tickets' }
      ]
    })
    expect(tables.find((table) => table.name === 'team')).toMatchObject({ byPk: false, aggregate: false })
    expect(result.text.length).toBeLessThan(512_000)
    const request = hasuraRequests(world).at(-1)
    expect(request?.headers['x-hasura-role']).toBe('torneo_app_admin')
    expect(JSON.parse(request?.body ?? '').query).toContain('__schema')
    expect(h.logs.at(-1)).toMatchObject({ tool: 'hasura_schema', app: 'torneo', fields: [], outcome: 'ok' })
  })

  it('review 3: a compact schema over 500 KB gets a schema message, not query advice', async () => {
    const { h, fake } = await setup()
    const columns = Array.from({ length: 3000 }, (_, index) => `c${'x'.repeat(150)}${index}: String`).join(' ')
    const sdl = `type big { ${columns} } type query_root { big: [big!]! } schema { query: query_root }`
    fake.answer = () => json(200, { data: introspectionFromSchema(buildSchema(sdl)) })
    const result = await h.call('hasura_schema', { workspace: WS_A, app: 'torneo' })
    expect(result.isError).toBe(true)
    expect(result.body.error).toBe(
      'The torneo schema is larger than 500 KB and cannot be returned. Use hasura_query with __type(name: "<table>") { fields { name type { name kind ofType { name } } } } for one table.'
    )
  })

  it('review 3: an introspection answer over 10 MB gets the schema message too', async () => {
    const { h, fake } = await setup()
    introspectionAnswer(fake, 10_100_000)
    const result = await h.call('hasura_schema', { workspace: WS_A, app: 'torneo' })
    expect(String(result.body.error)).toMatch(/^The torneo schema is larger than/)
  })

  it('AC7: an introspection answer over 500 KB is still read, because only the compact result counts', async () => {
    const { h, fake } = await setup()
    introspectionAnswer(fake, 600_000)
    const result = await h.call('hasura_schema', { workspace: WS_A, app: 'torneo' })
    expect(result.isError).toBe(false)
    expect((result.body.tables as unknown[]).length).toBe(6)
  })
})

describe('get_conventions torneo section (AC16)', () => {
  it('names the tables, the stage values, the guest links and the time rule', () => {
    const section = CONVENTIONS.slice(CONVENTIONS.indexOf('## Torneo (Hasura)'), CONVENTIONS.indexOf('## Errors'))
    expect(section.length).toBeGreaterThan(100)
    for (const table of [
      'campaign',
      'round',
      'match',
      'team',
      'location',
      'tile',
      'explorer',
      'tickets',
      'user_config'
    ]) {
      expect(section, table).toContain(table)
    }
    for (const stage of [
      'QUALIFICATION',
      'GROUP_STAGE',
      'LEAGUE_PHASE',
      'INTERMEDIA_ROUND',
      'ROUND_PLAYOFFS',
      'ROUND_OF_SIXTEEN',
      'QUARTER_FINALS',
      'SEMI_FINAL',
      'FINAL'
    ]) {
      expect(section, stage).toContain(stage)
    }
    expect(section).toContain('match.guests_event_id')
    expect(section).toContain('campaign.guests_campaign_id')
    expect(section).toContain('offset')
    expect(section).toContain('location.timezone')
    expect(section).toContain('tickets and user_config return only your own rows')
    expect(INSTRUCTIONS).toContain('"Torneo (Hasura)"')
  })

  it('has a "Torneo writes" part with the write rules, and the prod rule names torneo_*', () => {
    const section = CONVENTIONS.slice(CONVENTIONS.indexOf('## Torneo writes'), CONVENTIONS.indexOf('## Errors'))
    for (const text of [
      'torneo_create',
      'torneo_update',
      'updated_at',
      'preview: true',
      'previewId',
      'archived',
      'No row is deleted',
      '1 to 25 rows',
      'location.timezone',
      'YYYY-MM-DD'
    ]) {
      expect(section, text).toContain(text)
    }
    expect(CONVENTIONS).toContain('the real call of a campaigns_* or torneo_* tool needs "previewId"')
    expect(INSTRUCTIONS).toContain('"Torneo writes"')
  })
})
