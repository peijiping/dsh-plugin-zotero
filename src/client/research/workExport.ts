export { csv, workbook, workText, noteHtml, backupJson } from '../../research/workExport'

export function download(name: string, data: BlobPart) {
  const url = URL.createObjectURL(new Blob([data]))
  const a = document.createElement('a')
  a.href = url
  a.download = name.replace(/[\\/:*?"<>|]/g, '_')
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
