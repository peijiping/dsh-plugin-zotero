import { openRetrieval, retrieval } from './retrieval/index.js'
import { matrixLog } from './knowledge.js'
import { migrateTemplates, noteReceipt, saveTemplates } from './preferences.js'
import { confirmEvidence } from './confirmEvidence.js'
import { normalizeResearchAccess } from './access.js'
import { cardFromMatrix, findingUses, comparisonAction, researchList, syncToCard } from './comparison.js'
import { referenceAction, reportView } from './knowledge.js'
import { panelTask, taskFeed } from './tasks.js'
import { currentLibrary, getSettings } from '../zotero/config.js'
import type { LlmLike } from '../host/translate.js'
import { openStore, invalid, string, type Args } from './store.js'
import { importMatrix, saveWork, workView } from './artifacts.js'
import { compare, extract, listModels } from './extract.js'
import { usableEvidence } from './materials.js'
import type { Work } from './work.js'

export async function researchAction(
  args: Args,
  getLlm?: () => unknown,
  signal = AbortSignal.timeout(180000),
  defaultModel?: () => { provider: string; model: string } | undefined,
) {
  if (args.library !== currentLibrary()) invalid('研究请求文库不匹配')
  switch (args.action) {
    case 'panel':
      return reportView(currentLibrary(),args)
    case 'models':
      return listModels(getLlm?.() as LlmLike | undefined, defaultModel?.())
    case 'compare':
      return compare(args, getLlm?.() as LlmLike | undefined, signal)
    case 'preview':
    case 'extract':
      return extract(args, getLlm?.() as LlmLike | undefined, signal)
  }
  const store = await openStore()
  try {
    switch (args.action) {
      case 'retrieval-open': return await openRetrieval(store,args,signal)
      case 'related-search':
      case 'related-plan':
      case 'related-run':
      case 'related-task':
      case 'related-rows': {
        const session = string(args.session) || 'reader'
        const runtime = {
          session,
          signal,
          llm: getLlm?.() as LlmLike | undefined,
          preferred: defaultModel?.(),
          readBackup: async () => invalid('不支持'),
          approve: async () => {},
        }
        const payload = (args.payload && typeof args.payload === 'object' ? args.payload : {}) as Args
        const actionMap: Record<string, string> = {
          'related-search': 'search',
          'related-plan': 'plan',
          'related-run': 'run',
          'related-task': 'task',
          'related-rows': 'read',
        }
        const defaults: Record<string, Args> = {
          'related-search': { kind: 'related' },
          'related-plan': { operation: 'relate' },
          'related-run': {},
          'related-task': {},
          'related-rows': { kind: 'survey' },
        }
        return await retrieval(
          store,
          actionMap[String(args.action)],
          { ...defaults[String(args.action)], ...payload, library: store.library },
          runtime,
        )
      }
      case 'templates':
        return migrateTemplates(store,args.legacy)
      case 'templates-save':
        return saveTemplates(store,args.previous,args.next)
      case 'note-receipt':
        return noteReceipt(store,string(args.id),args.value,args.seed === true)
      case 'task-show':
      case 'task-resume':
      case 'task-accept':
      case 'task-stop':
        return await panelTask(store,args,signal,getLlm?.() as LlmLike|undefined)
      case 'research-feed':
        return {access:normalizeResearchAccess(getSettings().researchAccess),tasks:taskFeed(store,string(args.session))}
      case 'reference-create':
      case 'reference-get':
        return referenceAction(store,args)
      case 'matrix-log':
        return matrixLog(store,string(args.id))
      case 'matrix-preview':
      case 'comparison-preview':
      case 'comparison-open':
      case 'comparison-save':
        return comparisonAction(store, args)
      case 'evidence-counts': {
        if (!Array.isArray(args.keys)) invalid('请选择文献')
        return store.evidenceCounts(args.keys.map(key => string(key)))
      }
      case 'list':
        return researchList(store)
      case 'finding-uses':
        return findingUses(store, args)
      case 'card-from-matrix':
        return cardFromMatrix(store, args)
      case 'matrix-sync':
        return syncToCard(store, args)
      case 'matrix-import':
        return importMatrix(store, args)
      case 'matrix-create-with-evidence': {
        if (!Array.isArray(args.evidence) || !args.evidence.length) invalid('请选择证据')
        store.db.exec('BEGIN IMMEDIATE')
        try {
          for (const ref of args.evidence) {
            const e = store.get(ref?.id)
            if (!usableEvidence(e) || e.versionNumber !== ref.versionNumber)
              invalid('证据已更新或撤回，请返回调整范围，重新选择「' + e.title + '」的证据')
          }
          const result = saveWork(store, args.work as Work)
          store.db.exec('COMMIT')
          return result
        } catch (err) {
          store.db.exec('ROLLBACK')
          throw err
        }
      }
      case 'save': {
        const work = args.work as Work
        const target = args.confirm as { row: number; col: number; auto: boolean } | undefined
        if (target && Number.isInteger(target.row) && Number.isInteger(target.col))
          return await confirmEvidence(store, work, target.row, target.col, target.auto === true)
        return saveWork(store, work)
      }
      case 'open':
        return workView(store, args)
      default:
        invalid('未知的研究操作')
    }
  } finally {
    store.close()
  }
}
