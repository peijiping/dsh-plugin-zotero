/** 串行保存 HTML 快照；请求期间继续输入或卸载，最后一份正文也不会丢失。 */
export function createNoteAutosave(write: (html: string) => Promise<void>) {
  let latest: string | null = null
  let saved: string | null = null
  let running: Promise<void> | null = null

  async function drain(): Promise<void> {
    while (latest !== null && latest !== saved) {
      const html = latest
      await write(html)
      saved = html
    }
  }

  return {
    snapshot(html: string | null): void {
      latest = html
    },
    flush(): Promise<void> {
      if (running !== null) return running
      running = drain().finally(() => { running = null })
      return running
    },
  }
}
