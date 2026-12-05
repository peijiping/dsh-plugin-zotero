export interface NoteBaseline { key: string; html: string; version: number }

/** One baseline owns both HTML and version. All asynchronous work shares one queue. */
export function createNoteEditSession(options: {
  key: string | null
  read(key: string): Promise<NoteBaseline>
  write(input: {key: string; version: number; note: string}): Promise<{key: string; version: number | null}>
  create?(html: string): Promise<{key: string; version: number | null}>
  adopted(note: NoteBaseline, draft: string | null): void
  saved(note: NoteBaseline): void
}) {
  let baseline: NoteBaseline | null = null
  let latest: string | null = null
  let tail: Promise<unknown> = Promise.resolve()
  let initialized = false
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.catch(() => {}).then(task)
    tail = result
    return result
  }
  async function read(): Promise<void> {
    const key = baseline?.key ?? options.key
    if (!key) return
    const fresh = await options.read(key)
    if (baseline && fresh.version <= baseline.version) return
    if (baseline && fresh.html === baseline.html) { baseline = fresh; return }
    const draft = latest
    baseline = fresh
    latest = null // No pending snapshot from the previous revision may survive adoption.
    initialized = true
    options.adopted(fresh, draft)
  }
  return {
    current: () => baseline,
    snapshot(html: string | null): void { latest = html },
    sync: () => enqueue(read),
    flush: () => enqueue(async () => {
      if (!initialized && options.key) await read()
      while (latest !== null) {
        if (latest === baseline?.html) { latest = null; return }
        const html = latest
        let result: {key: string; version: number | null}
        try {
          result = baseline
            ? await options.write({key: baseline.key, version: baseline.version, note: html})
            : await options.create!(html)
        } catch (error) {
          if ((error as {code?: string})?.code !== 'zotero_stale') throw error
          await read()
          return
        }
        baseline = { key: result.key, version: result.version ?? 0, html }
        initialized = true
        if (latest === html) latest = null
        if (result.version === null) await read()
        options.saved(baseline)
      }
    }),
  }
}
