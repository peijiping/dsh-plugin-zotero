// 沿用 review 作为读写配置值，兼容旧版的 create 档。未知值按只读处理。
export const DEFAULT_RESEARCH_ACCESS = 'review'
export function normalizeResearchAccess(value: unknown = DEFAULT_RESEARCH_ACCESS): 'read' | 'review' {
  return value === 'create' || value === 'review' ? 'review' : 'read'
}
