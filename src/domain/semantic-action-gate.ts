/** Local UI coordination only: no timers, network, or acknowledgement proof. */
export function createSemanticActionGate() {
  let running = false
  let epoch = 0
  return {
    get running() { return running },
    readEpoch: () => epoch,
    acceptsRead: (observed: number) => !running && observed === epoch,
    start() {
      if (running) return false
      running = true
      epoch++
      return true
    },
    // The UI's pending key is recorded even if another action owns the gate.
    // Only the exact presented key may later be consumed by the caller.
    requestAck(key: string, remember: (key: string) => void) {
      remember(key)
      return !running
    },
    finish() { running = false },
    reset() { running = false; epoch++ },
  }
}
