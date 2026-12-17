/**
 * One in-process manual semantic-index job at a time.
 * The HTTP request only starts the job; the work continues after the response.
 * Durable progress lives in the index itself (SQLite batches + state.json).
 */
export function createIndexJob() {
  let job = { running: false, action: '', startedAt: 0, finishedAt: 0, error: '', result: null }

  function snapshot() {
    return { ...job, result: job.result ? { ...job.result } : null }
  }

  return {
    status: snapshot,
    start(action, work) {
      if (job.running) return false
      job = { running: true, action, startedAt: Date.now(), finishedAt: 0, error: '', result: null }
      Promise.resolve()
        .then(work)
        .then(
          (result) => {
            job = { ...job, running: false, finishedAt: Date.now(), result: result && typeof result === 'object' ? result : null }
          },
          (error) => {
            job = { ...job, running: false, finishedAt: Date.now(), error: String(error?.message ?? error) }
          },
        )
      return true
    },
  }
}
