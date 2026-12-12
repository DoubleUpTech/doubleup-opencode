// Git facts, best-effort: remote, branch, and commit for a directory.
// Decoration only — a missing repo or git binary never blocks a court
// operation, and every caller treats nulls as "unknown".

export interface GitFacts {
  remote: string | null
  branch: string | null
  commit: string | null
}

const NO_GIT: GitFacts = { remote: null, branch: null, commit: null }

function run(cwd: string, args: string[]): Promise<string | null> {
  const { promise, resolve } = Promise.withResolvers<string | null>()
  try {
    const proc = Bun.spawn(args, { cwd, stdout: 'pipe', stderr: 'ignore' })
    void (async () => {
      try {
        const text = await new Response(proc.stdout).text()
        const code = await proc.exited
        resolve(code === 0 ? text.trim() || null : null)
      } catch {
        resolve(null)
      }
    })()
  } catch {
    resolve(null)
  }
  return promise
}

export async function gitFacts(cwd: string): Promise<GitFacts> {
  const [remote, branch, commit] = await Promise.all([
    run(cwd, ['git', 'remote', 'get-url', 'origin']),
    run(cwd, ['git', 'rev-parse', '--abbrev-ref', 'HEAD']),
    run(cwd, ['git', 'rev-parse', 'HEAD']),
  ])
  return { remote, branch, commit }
}

// The device names itself after the machine it runs on, best-effort.
export async function hostnameBestEffort(): Promise<string | null> {
  return run(process.cwd(), ['hostname'])
}

export { NO_GIT }
