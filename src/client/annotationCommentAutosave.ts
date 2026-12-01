/** 合并连续输入；在途请求完成后继续写最新草稿，包括清空与撤回。 */
export function createAnnotationCommentAutosave(initial: string, write: (comment: string) => Promise<void>) {
  let saved = initial
  let latest = initial
  let running: Promise<void> | null = null

  return {
    sync(comment: string): void {
      saved = latest = comment
    },
    snapshot(comment: string): void {
      latest = comment
    },
    flush(): Promise<void> {
      if (running !== null) return running
      running = (async () => {
        while (latest !== saved) {
          const comment = latest
          await write(comment)
          saved = comment
        }
      })().finally(() => { running = null })
      return running
    },
  }
}
