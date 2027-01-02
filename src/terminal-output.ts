import { clean } from './util.js'

export function terminalMessages() {
  const pending = new Map<string | undefined, string>()
  return {
    delta(id: string | undefined, text: string) {
      if (pending.size && !pending.has(id)) console.log()
      pending.set(id, (pending.get(id) ?? '') + text)
      process.stdout.write(clean(text))
    },
    complete(id: string, text: string) {
      const key = pending.has(id) ? id : undefined
      const shown = pending.get(key) ?? ''
      // Some providers stream several messages together and omit the IDs.
      if (key === undefined && shown.length > text.length && shown.startsWith(text)) {
        pending.set(key, shown.slice(text.length))
        return
      }
      pending.delete(key)
      const remaining = text.startsWith(shown) ? text.slice(shown.length) : '\n' + text
      if (remaining || !pending.size) console.log(clean(remaining))
    },
    interrupt() {
      if (pending.size) console.log()
    },
  }
}
