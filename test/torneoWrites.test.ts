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
  mutationAnswer: Response | null
}

const STORED = { campaign_id: 'c1', round_id: 'r1', first_team_id: 't1', second_team_id: 't2' }
const WORKSPACE_ROWS: Record<string, { id: string; campaign_id?: string; round_id?: string }[]> = {
  campaign: [{ id: 'c1' }, { id: 'c2' }],
  round: [
    { id: 'r1', campaign_id: 'c1' },
    { id: 'r2', campaign_id: 'c1' },
    { id: 'r9', campaign_id: 'c2' }
  ],
  team: [{ id: 't1' }, { id: 't2' }, { id: 't3' }],
  location: [{ id: 'l1' }],
  match: [
    { id: 'm1', round_id: 'r1', campaign_id: 'c1' },
    { id: 'm2', round_id: 'r1', campaign_id: 'c1' }
  ]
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
    errors: null,
    mutationAnswer: null
  }
  world.backendRaw.set(GRAPHQL_PATH, () => answer(fake, JSON.parse(graphqlRequests(world).at(-1)?.body ?? '{}')))
  const h = await createHarness(world, [host])
  world.seedRefreshToken(host, h.store)
  harnesses.push(h)
  return { h, world, fake }
}

function answer(fake: TorneoWorld, body: GraphqlBody): Response {
  if (fake.errors !== null && body.query.startsWith('mutation')) return json(200, { errors: fake.errors })
  if (fake.mutationAnswer !== null && body.query.startsWith('mutation')) return fake.mutationAnswer
  const variables = body.variables ?? {}
  if (body.query.startsWith('query TorneoCheck')) {
    const ids = (variables.where as { id: { _in: string[] } }).id._in
    const match = ids.filter((id) => fake.rows.has(id)).map((id) => ({ id, updated_at: fake.rows.get(id), ...STORED }))
    for (const id of fake.changedAfterCheck) fake.rows.set(id, T2)
    const table = /\{ (\w+)\(where/.exec(body.query)?.[1] ?? 'match'
    return json(200, { data: { [table]: match } })
  }
  if (body.query.startsWith('query TorneoReferences')) {
    const data = Object.fromEntries(
      Object.entries(variables).map(([table, where]) => {
        const filter = where as { id?: { _in: string[] }; round_id?: { _in: string[] } }
        const rows = WORKSPACE_ROWS[table] ?? []
        if (filter.round_id) {
          const roundIds = filter.round_id._in
          return [table, rows.filter((row) => roundIds.includes((row as { round_id?: string }).round_id ?? ''))]
        }
        return [table, rows.filter((row) => filter.id?._in.includes(row.id))]
      })
    )
    return json(200, { data })
  }
  if (body.query.startsWith('mutation TorneoCreate')) {
    const objects = variables.objects as unknown[]
    return json(200, {
      data: {
        insert_match: {
          returning: objects.map((row, index) => ({ id: `new${index}`, updated_at: NEW, ...(row as object) }))
        }
      }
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

function queries(world: FakeWorld): string[] {
  return graphqlRequests(world).map(
    (r) => /^\w+ (\w+)/.exec((JSON.parse(r.body ?? '{}') as GraphqlBody).query)?.[1] ?? ''
  )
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
        { id: 'new0', updated_at: NEW, ...NEW_MATCH },
        { id: 'new1', updated_at: NEW, ...NEW_MATCH, first_team_id: 't3' }
      ]
    })
    const sent = mutations(world)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.query).toContain('insert_match(objects: $objects)')
    expect(sent[0]?.query).toContain('returning { id updated_at campaign_id first_team_id')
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
    expect(queries(world)).toEqual(['TorneoReferences'])
    expect(mutations(world)).toEqual([])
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
    expect(queries(world)).toEqual(['TorneoCheck', 'TorneoReferences', 'TorneoUpdate'])
    expect(requests[0]?.query).toContain('{ id updated_at campaign_id round_id first_team_id second_team_id }')
    expect(requests[0]?.variables).toEqual({ where: { id: { _in: ['m1', 'm2'] } } })
    expect(requests[2]?.query).toContain('r0: update_match(where: $w0, _set: $s0)')
    expect(requests[2]?.variables).toEqual({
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

describe('reference checks (AC10)', () => {
  it.each([
    [{ ...NEW_MATCH, campaign_id: 'cX' }, 'row 0, "campaign_id": campaign cX is not found in this workspace'],
    [{ ...NEW_MATCH, round_id: 'rX' }, 'row 0, "round_id": round rX is not found in this workspace'],
    [{ ...NEW_MATCH, second_team_id: 'tX' }, 'row 0, "second_team_id": team tX is not found in this workspace'],
    [{ ...NEW_MATCH, location_id: 'lX' }, 'row 0, "location_id": location lX is not found in this workspace'],
    [{ ...NEW_MATCH, round_id: 'r9' }, 'row 0, "round_id": round r9 belongs to campaign c2, not to campaign c1'],
    [{ ...NEW_MATCH, second_team_id: 't1' }, 'row 0, "second_team_id": it is the same team as first_team_id']
  ])('create %o is refused and nothing is written', async (row, text) => {
    const { h, world } = await setup()
    const result = await create(h, [row])
    expect(result.isError).toBe(true)
    expect(result.body.error).toContain(text)
    expect(result.body.error).toContain('Nothing was written')
    expect(mutations(world)).toEqual([])
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'refused', reason: 'torneoReferences' })
  })

  it('an id of another workspace is not found, because Hasura returns no row for it', async () => {
    const { h, world } = await setup()
    const result = await create(h, [{ ...NEW_MATCH, campaign_id: 'campaign-of-beta' }])
    expect(result.body.error).toContain('"campaign_id": campaign campaign-of-beta is not found in this workspace')
    expect(mutations(world)).toEqual([])
  })

  it('lists every problem of every row, and a preview refuses them too', async () => {
    const { h, world } = await setup()
    const result = await create(h, [NEW_MATCH, { ...NEW_MATCH, location_id: 'lX', second_team_id: 't1' }], {
      preview: true
    })
    expect(result.body.error).toContain('row 1, "location_id"')
    expect(result.body.error).toContain('row 1, "second_team_id"')
    expect(result.body.error).not.toContain('row 0')
    expect(mutations(world)).toEqual([])
  })

  it('valid references across all tables pass in one read', async () => {
    const { h, world } = await setup()
    const result = await create(h, [{ ...NEW_MATCH, round_id: 'r2', location_id: 'l1' }])
    expect(result.isError).toBe(false)
    expect(queries(world)).toEqual(['TorneoReferences', 'TorneoCreate'])
  })

  it('round campaign_id is checked too', async () => {
    const { h } = await setup()
    const result = await h.call('torneo_create', {
      workspace: WS_A,
      entity: 'round',
      rows: [{ name: 'R', stage: 'FINAL', campaign_id: 'cX' }]
    })
    expect(result.body.error).toContain('row 0, "campaign_id": campaign cX is not found')
  })

  it('partial update: a new campaign_id is checked against the stored round', async () => {
    const { h, world } = await setup()
    const result = await update(h, [{ id: 'm1', updated_at: T1, campaign_id: 'c2' }])
    expect(result.body.error).toContain('row 0, "round_id": round r1 belongs to campaign c1, not to campaign c2')
    expect(mutations(world)).toEqual([])
  })

  it('partial update: a new round_id is checked against the stored campaign, and new teams against the stored one', async () => {
    const { h, world } = await setup()
    const round = await update(h, [{ id: 'm1', updated_at: T1, round_id: 'r9' }])
    expect(round.body.error).toContain('round r9 belongs to campaign c2, not to campaign c1')
    const team = await update(h, [{ id: 'm1', updated_at: T1, second_team_id: 't1' }])
    expect(team.body.error).toContain('row 0, "second_team_id": it is the same team as first_team_id')
    const both = await update(h, [{ id: 'm1', updated_at: T1, campaign_id: 'c2', round_id: 'r9' }])
    expect(both.isError).toBe(false)
    expect(mutations(world)).toHaveLength(1)
  })

  it('an update that changes no reference does not read references', async () => {
    const { h, world } = await setup()
    await update(h, [{ id: 'm1', updated_at: T1, archived: true }])
    expect(queries(world)).toEqual(['TorneoCheck', 'TorneoUpdate'])
  })

  it('a null reference is allowed and not looked up', async () => {
    const { h, world } = await setup()
    const result = await update(h, [{ id: 'm1', updated_at: T1, location_id: null }])
    expect(result.isError).toBe(false)
    expect(queries(world)).toEqual(['TorneoCheck', 'TorneoUpdate'])
  })
})

describe('review fixes', () => {
  it('a round with matches cannot move to another campaign', async () => {
    const { h, world, fake } = await setup()
    fake.rows.set('r1', T1)
    const result = await h.call('torneo_update', {
      workspace: WS_A,
      entity: 'round',
      rows: [{ id: 'r1', updated_at: T1, campaign_id: 'c2' }]
    })
    expect(result.body.error).toContain(
      'row 0, "campaign_id": round r1 has 2 matches of campaign c1; a round with matches cannot move to another campaign'
    )
    expect(mutations(world)).toEqual([])
  })

  it('a round without matches can move, and sending the same campaign_id needs no match read', async () => {
    const { h, world, fake } = await setup()
    fake.rows.set('r2', T1)
    const moved = await h.call('torneo_update', {
      workspace: WS_A,
      entity: 'round',
      rows: [{ id: 'r2', updated_at: T1, campaign_id: 'c2' }]
    })
    expect(moved.isError).toBe(false)
    fake.rows.set('r1', T1)
    const same = await h.call('torneo_update', {
      workspace: WS_A,
      entity: 'round',
      rows: [{ id: 'r1', updated_at: T1, campaign_id: 'c1', name: 'Final' }]
    })
    expect(same.isError).toBe(false)
    const referenceQueries = graphqlRequests(world)
      .map((r) => (JSON.parse(r.body ?? '{}') as GraphqlBody).query)
      .filter((query) => query.startsWith('query TorneoReferences'))
    expect(referenceQueries[0]).toContain('match(where: $match)')
    expect(referenceQueries[1]).not.toContain('match(where')
  })

  it.each([
    ['a 502 from the gateway', () => json(502, { message: 'Bad Gateway' })],
    ['a 200 answer without data', () => json(200, {})]
  ])('%s on the mutation says the write may have happened and to read before a retry', async (_name, answer) => {
    const { h, fake } = await setup()
    fake.mutationAnswer = answer()
    const result = await create(h, [NEW_MATCH])
    expect(result.body.error).toContain('The result of the write is unknown')
    expect(result.body.error).toContain('Read them with hasura_query before you send anything again')
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'backend_error', reason: 'torneoWriteUnknown' })
  })

  it('Hasura errors on the mutation are not reported as unknown', async () => {
    const { h, fake } = await setup()
    fake.errors = [{ message: 'database error', extensions: { code: 'postgres-error' } }]
    const result = await create(h, [NEW_MATCH])
    expect(result.body.error).toContain('Nothing was written: Hasura rolls back the whole mutation')
  })
})

describe('time, date and stage values (AC11)', () => {
  it.each([
    '2026-06-12T21:00:00',
    '2026-06-12 21:00:00+02:00',
    '2026-06-12',
    '2026-02-30T21:00:00+02:00',
    '2026-06-12T21:00:00+0200',
    'tomorrow 9pm',
    12345
  ])('match_datetime %s is refused before any request', async (value) => {
    const { h, world } = await setup()
    const result = await create(h, [{ ...NEW_MATCH, match_datetime: value }])
    expect(result.body.error).toContain('Row 0, "match_datetime": give ISO 8601 with a UTC offset')
    expect(graphqlRequests(world)).toEqual([])
  })

  it.each([
    '2026-06-12T21:00:00+02:00',
    '2026-06-12T19:00:00Z',
    '2026-06-12T19:00Z',
    '2026-06-12T19:00:00.123456-03:00'
  ])('match_datetime %s is accepted as sent', async (value) => {
    const { h, world } = await setup()
    const result = await create(h, [{ ...NEW_MATCH, match_datetime: value }])
    expect(result.isError).toBe(false)
    expect(mutations(world)[0]?.variables).toEqual({ objects: [{ ...NEW_MATCH, match_datetime: value }] })
  })

  it('round dates are timestamps and may be null on update', async () => {
    const { h } = await setup()
    const bad = await h.call('torneo_create', {
      workspace: WS_A,
      entity: 'round',
      rows: [{ name: 'R', stage: 'FINAL', campaign_id: 'c1', start_date: '2026-06-12' }]
    })
    expect(bad.body.error).toContain('Row 0, "start_date": give ISO 8601 with a UTC offset')
    const cleared = await h.call('torneo_update', {
      workspace: WS_A,
      entity: 'round',
      rows: [{ id: 'm1', updated_at: T1, end_date: null }],
      preview: true
    })
    expect(cleared.isError).toBe(false)
  })

  it.each(['2026-06-12T00:00:00Z', '12.06.2026', '2026-13-01', '', null])(
    'campaign date %s is refused',
    async (value) => {
      const { h, world } = await setup()
      const result = await h.call('torneo_update', {
        workspace: WS_A,
        entity: 'campaign',
        rows: [{ id: 'm1', updated_at: T1, start_date: value }]
      })
      expect(result.body.error).toContain('Row 0, "start_date": give a date as YYYY-MM-DD')
      expect(graphqlRequests(world)).toEqual([])
    }
  )

  it('campaign date 2026-06-12 is accepted', async () => {
    const { h } = await setup()
    const result = await h.call('torneo_update', {
      workspace: WS_A,
      entity: 'campaign',
      rows: [{ id: 'm1', updated_at: T1, end_date: '2026-06-12' }],
      preview: true
    })
    expect(result.isError).toBe(false)
  })

  it('round.stage outside the 9 values is refused, a listed value passes', async () => {
    const { h, world } = await setup()
    const bad = await h.call('torneo_update', {
      workspace: WS_A,
      entity: 'round',
      rows: [{ id: 'm1', updated_at: T1, stage: 'final' }]
    })
    expect(bad.body.error).toContain('Row 0, "stage": it must be one of QUALIFICATION')
    expect(graphqlRequests(world)).toEqual([])
    const good = await h.call('torneo_update', {
      workspace: WS_A,
      entity: 'round',
      rows: [{ id: 'm1', updated_at: T1, stage: 'SEMI_FINAL' }],
      preview: true
    })
    expect(good.isError).toBe(false)
  })

  it('a reference that is not a string is refused', async () => {
    const { h, world } = await setup()
    const result = await create(h, [{ ...NEW_MATCH, location_id: 7 }])
    expect(result.body.error).toContain('Row 0, "location_id": give the id as a string, or null.')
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
