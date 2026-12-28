// Shared by the document and script transformers. No DOM or transport access.
export function resolveWeb(value, base) {
  if (typeof value!=='string' || !value.trim() || value.length>8192) return null
  let raw=value.trim()
  if (!base && !/^https?:\/\//i.test(raw)) {
    if (/^[a-z][\w+.-]*:/i.test(raw) && !/^[\w.-]+:\d+(?:[/?#]|$)/.test(raw)) return null
    const local=/^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?:[/:?#]|$)/i
    raw=(local.test(raw)?'http://':'https://')+raw
  }
  try {
    const u=new URL(raw,base)
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : null
  } catch { return null }
}

export function decode({bytes,type}) {
  const label=type.match(/charset\s*=\s*["']?([\w.-]+)/i)?.[1] ||
    new TextDecoder().decode(bytes.slice(0,2048)).match(/<meta\b[^>]*charset\s*=\s*["']?([\w.-]+)/i)?.[1]
  try { return new TextDecoder(label).decode(bytes) } catch { return new TextDecoder().decode(bytes) }
}
