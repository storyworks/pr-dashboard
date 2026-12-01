// What used to be the local server: builds the dashboard state and runs actions, all in the browser.
import { restWrite, REPO_SLUG } from './github.js'
import { fetchLight, fetchDetails, fetchStageRuns, fetchReviewPrs, fetchClosedPrs, invalidatePr } from './data.js'
import { evaluatePr, evaluateReviewPr, isBusy } from './evaluate.js'

const STORE_KEY = 'pr-dashboard:store'
const STAGE_LABEL = 'on stage'

// Manual overrides and which PRs got the automatic label. Kept in this browser only.
let store = { prs: {}, autoLabeled: {} }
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
        await restWrite('POST', `repos/${REPO_SLUG}/actions/runs/${Number(runId)}/rerun-failed-jobs`)
      }
      break
    case 'set-testing': {
      const entry = (store.prs[number] ??= {})
      if (body.value === 'tested') entry.tested = { sha: body.sha, at: new Date().toISOString() }
      else if (body.value === 'untested') delete entry.tested
      else if (body.value === 'needed' || body.value === 'notNeeded') entry.testing = body.value
      else if (body.value === 'auto') delete entry.testing
      saveStore()
      break
    }
    case 'set-target': {
      const entry = (store.prs[number] ??= {})
      if (body.value === 'preview' || body.value === 'stage') entry.target = body.value
      else delete entry.target
      saveStore()
      break
    }
    default:
      throw new Error(`Unknown action ${body.type}`)
  }
  invalidatePr(number)
  return getState(true)
}
