import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { SpaceShortfall } from './Storage'

export const mangaLanguages = [
  { code: 'ENG', name: 'English' },
  { code: 'CHS', name: 'Chinese (Simplified)' },
  { code: 'CHT', name: 'Chinese (Traditional)' },
  { code: 'JPN', name: 'Japanese' },
  { code: 'KOR', name: 'Korean' },
  { code: 'ESP', name: 'Spanish' },
  { code: 'FRA', name: 'French' },
  { code: 'DEU', name: 'German' },
  { code: 'ITA', name: 'Italian' },
  { code: 'PTB', name: 'Portuguese (Brazil)' },
  { code: 'POL', name: 'Polish' },
  { code: 'ROM', name: 'Romanian' },
  { code: 'RUS', name: 'Russian' },
  { code: 'UKR', name: 'Ukrainian' },
  { code: 'CSY', name: 'Czech' },
  { code: 'NLD', name: 'Dutch' },
  { code: 'HUN', name: 'Hungarian' },
  { code: 'TRK', name: 'Turkish' },
  { code: 'VIN', name: 'Vietnamese' },
  { code: 'THA', name: 'Thai' },
  { code: 'IND', name: 'Indonesian' },
  { code: 'FIL', name: 'Filipino (Tagalog)' },
  { code: 'ARA', name: 'Arabic' },
  { code: 'SRP', name: 'Serbian' },
  { code: 'HRV', name: 'Croatian' },
] as const

export const MangaLanguage = Schema.Literals(mangaLanguages.map((language) => language.code))

export type MangaLanguage = typeof MangaLanguage.Type

export const languageName = (code: MangaLanguage) =>
  mangaLanguages.find((language) => language.code === code)?.name ?? code

export const bundledFonts = ['Anime Ace', 'Anime Ace 3', 'Comic Shanns'] as const

export const MangaSettings = Schema.Struct({
  presetId: Schema.String,
  targetLanguage: MangaLanguage,
  timeoutSeconds: Schema.Int,
  retryAttempts: Schema.Int,
  parallelRequests: Schema.Int,
  font: Schema.String,
  minFontSize: Schema.Int,
  maxFontSize: Schema.Int,
  /** `auto`, or a colour like `#1a1a1a`. */
  textColor: Schema.String,
  textBorder: Schema.Boolean,
  borderColor: Schema.String,
  uppercase: Schema.Boolean,
  useGpu: Schema.Boolean,
  detectionSize: Schema.Literals([1536, 2048, 2560]),
  inpainting: Schema.Literals(['regions', 'page']),
  inpaintingSize: Schema.Literals([1024, 1536, 2048, 2560]),
  supersampling: Schema.Literals([1, 2, 4]),
  pagesAhead: Schema.Int,
  outputFolderName: Schema.String,
  outputFormat: Schema.Literals(['source', 'png', 'webp', 'jpeg']),
  outputQuality: Schema.Int,
  existingPages: Schema.Literals(['skip', 'overwrite']),
})

export type MangaSettings = typeof MangaSettings.Type

export const defaultMangaSettings: MangaSettings = {
  presetId: '',
  targetLanguage: 'ENG',
  timeoutSeconds: 60,
  retryAttempts: 3,
  parallelRequests: 3,
  font: 'Anime Ace',
  minFontSize: 12,
  maxFontSize: 100,
  textColor: 'auto',
  textBorder: true,
  borderColor: '#ffffff',
  uppercase: false,
  useGpu: true,
  detectionSize: 2048,
  inpainting: 'regions',
  inpaintingSize: 2048,
  supersampling: 4,
  pagesAhead: 3,
  outputFolderName: 'translated',
  outputFormat: 'source',
  outputQuality: 95,
  existingPages: 'skip',
}

export const QueuedFolder = Schema.Struct({
  id: Schema.String,
  folder: Schema.String,
  pages: Schema.Struct({ total: Schema.Int, left: Schema.Int }),
  cover: Schema.optional(Schema.String),
  /** Set for a retry: only these pages and ones without a translation are translated. */
  retryPages: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Set for a gallery to translate again: its own pages translated before this moment are
   * translated once more, and those in its subfolders are left alone.
   */
  redoBefore: Schema.optional(Schema.String),
})

export type QueuedFolder = typeof QueuedFolder.Type

export const MangaQueue = Schema.Struct({
  folders: Schema.Array(QueuedFolder),
  /** The folder being translated finishes, and the next one waits for the user. */
  held: Schema.Boolean,
  /** Folders finished since the queue was last empty. */
  finished: Schema.Int,
  /** Why Wenbu held the queue itself. */
  problem: Schema.optional(
    Schema.Struct({ message: Schema.String, space: Schema.optional(SpaceShortfall) }),
  ),
})

export type MangaQueue = typeof MangaQueue.Type

export const RefusedFolder = Schema.Struct({ folder: Schema.String, message: Schema.String })

export type RefusedFolder = typeof RefusedFolder.Type

export const PageStage = Schema.Literals([
  'detecting',
  'reading',
  'translating',
  'cleaning',
  'lettering',
])

export type PageStage = typeof PageStage.Type

export const MangaRunStatus = Schema.Literals([
  'running',
  'translated',
  'partial',
  'failed',
  'cancelled',
])

export type MangaRunStatus = typeof MangaRunStatus.Type

export const MangaRunUsage = Schema.Struct({
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  costUsd: Schema.optional(Schema.Finite),
})

export type MangaRunUsage = typeof MangaRunUsage.Type

export const PageProblem = Schema.Struct({ page: Schema.String, message: Schema.String })

export type PageProblem = typeof PageProblem.Type

export const RecentPage = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(['done', 'failed', 'running', 'pending']),
  stage: Schema.optional(PageStage),
  regions: Schema.optional(Schema.Int),
  seconds: Schema.optional(Schema.Finite),
  message: Schema.optional(Schema.String),
})

export type RecentPage = typeof RecentPage.Type

export class MangaRun extends Schema.Class<MangaRun>('MangaRun')({
  id: Schema.String,
  folder: Schema.String,
  outputFolder: Schema.String,
  /** The first gallery to open, when the folder holds chapter folders instead of pages. */
  readFolder: Schema.optional(Schema.String),
  cover: Schema.optional(Schema.String),
  status: MangaRunStatus,
  startedAt: Schema.String,
  /** Set when the gallery is translated again, so that a retry goes on with its older pages. */
  redoBefore: Schema.optional(Schema.String),
  finishedAt: Schema.optional(Schema.String),
  presetName: Schema.String,
  targetLanguage: MangaLanguage,
  pages: Schema.Struct({
    total: Schema.Int,
    done: Schema.Int,
    failed: Schema.Int,
    skipped: Schema.Int,
    /** Pages in progress whose text is read. */
    read: Schema.optional(Schema.Int),
    /** Those of them whose original text is removed too. */
    cleaned: Schema.optional(Schema.Int),
  }),
  activity: Schema.optional(Schema.String),
  recentPages: Schema.optional(Schema.Array(RecentPage)),
  usage: MangaRunUsage,
  problems: Schema.Array(PageProblem),
  seconds: Schema.optional(Schema.Finite),
  error: Schema.optional(Schema.String),
  space: Schema.optional(SpaceShortfall),
}) {}

export const MangaRuntimeStatus = Schema.Literals([
  'not-installed',
  'stopped',
  'starting',
  'loading-models',
  'ready',
  'busy',
  'failed',
])

export type MangaRuntimeStatus = typeof MangaRuntimeStatus.Type

export const MangaRuntimeState = Schema.Struct({
  status: MangaRuntimeStatus,
  device: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  /** How far the engine is in preparing for the graphics card, while it is. */
  warming: Schema.optional(Schema.Struct({ done: Schema.Int, total: Schema.Int })),
})

export type MangaRuntimeState = typeof MangaRuntimeState.Type

export class MangaError extends Schema.TaggedError<MangaError>()('MangaError', {
  reason: Schema.Literals(['invalid', 'not-found', 'conflict', 'plugin-missing', 'failed']),
  message: Schema.String,
  field: Schema.optional(Schema.String),
}) {}

const ByQueued = { queuedId: Schema.String }

const ByRun = { runId: Schema.String }

export class MangaRpc extends RpcGroup.make(
  Rpc.make('getMangaSettings', { success: MangaSettings }),
  Rpc.make('saveMangaSettings', {
    payload: MangaSettings,
    success: MangaSettings,
    error: MangaError,
  }),
  Rpc.make('addMangaFolders', {
    payload: { folders: Schema.Array(Schema.String) },
    success: Schema.Array(RefusedFolder),
    error: MangaError,
  }),
  Rpc.make('retranslateMangaFolder', { payload: { folder: Schema.String }, error: MangaError }),
  Rpc.make('retryMangaRun', { payload: ByRun, error: MangaError }),
  Rpc.make('moveQueuedFolder', { payload: { ...ByQueued, to: Schema.Int } }),
  Rpc.make('removeQueuedFolder', { payload: ByQueued }),
  Rpc.make('holdMangaQueue', { payload: { held: Schema.Boolean } }),
  Rpc.make('watchMangaQueue', { success: MangaQueue, stream: true }),
  Rpc.make('cancelMangaRun', { payload: ByRun }),
  Rpc.make('removeMangaRun', { payload: ByRun, error: MangaError }),
  Rpc.make('watchMangaRuns', { success: Schema.Array(MangaRun), stream: true }),
  Rpc.make('watchMangaRuntime', { success: MangaRuntimeState, stream: true }),
) {}
