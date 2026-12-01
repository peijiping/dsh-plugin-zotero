/** 同一标注的评论、换色及删除串行提交，共用已确认的版本；外部冲突仍由 Host 拒绝。 */
export function createAnnotationWriteQueue() {
  const entries = new Map<string, { version: number; tail: Promise<unknown> }>()
  return function enqueue<T extends { version: number | null }>(
    identity: string,
    version: number,
    write: (version: number) => Promise<T>,
  ): Promise<T> {
    let entry = entries.get(identity)
    if (!entry) {
      entry = { version, tail: Promise.resolve() }
      entries.set(identity, entry)
    }
    const state = entry
    const result = state.tail.catch(() => {}).then(async () => {
      const written = await write(Math.max(version, state.version))
      if (written.version !== null) state.version = written.version
      return written
    })
    state.tail = result
    return result
  }
}
