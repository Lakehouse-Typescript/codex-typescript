export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function integer(value: number, name: string, max = 2_147_483_647) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}`)
  }
  return value
}

export function bounded(text: string, limit = 24000, suffix = '\n[truncated]') {
  if (text.length <= limit) return text
  const end = (text.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit
  return text.slice(0, end) + suffix
}

export function clean(text: string) {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, (c) =>
    JSON.stringify(c).slice(1, -1) === c
      ? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
      : JSON.stringify(c).slice(1, -1),
  )
}
