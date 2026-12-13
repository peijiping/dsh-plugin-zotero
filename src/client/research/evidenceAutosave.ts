import type { Entry } from '../../research/types'

export type Draft = Pick<Entry, 'tags' | 'purpose' | 'judgment' | 'status'>

function unchanged(a: Draft, b: Draft) {
  return a.status === b.status && a.purpose.trim() === b.purpose && a.judgment.trim() === b.judgment
    && a.tags.length === b.tags.length && a.tags.every((tag, i) => tag === b.tags[i])
}

export function createEvidenceAutosave(initial: Entry, write: (draft: Draft, version: number) => Promise<Entry>) {
  let saved = initial
  let latest: Draft = initial
  let running: Promise<void> | undefined

  async function drain() {
    while (!unchanged(latest, saved)) {
      const snapshot = latest
      saved = await write(snapshot, saved.versionNumber)
      if (latest === snapshot) latest = saved
    }
  }

  return {
    get version() { return saved.versionNumber },
    update(draft: Draft) { latest = draft },
    async flush() {
      while (running || !unchanged(latest, saved)) {
        running ??= drain().finally(() => { running = undefined })
        await running
      }
    },
  }
}
