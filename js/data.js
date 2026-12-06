// Fetching and caching GitHub data. The cheap "light" query runs on every poll;
// heavier per-PR detail, stage and deploy lookups only refresh when something changed.
import { graphql, rest, REPO_SLUG } from './github.js'

const LIGHT_QUERY = `
query($mine: String!) {
  viewer { login }
  repository(owner: "JesusFilm", name: "core") {
    ref(qualifiedName: "refs/heads/stage") { target { oid } }
  }
  search(query: $mine, type: ISSUE, first: 50) {
    nodes {
      ... on PullRequest {
        number updatedAt headRefOid isDraft mergeable reviewDecision
        mergeQueueEntry { state estimatedTimeToMerge headCommit { statusCheckRollup { contexts(first: 0) { checkRunCount checkRunCountsByState { state count } statusContextCount statusContextCountsByState { state count } } } } }
        reviewThreads(first: 100) { nodes { isResolved } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state
          contexts(first: 100) { nodes { ... on CheckRun { name status conclusion } ... on StatusContext { context state } } }
        } } } }
      }
    }
  }
}`

const DETAIL_QUERY = `
query($n: Int!) {
  repository(owner: "JesusFilm", name: "core") {
    pullRequest(number: $n) {
      id number title url body isDraft createdAt updatedAt headRefName headRefOid mergeable reviewDecision
      mergeQueueEntry { position state estimatedTimeToMerge headCommit { statusCheckRollup { contexts(first: 0) { checkRunCount checkRunCountsByState { state count } statusContextCount statusContextCountsByState { state count } } } } }
      assignees(first: 10) { nodes { login } }
      labels(first: 30) { nodes { name } }
      reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login name avatarUrl(size: 240) } ... on Team { name } } } }
      latestOpinionatedReviews(first: 20) { nodes { author { login avatarUrl(size: 240) ... on User { name } } state submittedAt } }
      reviewThreads(first: 100) { nodes { isResolved first: comments(first: 1) { nodes { url author { login } body } } last: comments(last: 1) { nodes { url author { login } body } } } }
      files(first: 100) { totalCount nodes { path } }
      timelineItems(last: 40, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } }
      queueEvents: timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes {
          __typename
          ... on RemovedFromMergeQueueEvent { createdAt reason actor { login } beforeCommit { oid } }
        }
      }
      comments(last: 80) { nodes { author { login } body url createdAt } }
      commits(last: 1) {
        nodes {
          commit {
            oid committedDate
            statusCheckRollup {
              state
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name status conclusion detailsUrl startedAt
                    checkSuite { workflowRun { databaseId workflow { name } } }
                  }
                  ... on StatusContext { context state targetUrl createdAt }
                }
              }
            }
          }
        }
      }
    }
  }
}`

const REVIEW_QUERY = `
query($requested: String!, $reviewed: String!) {
  requested: search(query: $requested, type: ISSUE, first: 30) { nodes { ...ReviewPr } }
  reviewed: search(query: $reviewed, type: ISSUE, first: 30) { nodes { ...ReviewPr } }
}
fragment ReviewPr on PullRequest {
  number title url isDraft createdAt updatedAt
  author { login }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
  latestOpinionatedReviews(first: 20) { nodes { author { login } state submittedAt } }
  commits(last: 1) { nodes { commit { committedDate } } }
  comments(last: 30) { nodes { author { login } body } }
}`

const CLOSED_QUERY = `
query($closed: String!) {
  search(query: $closed, type: ISSUE, first: 50) {
    nodes { ... on PullRequest { number title url createdAt closedAt merged } }
  }
}`

const detailCache = new Map() // number -> { fingerprint, fetchedAt, pr }
const compareCache = new Map() // "base...head" -> { status, files }
const checkRunCache = new Map() // sha -> { fetchedAt, complete, runs }
let stageRunsCache = { fetchedAt: 0, stageSha: null, runs: [] }
let reviewCache = { fetchedAt: 0, data: null }
let closedCache = { fetchedAt: 0, data: null }

// The fingerprint catches every visible change, so the age refresh is only a safety net.
const DETAIL_MAX_AGE_MS = 5 * 60_000
const DETAIL_BUSY_AGE_MS = 5 * 60_000

// How far the queue's test commit has got: finished checks out of all of them, and GitHub's own estimate.
const UNFINISHED = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'ACTION_REQUIRED', 'EXPECTED'])
export function queueProgress(entry) {
  const contexts = entry?.headCommit?.statusCheckRollup?.contexts
  const total = (contexts?.checkRunCount ?? 0) + (contexts?.statusContextCount ?? 0)
  const unfinished = [...(contexts?.checkRunCountsByState ?? []), ...(contexts?.statusContextCountsByState ?? [])]
    .filter((bucket) => UNFINISHED.has(bucket.state))
    .reduce((sum, bucket) => sum + bucket.count, 0)
  if (!entry) return null
  return { done: total - unfinished, total, secondsLeft: entry.estimatedTimeToMerge ?? null }
}

// Changes whenever anything shown on the card could change: a push, any single check (so a
// preview link appears the moment its deploy finishes), a review, a thread being resolved, or the
// PR entering, moving through or leaving the merge queue.
function fingerprint(light) {
  const rollup = light.commits?.nodes?.[0]?.commit?.statusCheckRollup
  const checks = (rollup?.contexts?.nodes ?? []).map((check) => `${check.name ?? check.context}:${check.status ?? ''}:${check.conclusion ?? check.state ?? ''}`).sort().join(',')
  const threads = (light.reviewThreads?.nodes ?? []).filter((thread) => !thread.isResolved).length
  return [light.updatedAt, light.headRefOid, rollup?.state ?? 'NONE', checks, threads, light.mergeable, light.reviewDecision, light.isDraft, light.mergeQueueEntry?.state ?? 'out', queueProgress(light.mergeQueueEntry)?.done ?? ''].join('|')
}

export async function fetchLight(login) {
  const data = await graphql(LIGHT_QUERY, { mine: `repo:${REPO_SLUG} is:pr is:open author:${login}` })
  return {
    login: data.viewer.login,
    stageSha: data.repository.ref?.target?.oid ?? null,
    prs: data.search.nodes.filter((node) => node.number)
  }
}

// `busy` marks PRs whose CI or preview deploy is still moving, so they refresh more often.
export async function fetchDetails(lightPrs, isBusy) {
  const now = Date.now()
  const stale = lightPrs.filter((light) => {
    const cached = detailCache.get(light.number)
    if (!cached) return true
    if (cached.fingerprint !== fingerprint(light)) return true
    const maxAge = isBusy(cached.pr) ? DETAIL_BUSY_AGE_MS : DETAIL_MAX_AGE_MS
    return now - cached.fetchedAt > maxAge
  })
  await Promise.all(
    stale.map(async (light) => {
      const data = await graphql(DETAIL_QUERY, { n: light.number })
      detailCache.set(light.number, { fingerprint: fingerprint(light), fetchedAt: Date.now(), pr: data.repository.pullRequest })
    })
  )
  const openNumbers = new Set(lightPrs.map((light) => light.number))
  for (const number of detailCache.keys()) if (!openNumbers.has(number)) detailCache.delete(number)
  return lightPrs.map((light) => detailCache.get(light.number).pr)
}

// Ancestry between two commits never changes, so results are cached for good.
export async function compare(base, head) {
  const key = `${base}...${head}`
  if (compareCache.has(key)) return compareCache.get(key)
  try {
    const data = await rest(`repos/${REPO_SLUG}/compare/${base}...${head}?per_page=300`)
    const result = { status: data.status, files: (data.files ?? []).map((file) => file.filename) }
    compareCache.set(key, result)
    return result
  } catch {
    return { status: 'unknown', files: [] }
  }
}

export async function fetchStageRuns(stageSha) {
  const now = Date.now()
  const anyRunning = stageRunsCache.runs.some((run) => run.status !== 'completed')
  // Every poll while a stage deploy is running, so "ready to test on stage" shows straight away.
  const maxAge = anyRunning ? 0 : 30_000
  if (stageRunsCache.stageSha === stageSha && now - stageRunsCache.fetchedAt < maxAge) return stageRunsCache.runs
  const data = await rest(`repos/${REPO_SLUG}/actions/runs?branch=stage&event=push&per_page=30`)
  const runs = data.workflow_runs.map((run) => ({
    id: run.id,
    name: run.name,
    sha: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    createdAt: run.created_at,
    url: run.html_url
  }))
  stageRunsCache = { fetchedAt: now, stageSha, runs }
  return runs
}

export async function fetchCheckRuns(sha) {
  const cached = checkRunCache.get(sha)
  if (cached && (cached.complete || Date.now() - cached.fetchedAt < 4_000)) return cached.runs
  const data = await rest(`repos/${REPO_SLUG}/commits/${sha}/check-runs?per_page=100`)
  const runs = data.check_runs.map((run) => ({
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    url: run.html_url,
    completedAt: run.completed_at
  }))
  checkRunCache.set(sha, { fetchedAt: Date.now(), complete: runs.every((run) => run.status === 'completed'), runs })
  return runs
}

// Every poll while the To review tab is open; otherwise just often enough to keep its count fresh.
export async function fetchReviewPrs(login, tabOpen = false) {
  const maxAge = tabOpen ? 0 : 60_000
  if (reviewCache.data && Date.now() - reviewCache.fetchedAt < maxAge) return reviewCache.data
  const base = `repo:${REPO_SLUG} is:pr is:open -author:${login}`
  const data = await graphql(REVIEW_QUERY, {
    requested: `${base} review-requested:${login}`,
    reviewed: `${base} reviewed-by:${login}`
  })
  const byNumber = new Map()
  for (const pr of [...data.requested.nodes, ...data.reviewed.nodes]) if (pr.number) byNumber.set(pr.number, pr)
  reviewCache = { fetchedAt: Date.now(), data: [...byNumber.values()] }
  return reviewCache.data
}

export async function fetchClosedPrs(login) {
  if (closedCache.data && Date.now() - closedCache.fetchedAt < 60_000) return closedCache.data
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10)
  const data = await graphql(CLOSED_QUERY, { closed: `repo:${REPO_SLUG} is:pr is:closed author:${login} closed:>=${since}` })
  closedCache = {
    fetchedAt: Date.now(),
    data: data.search.nodes.filter((pr) => pr.number).sort((a, b) => b.closedAt.localeCompare(a.closedAt))
  }
  return closedCache.data
}

export function invalidateClosed() {
  closedCache = {}
}

export function invalidatePr(number) {
  detailCache.delete(number)
}
