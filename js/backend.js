// What used to be the local server: builds the dashboard state and runs actions, all in the browser.
import { graphql, rest, restWrite, REPO_SLUG } from './github.js'
import { fetchLight, fetchDetails, fetchStageRuns, fetchReviewPrs, fetchClosedPrs, invalidateClosed, invalidatePr } from './data.js'
import { evaluatePr, evaluateReviewPr, isBusy } from './evaluate.js'

const STORE_KEY = 'pr-dashboard:store'
const STAGE_LABEL = 'on stage'

// Which PRs got the automatic label, and when you queued each PR from here. Kept in this browser only.
let store = { prs: {}, autoLabeled: {}, queuedHere: {} }
try {
  const saved = localStorage.getItem(STORE_KEY)
  if (saved) store = { ...store, ...JSON.parse(saved) }
} catch {
  // Storage blocked or corrupt: start empty.
}

function saveStore() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store))
  } catch {
    // Storage blocked: overrides last until the page is closed.
  }
}

let login = null
let lastState = null
let lastBuiltAt = 0
let inFlight = null
let lastOpen = new Set()

async function autoLabel(number) {
  if (store.autoLabeled[number]) return false
  await restWrite('POST', `repos/${REPO_SLUG}/issues/${number}/labels`, { labels: [STAGE_LABEL] })
  store.autoLabeled[number] = new Date().toISOString()
  saveStore()
  invalidatePr(number)
  return true
}

async function buildState({ reviewTabOpen = false } = {}) {
  const light = await fetchLight(login ?? '@me')
  login = light.login
  // A PR just left the open list: fetch Recently closed now, so the page knows straight away if it merged.
  const openNow = new Set(light.prs.map((pr) => pr.number))
  if ([...lastOpen].some((number) => !openNow.has(number))) invalidateClosed()
  lastOpen = openNow
  const details = await fetchDetails(light.prs, isBusy)
  const ctx = {
    login,
    store,
    stageSha: light.stageSha,
    getStageRuns: () => fetchStageRuns(light.stageSha),
    autoLabel
  }
  const [mine, reviewPrs, closed] = await Promise.all([
    Promise.all(details.map((pr) => evaluatePr(pr, ctx))),
    fetchReviewPrs(login, reviewTabOpen),
    fetchClosedPrs(login)
  ])
  mine.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const review = reviewPrs
    .map((pr) => evaluateReviewPr(pr, login))
    .sort((a, b) => a.rank - b.rank || b.createdAt.localeCompare(a.createdAt))
  return { login, fetchedAt: new Date().toISOString(), mine, review, closed }
}

export async function getState(force = false, options = {}) {
  if (!force && lastState && Date.now() - lastBuiltAt < 1000) return lastState
  if (!inFlight) {
    inFlight = buildState(options)
      .then((state) => {
        lastState = state
        lastBuiltAt = Date.now()
        return state
      })
      .finally(() => {
        inFlight = null
      })
  }
  return inFlight
}

export async function runAction(body) {
  const number = Number(body.number)
  const issue = `repos/${REPO_SLUG}/issues/${number}`
  switch (body.type) {
    case 'add-stage-label':
      await restWrite('POST', `${issue}/labels`, { labels: [STAGE_LABEL] })
      break
    case 'assign-me':
      await restWrite('POST', `${issue}/assignees`, { assignees: [login] })
      break
    case 'request-review': {
      const reviewers = (body.reviewers ?? []).filter((reviewer) => /^[A-Za-z0-9-]+$/.test(reviewer))
      if (!reviewers.length) throw new Error('No reviewer given')
      await restWrite('POST', `repos/${REPO_SLUG}/pulls/${number}/requested_reviewers`, { reviewers })
      break
    }
    case 'rerun':
      for (const runId of body.runIds ?? []) {
        // The card can lag behind GitHub; ask first, so a run that's still going gets a plain answer.
        const run = await rest(`repos/${REPO_SLUG}/actions/runs/${Number(runId)}`)
        if (run.status !== 'completed') throw new Error(`“${run.name}” is still running. Re-run it once it finishes.`)
        await restWrite('POST', `repos/${REPO_SLUG}/actions/runs/${Number(runId)}/rerun-failed-jobs`)
      }
      break
    case 'merge': {
      // main merges through GitHub's merge queue. Pinning the commit refuses it if the branch moved since.
      const sha = String(body.sha ?? '')
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('No commit to merge')
      await graphql(
        'mutation($id: ID!, $sha: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) { mergeQueueEntry { position } } }',
        { id: String(body.prId), sha }
      )
      // Only a drop after this click is reported on the card.
      store.queuedHere = { ...store.queuedHere, [number]: new Date().toISOString() }
      saveStore()
      break
    }
    case 'dequeue': {
      await graphql('mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { clientMutationId } }', { id: String(body.prId) })
      const { [number]: _, ...rest } = store.queuedHere
      store.queuedHere = rest
      saveStore()
      break
    }
    case 'skip-testing': {
      // Posts the skip as a PR comment, so deleting that comment on GitHub undoes it.
      const sha = String(body.sha ?? '').slice(0, 7)
      if (!/^[0-9a-f]{7}$/.test(sha)) throw new Error('No commit to skip at')
      await restWrite('POST', `${issue}/comments`, {
        body: `<!-- pr-dashboard:tested sha=${sha} skip -->\n⏭️ **Manual testing not needed** at ${sha}.`
      })
      break
    }
    default:
      throw new Error(`Unknown action ${body.type}`)
  }
  invalidatePr(number)
  return getState(true)
}
