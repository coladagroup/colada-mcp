import { fail } from '../errors.js'

export interface HasuraApp {
  name: string
  service: string
  role: string
}

const HASURA_APPS: Record<string, HasuraApp> = {
  torneo: { name: 'torneo', service: 'hasura-torneo', role: 'torneo_app_admin' }
}

export const HASURA_APP_NAMES = Object.keys(HASURA_APPS)

export function hasuraApp(name: string): HasuraApp {
  const app = Object.hasOwn(HASURA_APPS, name) ? HASURA_APPS[name] : undefined
  if (app === undefined) throw fail.hasuraAppNotAllowed(name, HASURA_APP_NAMES)
  return app
}

export function graphqlPath(app: HasuraApp): string {
  return `/_gw/${app.service}/api/v1/graphql`
}
