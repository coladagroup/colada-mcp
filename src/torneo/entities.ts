export const TORNEO_ENTITIES = ['match', 'round', 'campaign', 'team', 'location', 'tile', 'explorer'] as const

export type TorneoEntity = (typeof TORNEO_ENTITIES)[number]

export type FieldValue = string | number | boolean | null

export const ROUND_STAGES = [
  'QUALIFICATION',
  'GROUP_STAGE',
  'LEAGUE_PHASE',
  'INTERMEDIA_ROUND',
  'ROUND_PLAYOFFS',
  'ROUND_OF_SIXTEEN',
  'QUARTER_FINALS',
  'SEMI_FINAL',
  'FINAL'
] as const

export interface EntityFields {
  create: readonly string[]
  update: readonly string[]
}

const MATCH = [
  'campaign_id',
  'first_team_id',
  'second_team_id',
  'guests_event_id',
  'location_id',
  'match_datetime',
  'round_id'
]
const CAMPAIGN = [
  'name',
  'start_date',
  'end_date',
  'prefix',
  'image_id',
  'image_name',
  'mobile_game_image_id',
  'mobile_game_image_name',
  'tablet_game_image_id',
  'tablet_game_image_name',
  'desktop_game_image_id',
  'desktop_game_image_name'
]
const ROUND = ['name', 'stage', 'start_date', 'end_date', 'campaign_id']
const TEAM = ['name', 'country', 'logo_id', 'logo_name']
const LOCATION = ['name', 'city', 'country', 'timezone']
const TILE = ['title', 'external_link', 'background_image_id', 'background_image_name']
const EXPLORER = [
  'background_id',
  'background_name',
  'browser_title',
  'css_id',
  'css_name',
  'favicon_id',
  'favicon_name',
  'font_id',
  'font_name',
  'lang',
  'logo_id',
  'logo_name',
  'page_title'
]

export const ENTITY_FIELDS: Record<TorneoEntity, EntityFields> = {
  match: { create: MATCH, update: [...MATCH, 'archived'] },
  round: { create: ROUND, update: ROUND },
  campaign: { create: [...CAMPAIGN, 'guests_campaign_id'], update: [...CAMPAIGN, 'archived'] },
  team: { create: TEAM, update: TEAM },
  location: { create: LOCATION, update: LOCATION },
  tile: { create: [...TILE, 'lang'], update: TILE },
  explorer: { create: EXPLORER, update: EXPLORER }
}

export const PRESET_FIELDS = ['workspace_id', 'created_at', 'created_by', 'updated_at', 'updated_by'] as const
