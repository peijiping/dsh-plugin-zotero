import type { VisualEvidencePayload } from './visual/types.js'

export type Kind = 'review' | 'selection' | 'annotation' | 'note' | 'abstract' | 'visual' | 'ocr'
export type Status = 'pending' | 'confirmed' | 'rejected'
export interface Source {
  kind: Kind
  sourceKey: string
  paperKey?: string
  attachmentKey?: string
  run?: string
  citation?: string
  quote?: string
  version?: number
}
export interface Snapshot extends Source {
  library: string
  title: string
  uri?: string
  revision: string
  attachmentVersion?: number
  quote: string
  hash: string
  before: string
  after: string
  start: number
  end: number
  page?: number
  rects?: number[][]
  annotationComment?: string
  visual?: VisualEvidencePayload
}
export interface Entry extends Snapshot {
  id: string
  versionNumber: number
  created: string
  updated: string
  status: Status
  purpose: string
  judgment: string
  tags: string[]
  /** First tag for legacy readers. */
  field: string
  archived: boolean
}
export interface Preview {
  reason: string
  matches: Snapshot[]
}
export interface Usage {
  matrixId?: string
  kind: string
  key: string
  label: string
  version: number
  row?: string
  subject?: string
  field?: string
}

export interface TagCount { name: string; count: number }
export interface EvidenceList {
  items: Entry[]
  next: number | null
  counts: TagCount[]
  total: number
  untagged: number
}
