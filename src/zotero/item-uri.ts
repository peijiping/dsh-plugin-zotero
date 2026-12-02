/** Zotero stores object URIs with this exact prefix, not the website's HTTPS/www URL. */
export function canonicalItemURI(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^https?:\/\/(?:www\.)?zotero\.org\/((?:users\/(?:local\/\w+|\d+)|groups\/\d+)\/items\/[A-Z0-9]{8})\/?$/u.exec(value)
  return match ? `http://zotero.org/${match[1]}` : undefined
}

export function itemURIFromLinks(links?: { alternate?: { href?: string }; self?: { href?: string } }): string | undefined {
  const alternate = canonicalItemURI(links?.alternate?.href)
  if (alternate) return alternate
  // Unsynced libraries have no alternate link. The local API's self link still
  // identifies the library (users/0 is resolved to My Library by Zotero.URI).
  try {
    const url = new URL(links?.self?.href ?? '')
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return undefined
    return canonicalItemURI(`http://zotero.org/${url.pathname.replace(/^\/api\//u, '')}`)
  } catch { return undefined }
}
