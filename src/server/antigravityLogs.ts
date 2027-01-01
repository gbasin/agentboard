// Antigravity CLI writes one trajectory per conversation, alongside full logs and artifacts.
import { Database } from 'bun:sqlite'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'

export function antigravityHome(): string {
  return process.env.AGENTBOARD_ANTIGRAVITY_HOME?.trim() ||
    path.join(process.env.HOME || process.env.USERPROFILE || '', '.gemini', 'antigravity-cli')
}

export function antigravityBrain(): string {
  return path.join(antigravityHome(), 'brain')
}

export function antigravitySessionId(file: string): string | null {
  if (path.basename(file) !== 'transcript.jsonl') return null
  const relative = path.relative(antigravityBrain(), file)
  if (relative.startsWith('..' + path.sep)) return null
  return /^([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/.exec(relative.split(path.sep).join('/'))?.[1] ?? null
}

// Keep the vendor-owned WAL database read-only. Follow atomic replacements and
// let SQLite's data_version / schema_version invalidate caches across connections.
const LAST_KNOWN_LIMIT = 2048
interface SummariesCatalog {
  path: string
  ino: number
  db: Database
  version?: number
  schemaVersion?: number
  conversationQuery?: ReturnType<Database['query']>
  children: Map<string, string[]>
  lastKnown: Map<string, AntigravityConversation>
}
let database: SummariesCatalog | undefined
function summaries(): SummariesCatalog {
  const file = path.join(antigravityHome(), 'conversation_summaries.db')
  const stat = fs.statSync(file)
  if (database?.path !== file || database.ino !== stat.ino) {
    database?.db.close()
    database = undefined
    const db = new Database(file, { readonly: true })
    db.run('PRAGMA busy_timeout = 250')
    database = { path: file, ino: stat.ino, db, children: new Map(), lastKnown: new Map() }
  }
  return database
}

export interface AntigravityConversation {
  workspace_uris: string
  parent_conversation_id: string
  agent_name: string
  status: string
  not_fully_idle: number
  killed: number
  has_waiting_steps: number
  last_modified_time: string
}

const OPTIONAL_CONVERSATION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['status', "'' AS status"],
  ['not_fully_idle', '0 AS not_fully_idle'],
  ['killed', '0 AS killed'],
  ['has_waiting_steps', '0 AS has_waiting_steps'],
  ['last_modified_time', "'' AS last_modified_time"],
]

function conversationQuery(catalog: SummariesCatalog) {
  const schemaVersion = catalog.db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version
  if (!catalog.conversationQuery || catalog.schemaVersion !== schemaVersion) {
    const columns = new Set(
      catalog.db.query<{ name: string }, []>('PRAGMA table_info(conversation_summaries)').all().map(col => col.name)
    )
    const select = [
      'workspace_uris',
      'parent_conversation_id',
      'agent_name',
      ...OPTIONAL_CONVERSATION_COLUMNS.map(([name, fallback]) => columns.has(name) ? name : fallback),
    ].join(', ')
    catalog.conversationQuery = catalog.db.query<AntigravityConversation, [string]>(
      `SELECT ${select} FROM conversation_summaries WHERE conversation_id = ?`
    )
    catalog.schemaVersion = schemaVersion
  }
  return catalog.conversationQuery
}

export function antigravityConversation(id: string): AntigravityConversation | null {
  try {
    const catalog = summaries()
    const row = conversationQuery(catalog).get(id) as AntigravityConversation | null
    if (row) {
      catalog.lastKnown.delete(id)
      catalog.lastKnown.set(id, row)
      if (catalog.lastKnown.size > LAST_KNOWN_LIMIT) {
        catalog.lastKnown.delete(catalog.lastKnown.keys().next().value!)
      }
    } else {
      catalog.lastKnown.delete(id)
    }
    return row
  } catch { return database?.lastKnown.get(id) ?? null }
}

export function antigravityDescendants(log: string, parent: string): string[] {
  if (antigravitySessionId(log) !== parent) return []
  try {
    const catalog = summaries()
    const version = catalog.db.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version
    if (version !== catalog.version) {
      const children = new Map<string, string[]>()
      const rows = catalog.db.query<{ conversation_id: string; parent_conversation_id: string }, []>(
        "SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id != ''"
      ).all()
      for (const row of rows) {
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.conversation_id)) continue
        const list = children.get(row.parent_conversation_id) ?? []
        list.push(row.conversation_id)
        children.set(row.parent_conversation_id, list)
      }
      catalog.children = children
      catalog.version = version
    }
    const seen = new Set([parent])
    const queue = [parent], logs: string[] = []
    for (const id of queue) {
      for (const child of catalog.children.get(id) ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        queue.push(child)
        logs.push(path.join(antigravityBrain(), child, '.system_generated/logs/transcript.jsonl'))
      }
    }
    return logs
  } catch { return [] }
}

export function isAntigravityAuxiliaryFile(file: string): boolean {
  if (!path.resolve(file).startsWith(path.resolve(antigravityBrain()) + path.sep)) return false
  const id = antigravitySessionId(file)
  return !id || !!antigravityConversation(id)?.parent_conversation_id
}

export function antigravityProjectPath(sessionId: string): string | null {
  const row = antigravityConversation(sessionId)
  if (row) {
    try {
      const uris = JSON.parse(row.workspace_uris)
      return Array.isArray(uris) && uris.length === 1 ? fileURLToPath(uris[0]) : null
    } catch { return null }
  }
  // The cache maps each workspace to its latest ID. Older conversations may be absent.
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(antigravityHome(), 'cache', 'last_conversations.json'), 'utf8'))
    const paths = Object.entries(cache).filter(([workspace, id]) => id === sessionId && path.isAbsolute(workspace))
    return paths.length === 1 ? paths[0]![0] : null
  } catch {
    return null
  }
}
