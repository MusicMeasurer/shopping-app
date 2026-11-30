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
    finish() { running = false },
    reset() { running = false; epoch++ },
  }
}
