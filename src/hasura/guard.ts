import { type DocumentNode, Kind, parse, type SelectionSetNode } from 'graphql'
import { fail } from '../errors.js'

const MAX_TOKENS = 5000

export function checkQueryDocument(text: string): string[] {
  let document: DocumentNode
  try {
    document = parse(text, { noLocation: true, maxTokens: MAX_TOKENS })
  } catch (err) {
    const message = (err as Error).message
    if (message.includes(`${MAX_TOKENS} tokens`)) {
      throw fail.hasuraQueryRefused(`it is too long (more than ${MAX_TOKENS} tokens); split it into several queries`)
    }
    throw fail.hasuraQueryRefused(`it is not valid GraphQL (${message})`)
  }
  const operations = document.definitions.filter((definition) => definition.kind === Kind.OPERATION_DEFINITION)
  const [operation] = operations
  if (operation === undefined || operations.length !== 1) {
    throw fail.hasuraQueryRefused(`send exactly one operation per call, this document has ${operations.length}`)
  }
  if (operation.operation !== 'query') {
    throw fail.hasuraQueryRefused(`only "query" is allowed, not "${operation.operation}"`)
  }
  return topLevelFields(document, operation.selectionSet)
}

function topLevelFields(document: DocumentNode, root: SelectionSetNode): string[] {
  const fragments = new Map<string, SelectionSetNode>()
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition.selectionSet)
  }
  const fields = new Set<string>()
  const visited = new Set<string>()
  const collect = (set: SelectionSetNode) => {
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) fields.add(selection.name.value)
      else if (selection.kind === Kind.INLINE_FRAGMENT) collect(selection.selectionSet)
      else if (!visited.has(selection.name.value)) {
        visited.add(selection.name.value)
        const fragment = fragments.get(selection.name.value)
        if (fragment) collect(fragment)
      }
    }
  }
  collect(root)
  return [...fields]
}
