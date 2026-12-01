import type { ZoteroCollection } from '../zotero/types'

interface CollectionRow {
  key: string
  name: string
  depth: number
  member: boolean
}

/** 只显示所属分类及其祖先，共用祖先合并，保持父子相邻。 */
export function collectionHierarchy(collections: ZoteroCollection[], members: string[], fallbackNames: Map<string, string>): CollectionRow[] {
  const byKey = new Map(collections.map((entry) => [entry.key, entry]))
  const roots = new Map<string, Node>()
  interface Node { key: string; name: string; member: boolean; children: Map<string, Node> }
  for (const key of members) {
    const chain: { key: string; name: string }[] = []
    const seen = new Set<string>()
    let current = byKey.get(key)
    while (current && !seen.has(current.key)) {
      seen.add(current.key)
      chain.unshift(current)
      current = current.parentKey === false ? undefined : byKey.get(current.parentKey)
    }
    if (!chain.length) {
      const names = (fallbackNames.get(key) || key).split(' / ')
      names.forEach((name, index) => chain.push({
        key: index === names.length - 1 ? key : `path:${JSON.stringify(names.slice(0, index + 1))}`, name,
      }))
    }
    let siblings = roots
    for (const entry of chain) {
      let node = siblings.get(entry.key)
      if (!node) {
        node = { ...entry, member: false, children: new Map() }
        siblings.set(entry.key, node)
      }
      if (entry.key === key) node.member = true
      siblings = node.children
    }
  }
  const rows: CollectionRow[] = []
  function visit(nodes: Map<string, Node>, depth: number): void {
    for (const node of nodes.values()) {
      rows.push({ key: node.key, name: node.name, member: node.member, depth })
      visit(node.children, depth + 1)
    }
  }
  visit(roots, 1)
  return rows
}
