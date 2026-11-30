// Minimal stand-in for node:child_process used by the Host plugin test. It
// records every spawn and reports a zero exit so the routes can exercise their
// success paths without Windows PowerShell.
export const spawnCalls = []

export function spawn(command, args, options) {
  const call = { command, args, options, exited: false }
  spawnCalls.push(call)
  const listeners = new Map()
  const child = {
    on(event, handler) {
      listeners.set(event, handler)
      return child
    },
    unref() {
      return child
    },
  }
  setTimeout(() => {
    call.exited = true
    const exit = listeners.get('exit')
    if (typeof exit === 'function') exit(0)
  }, 5)
  return child
}
