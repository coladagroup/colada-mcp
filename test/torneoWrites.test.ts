import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createHarness,
  FakeWorld,
  type Harness,
  json,
  type Recorded,
  STAGE_HOST,
  WS_A,
  WS_B,
  workspace
} from './harness.js'

const GRAPHQL_PATH = '/_gw/hasura-torneo/api/v1/graphql'
const PROD_HOST = 'admin.colada365.com'
const T1 = '2026-12-01T10:00:00.123456+00:00'
const T2 = '2026-12-03T09:30:00.654321+00:00'
const NEW = '2026-12-03T12:00:00.000001+00:00'

interface GraphqlBody {
  query: string
  variables?: Record<string, unknown>
}

interface TorneoWorld {
  world: FakeWorld
  rows: Map<string, string>
  changedAfterCheck: Set<string>
  errors: unknown[] | null
}

const harnesses: Harness[] = []

afterEach(async () => {
  while (harnesses.length) await harnesses.pop()?.close()
})

async function setup(host = STAGE_HOST, roles: string[] = ['torneo_app_admin']) {
  const world = new FakeWorld()
  world.addRealm(host, {
    user: 'frank',
    members: [WS_A, WS_B],
    workspaces: [workspace(WS_A, 'Alpha'), workspace(WS_B, 'Beta')]
  })
  world.realmRoles.set(WS_A, roles)
  const fake: TorneoWorld = {
    world,
    rows: new Map([
      ['m1', T1],
      ['m2', T1]
    ]),
    changedAfterCheck: new Set(),
    errors: null
  }
  world.backendRaw.set(GRAPHQL_PATH, () => answer(fake, JSON.parse(graphqlRequests(world).at(-1)?.body ?? '{}')))
  const h = await createHarness(world, [host])
  world.seedRefreshToken(host, h.store)
  harnesses.push(h)
  return { h, world, fake }
}

function answer(fake: TorneoWorld, body: GraphqlBody): Response {
  if (fake.errors !== null && body.query.startsWith('mutation')) return json(200, { errors: fake.errors })
  const variables = body.variables ?? {}
  if (body.query.startsWith('query TorneoCheck')) {
    const ids = (variables.where as { id: { _in: string[] } }).id._in
    const match = ids.filter((id) => fake.rows.has(id)).map((id) => ({ id, updated_at: fake.rows.get(id) }))
    for (const id of fake.changedAfterCheck) fake.rows.set(id, T2)
    return json(200, { data: { match } })
  }
  if (body.query.startsWith('mutation TorneoCreate')) {
    const objects = variables.objects as unknown[]
    return json(200, {
      data: { insert_match: { returning: objects.map((_row, index) => ({ id: `new${index}`, updated_at: NEW })) } }
    })
  }
  const data: Record<string, unknown> = {}
  for (const [key, where] of Object.entries(variables)) {
    if (!key.startsWith('w')) continue
    const { id, updated_at } = where as { id: { _eq: string }; updated_at: { _eq: string } }
    const hit = fake.rows.get(id._eq) === updated_at._eq
    if (hit) fake.rows.set(id._eq, NEW)
    data[`r${key.slice(1)}`] = { affected_rows: hit ? 1 : 0, returning: hit ? [{ id: id._eq, updated_at: NEW }] : [] }
  }
  return json(200, { data })
}

function graphqlRequests(world: FakeWorld): Recorded[] {
  return world.requests.filter((r) => r.url.pathname === GRAPHQL_PATH)
}

function mutations(world: FakeWorld): GraphqlBody[] {
  return graphqlRequests(world)
    .map((r) => JSON.parse(r.body ?? '{}') as GraphqlBody)
    .filter((body) => body.query.startsWith('mutation'))
}

async function schemaRefused(h: Harness, name: string, args: Record<string, unknown>) {
  const result = await h.client.callTool({ name, arguments: { workspace: WS_A, entity: 'match', ...args } })
  const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
  expect(result.isError).toBe(true)
  expect(text).toContain('Input validation error')
}

function create(h: Harness, rows: unknown[], extra: Record<string, unknown> = {}) {
  return h.call('torneo_create', { workspace: WS_A, entity: 'match', rows, ...extra })
}

function update(h: Harness, rows: unknown[], extra: Record<string, unknown> = {}) {
  return h.call('torneo_update', { workspace: WS_A, entity: 'match', rows, ...extra })
}

const NEW_MATCH = {
  campaign_id: 'c1',
  first_team_id: 't1',
  second_team_id: 't2',
  match_datetime: '2026-06-12T21:00:00+02:00'
}

describe('torneo_create', () => {
  it('inserts all rows in one mutation with the app role, using one write of the budget', async () => {
    const { h, world } = await setup()
    const result = await create(h, [NEW_MATCH, { ...NEW_MATCH, first_team_id: 't3' }])

    expect(result.isError).toBe(false)
    expect(result.body).toMatchObject({
      entity: 'match',
      written: [
        { row: 0, id: 'new0', updated_at: NEW },
        { row: 1, id: 'new1', updated_at: NEW }
      ]
    })
    const sent = mutations(world)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.query).toContain('insert_match(objects: $objects)')
    expect(sent[0]?.variables).toEqual({ objects: [NEW_MATCH, { ...NEW_MATCH, first_team_id: 't3' }] })
    expect(graphqlRequests(world).at(-1)?.headers['x-hasura-role']).toBe('torneo_app_admin')
    expect(h.app.api.remainingWrites()).toBe(59)
  })

  it.each([
    ['id', { ...NEW_MATCH, id: 'x' }, 'Hasura creates the id'],
    ['workspace_id', { ...NEW_MATCH, workspace_id: WS_B }, 'Hasura sets it'],
    ['created_by', { ...NEW_MATCH, created_by: 'u' }, 'Hasura sets it'],
    ['updated_at', { ...NEW_MATCH, updated_at: T1 }, 'Hasura sets it'],
    ['archived', { ...NEW_MATCH, archived: true }, 'not a field this tool writes'],
    ['score', { ...NEW_MATCH, score: 3 }, 'not a field this tool writes']
  ])('AC8: refuses "%s" on create with the row index, before any request', async (field, row, text) => {
    const { h, world } = await setup()
    const result = await create(h, [NEW_MATCH, row])
    expect(result.isError).toBe(true)
    expect(result.body.error).toContain(`Row 1, "${field}"`)
    expect(result.body.error).toContain(text)
    expect(graphqlRequests(world)).toEqual([])
    expect(h.logs.at(-1)).toMatchObject({ tool: 'torneo_create', outcome: 'refused', reason: 'torneoRowRefused' })
  })

  it('AC8: refuses an unknown entity', async () => {
    const { h, world } = await setup()
    await schemaRefused(h, 'torneo_create', { entity: 'tickets', rows: [{ match_id: 'm1' }] })
    expect(graphqlRequests(world)).toEqual([])
  })

  it('AC8: tile create takes lang, tile update does not', async () => {
    const { h, world } = await setup()
    const created = await h.call('torneo_create', {
      workspace: WS_A,
      entity: 'tile',
      rows: [{ title: 'A', lang: 'de' }],
      preview: true
    })
    expect(created.isError).toBe(false)
    const updated = await h.call('torneo_update', {
      workspace: WS_A,
      entity: 'tile',
      rows: [{ id: 'm1', updated_at: T1, lang: 'de' }]
    })
    expect(updated.body.error).toContain('Row 0, "lang"')
    expect(mutations(world)).toEqual([])
  })

  it('AC15: 0 and 26 rows are refused before any request, 1 and 25 are accepted', async () => {
    const { h, world } = await setup()
    for (const count of [0, 26]) {
      await schemaRefused(h, 'torneo_create', { rows: Array.from({ length: count }, () => NEW_MATCH) })
    }
    expect(graphqlRequests(world)).toEqual([])
    for (const count of [1, 25]) {
      const result = await create(
        h,
        Array.from({ length: count }, () => NEW_MATCH)
      )
      expect(result.isError).toBe(false)
    }
    expect(mutations(world)).toHaveLength(2)
  })

  it('AC12: a preview runs the role check, returns the mutation and its rows, and sends nothing', async () => {
    const { h, world } = await setup()
    const preview = await create(h, [NEW_MATCH], { preview: true })

    expect(preview.isError).toBe(false)
    expect(preview.body).toMatchObject({
      preview: true,
      previewId: expect.any(String),
      entity: 'match',
      rows: 1,
      mutation: expect.stringContaining('insert_match'),
      variables: { objects: [NEW_MATCH] }
    })
    expect(preview.body.written).toBeUndefined()
    expect(graphqlRequests(world)).toEqual([])
    expect(h.logs.at(-1)).toMatchObject({ tool: 'torneo_create', outcome: 'preview' })

    const real = await create(h, [NEW_MATCH])
    expect(mutations(world)).toEqual([{ query: preview.body.mutation, variables: preview.body.variables }])
    expect(real.isError).toBe(false)
  })

  it('without torneo_app_admin a preview is refused too and nothing is sent', async () => {
    const { h, world } = await setup(STAGE_HOST, [])
    const preview = await create(h, [NEW_MATCH], { preview: true })
    expect(preview.body.error).toContain('no realm role torneo_app_admin')
    expect(graphqlRequests(world)).toEqual([])
  })

  it('Hasura errors on the mutation say that nothing was written', async () => {
    const { h, fake } = await setup()
    fake.errors = [{ message: 'Foreign key violation', extensions: { code: 'constraint-violation' } }]
    const result = await create(h, [NEW_MATCH])
    expect(result.body.error).toContain('Foreign key violation')
    expect(result.body.error).toContain('Nothing was written')
  })
})

describe('torneo_update', () => {
  it('AC9: checks updated_at in one read, then updates every row with the id and updated_at condition', async () => {
    const { h, world } = await setup()
    const result = await update(h, [
      { id: 'm1', updated_at: T1, archived: true },
      { id: 'm2', updated_at: T1, round_id: 'r2', match_datetime: null }
    ])

    expect(result.isError).toBe(false)
    expect(result.body.written).toEqual([
      { row: 0, id: 'm1', updated_at: NEW },
      { row: 1, id: 'm2', updated_at: NEW }
    ])
    const requests = graphqlRequests(world).map((r) => JSON.parse(r.body ?? '{}') as GraphqlBody)
    expect(requests).toHaveLength(2)
    expect(requests[0]?.query).toMatch(/^query TorneoCheck/)
    expect(requests[0]?.variables).toEqual({ where: { id: { _in: ['m1', 'm2'] } } })
    expect(requests[1]?.query).toContain('r0: update_match(where: $w0, _set: $s0)')
    expect(requests[1]?.variables).toEqual({
      w0: { id: { _eq: 'm1' }, updated_at: { _eq: T1 } },
      s0: { archived: true },
      w1: { id: { _eq: 'm2' }, updated_at: { _eq: T1 } },
      s1: { round_id: 'r2', match_datetime: null }
    })
    expect(h.app.api.remainingWrites()).toBe(59)
  })

  it('AC9: a different updated_at or a missing row refuses the whole call before any mutation', async () => {
    const { h, world, fake } = await setup()
    fake.rows.set('m2', T2)
    const result = await update(h, [
      { id: 'm1', updated_at: T1, archived: true },
      { id: 'm2', updated_at: T1, archived: true },
      { id: 'gone', updated_at: T1, archived: true }
    ])

    expect(result.isError).toBe(true)
    expect(result.body.error).toContain(`row 1 (m2) has updated_at ${T2}, you sent ${T1}`)
    expect(result.body.error).toContain('row 2 (gone) is not found')
    expect(result.body.error).toContain('Nothing was written')
    expect(result.body.error).not.toContain('row 0')
    expect(mutations(world)).toEqual([])
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'conflict', reason: 'torneoStale' })
  })

  it('AC9: the updated_at string is compared exactly, a millisecond copy does not match', async () => {
    const { h, world } = await setup()
    const result = await update(h, [{ id: 'm1', updated_at: '2026-12-01T10:00:00.123+00:00', archived: true }])
    expect(result.body.error).toContain('row 0 (m1) has updated_at')
    expect(mutations(world)).toEqual([])
  })

  it('AC9: a row changed between the check and the mutation is reported next to the written rows', async () => {
    const { h, world, fake } = await setup()
    fake.changedAfterCheck.add('m2')
    const result = await update(h, [
      { id: 'm1', updated_at: T1, archived: true },
      { id: 'm2', updated_at: T1, archived: true }
    ])

    expect(result.isError).toBe(true)
    expect(result.body.error).toContain(`Written (id, new updated_at): row 0 (m1, ${NEW})`)
    expect(result.body.error).toContain('changed by someone else after the check: row 1 (m2)')
    expect(mutations(world)).toHaveLength(1)
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'conflict', reason: 'torneoPartialConflict' })
  })

  it.each([
    [{ id: 'm1', updated_at: T1 }, 'no field to change'],
    [{ id: 'm1', updated_at: T1, workspace_id: WS_B }, 'Row 0, "workspace_id"'],
    [{ id: 'm1', updated_at: T1, updated_by: 'u' }, 'Row 0, "updated_by"'],
    [{ id: 'm1', updated_at: T1, created_at: T1 }, 'Row 0, "created_at"'],
    [{ id: 'm1', updated_at: T1, guests_campaign_id: 'g' }, 'Row 0, "guests_campaign_id"']
  ])('AC8: refuses %o before any request', async (row, text) => {
    const { h, world } = await setup()
    const result = await update(h, [row])
    expect(result.body.error).toContain(text)
    expect(graphqlRequests(world)).toEqual([])
  })

  it('refuses the same id twice and a missing or null updated_at', async () => {
    const { h, world } = await setup()
    const twice = await update(h, [
      { id: 'm1', updated_at: T1, archived: true },
      { id: 'm1', updated_at: T1, round_id: 'r1' }
    ])
    expect(twice.body.error).toContain('Row 1 has the same id m1 as row 0')
    await schemaRefused(h, 'torneo_update', { rows: [{ id: 'm1', archived: true }] })
    await schemaRefused(h, 'torneo_update', { rows: [{ id: 'm1', updated_at: null, archived: true }] })
    expect(graphqlRequests(world)).toEqual([])
  })

  it('AC12: a preview runs the updated_at check, returns the mutation, and sends no mutation', async () => {
    const { h, world } = await setup()
    const preview = await update(h, [{ id: 'm1', updated_at: T1, archived: true }], { preview: true })

    expect(preview.isError).toBe(false)
    expect(preview.body).toMatchObject({
      preview: true,
      checked: 1,
      mutation: expect.stringContaining('update_match'),
      variables: { w0: { id: { _eq: 'm1' }, updated_at: { _eq: T1 } }, s0: { archived: true } }
    })
    expect(graphqlRequests(world)).toHaveLength(1)
    expect(mutations(world)).toEqual([])
  })

  it('AC15: 26 rows are refused before any request', async () => {
    const { h, world } = await setup()
    const rows = Array.from({ length: 26 }, (_v, index) => ({ id: `m${index}`, updated_at: T1, archived: true }))
    await schemaRefused(h, 'torneo_update', { rows })
    expect(graphqlRequests(world)).toEqual([])
  })
})

describe('prod rule for torneo writes', () => {
  it('on a prod host a call without previewId is refused before any request', async () => {
    const { h, world } = await setup(PROD_HOST)
    const result = await create(h, [NEW_MATCH])
    expect(result.body.error).toContain('needs a preview first')
    expect(graphqlRequests(world)).toEqual([])
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'refused', reason: 'previewRequired' })
  })

  it('a previewId of the same input runs the write once; a changed input or a second use is refused', async () => {
    const { h, world } = await setup(PROD_HOST)
    const rows = [{ id: 'm1', updated_at: T1, archived: true }]
    const preview = await update(h, rows, { preview: true })
    const previewId = preview.body.previewId

    const changed = await update(h, [{ ...rows[0], archived: false }], { previewId })
    expect(changed.body.error).toContain('needs a preview first')
    const real = await update(h, rows, { previewId })
    expect(real.isError).toBe(false)
    const again = await update(h, rows, { previewId })
    expect(again.body.error).toContain('needs a preview first')
    expect(mutations(world)).toHaveLength(1)
  })
})

describe('call log (AC14)', () => {
  it('logs app, entity and the row count, never the row values', async () => {
    const { h } = await setup()
    await create(h, [{ ...NEW_MATCH, guests_event_id: 'secret-event' }])
    const entry = h.logs.at(-1) ?? {}
    expect(entry).toMatchObject({ tool: 'torneo_create', app: 'torneo', entity: 'match', rows: 1, outcome: 'ok' })
    expect(Object.keys(entry).sort()).toEqual(
      [
        'app',
        'client',
        'entity',
        'httpStatus',
        'outcome',
        'pid',
        'realm',
        'reason',
        'rows',
        'time',
        'tool',
        'user',
        'workspace'
      ].sort()
    )
    expect(JSON.stringify(entry)).not.toContain('secret-event')
  })
})

describe('no delete (AC13)', () => {
  it('no source file builds a delete_ mutation', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        return statSync(path).isDirectory() ? files(path) : [path]
      })
    const hits = files(join(__dirname, '..', 'src')).filter((path) => readFileSync(path, 'utf8').includes('delete_'))
    expect(hits).toEqual([])
  })
})
