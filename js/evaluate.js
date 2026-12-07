// Turns one PR's GitHub data into a dashboard card: a checklist of items,
// each either your move ("todo"), someone else's ("wait"), finished ("done") or not applicable ("na").
import { compare, fetchCheckRuns, queueProgress } from './data.js'

// A test comment's marker; " skip" means the comment said testing wasn't needed at that commit.
export const TEST_MARKER = /<!--\s*pr-dashboard:tested sha=([0-9a-f]{7,40})(\s+skip)?\s*-->/
const STAGE_LABEL = 'on stage'
const STAGE_BOT = 'stage-branch-merger'

const STAGE_URLS = {
  'journeys-admin': 'https://admin-stage.nextstep.is',
  journeys: 'https://your-stage.nextstep.is',
  arclight: 'https://core-stage.arclight.org',
  nexus: 'https://nexus-stage.jesusfilm.org'
}
const DEFAULT_STAGE_URL = STAGE_URLS['journeys-admin']
// The apps worth clicking through when testing by hand.
const TEST_APPS = ['journeys-admin', 'journeys']
// Where a PR is in the merge queue, in words.
const QUEUE_STATES = {
  QUEUED: 'In merge queue',
  AWAITING_CHECKS: 'Awaiting merge checks',
  MERGEABLE: 'Pass, merging soon',
  UNMERGEABLE: 'Failed, leaving queue',
  LOCKED: 'Merging now'
}
// Your usual reviewer gets a one-click request; anyone else is picked on the PR itself.
const USUAL_REVIEWER = { login: 'csiyang', name: 'Siyang' }
const requestReviewActions = (pr) => [
  { type: 'request-review', label: USUAL_REVIEWER.name, reviewers: [USUAL_REVIEWER.login] },
  { type: 'open-pr', label: 'Other ↗', url: pr.url }
]

const IGNORED_CHECKS = /^(CodeRabbit|license\/cla|Infracost|collect-event)$/
const WARNING_CHECKS = /^codecov\//
const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED', 'ERROR'])
const FLAKY_CHECKS = /^(test \(|build$|Deploy Preview|deploy-status$|Playwright E2E|affected$)/

// Files whose changes mean someone should click through the app again.
export function needsTestingFile(path) {
  if (!/^(apps|apis|libs)\//.test(path)) return false
  if (/^apps\/[^/]+-e2e\//.test(path)) return false
  return !/(\.spec\.|\.test\.|\.stories\.|__snapshots__\/|\/__mocks__\/|\.md$)/.test(path)
}

function projectsFromFiles(paths) {
  const projects = new Set()
  for (const path of paths) {
    const match = path.match(/^(apps|apis)\/([^/]+)\//)
    if (match && !match[2].endsWith('-e2e')) projects.add(match[2])
  }
  return [...projects]
}

function shortSha(sha) {
  return sha.slice(0, 7)
}

// ---------- CI ----------

function latestChecks(contexts) {
  const byName = new Map()
  for (const node of contexts) {
    const isCheckRun = node.__typename === 'CheckRun'
    const check = isCheckRun
      ? {
          name: node.name,
          running: node.status !== 'COMPLETED',
          conclusion: node.conclusion,
          url: node.detailsUrl,
          at: node.startedAt ?? '',
          runId: node.checkSuite?.workflowRun?.databaseId ?? null,
          workflow: node.checkSuite?.workflowRun?.workflow?.name ?? ''
        }
      : {
          name: node.context,
          running: node.state === 'PENDING' || node.state === 'EXPECTED',
          conclusion: node.state === 'SUCCESS' ? 'SUCCESS' : node.state,
          url: node.targetUrl,
          at: node.createdAt ?? '',
          runId: null,
          workflow: ''
        }
    const existing = byName.get(check.name)
    // A re-run that's only queued has no start time yet, but it still replaces the finished run it repeats.
    const newer = !existing || (check.running && !existing.running) || (check.running === existing.running && check.at > existing.at)
    if (newer) byName.set(check.name, check)
  }
  return [...byName.values()]
}

function dangerHint(pr) {
  const reasons = []
  const actions = []
  if (pr.assignees.nodes.length === 0) {
    reasons.push('no assignee')
    actions.push({ type: 'assign-me', label: 'Assign me' })
  }
  if (pr.reviewRequests.nodes.length === 0 && pr.latestOpinionatedReviews.nodes.length === 0) {
    reasons.push('no reviewer requested')
    actions.push(...requestReviewActions(pr))
  }
  if (reasons.length === 0) return { hint: 'Check the PR title matches `type(scope): subject`', actions }
  return { hint: `Danger: ${reasons.join(', ')}. It re-runs by itself once fixed.`, actions }
}

function checkHint(check, pr) {
  if (check.name === 'danger' || check.name === 'Danger') return { ...dangerHint(pr), flaky: false }
  if (check.conclusion === 'CANCELLED') return { hint: 'Cancelled — re-run it', actions: [], flaky: true }
  if (check.name === 'lint-work') {
    return { hint: 'Run `pnpm lint:changed --fix`, then `pnpm exec nx affected --target=type-check --base=origin/main`', actions: [], flaky: false }
  }
  if (check.name === 'graphql-schema-check') {
    return { hint: 'Run `nx generate-graphql <api>` and `nx generate-graphql api-gateway`, then commit', actions: [], flaky: false }
  }
  if (check.name === 'prisma-migration-check') {
    return { hint: 'Add a Prisma migration, or add the `skip-migration-check` label and re-run', actions: [], flaky: false }
  }
  if (check.name.startsWith('test (')) {
    return { hint: 'Usually flaky — re-run. Locally: `pnpm exec nx test <project>`', actions: [], flaky: true }
  }
  if (FLAKY_CHECKS.test(check.name)) return { hint: 'Usually infra/flaky — re-run', actions: [], flaky: true }
  return { hint: 'Open the log', actions: [], flaky: false }
}

function evaluateChecks(pr, checks) {
  const visible = checks.filter((check) => !IGNORED_CHECKS.test(check.name))
  const lintWorkCancelled = visible.some((check) => check.name === 'lint-work' && check.conclusion === 'CANCELLED')
  const failing = []
  const warnings = []
  const running = []
  // Danger reports twice: the "danger" job and a "Danger" status it posts when done. While the job is
  // re-running, the status still holds the old verdict, so it's left out until the job posts a new one.
  const dangerRerunning = visible.some((check) => check.name === 'danger' && check.running)
  let total = 0
  for (const check of visible) {
    if (dangerRerunning && check.name === 'Danger') continue
    total++
    if (check.running) {
      running.push(check)
      continue
    }
    if (!FAILED_CONCLUSIONS.has(check.conclusion)) continue
    if (WARNING_CHECKS.test(check.name)) {
      warnings.push({ name: check.name, url: check.url, hint: 'Coverage below target — not required to merge' })
      continue
    }
    // A cancelled lint-work only means a newer push superseded the run; `lint` then fails as a wrapper.
    if (check.name === 'lint-work' && check.conclusion === 'CANCELLED') continue
    if (check.name === 'lint' && lintWorkCancelled) continue
    failing.push({ name: check.name, url: check.url, runId: check.runId, ...checkHint(check, pr) })
  }
  return { failing, warnings, running, total }
}

// ---------- previews ----------

function evaluatePreviews(pr, checks) {
  const previews = []
  for (const check of checks) {
    const match = check.name.match(/^Deploy Preview \(([^,]+), \d+\/merge/)
    if (!match) continue
    const app = match[1]
    // Only journeys and journeys-admin get tested by hand; other apps' previews don't matter here.
    if (!TEST_APPS.includes(app)) continue
    let state = 'ready'
    if (check.running) state = 'deploying'
    else if (check.conclusion !== 'SUCCESS') state = 'failed'
    previews.push({ app, state, url: `https://${app}-${pr.number}-jesusfilm.vercel.app`, logUrl: check.url, runId: check.runId })
  }
  const appDeployChecks = checks.filter((check) => /deploy/i.test(check.workflow) || /^Deploy (Preview|Production)$/.test(check.name))
  const appDeployRunning = appDeployChecks.some((check) => check.running)
  const previewSkipped = checks.some((check) => check.name === 'Deploy Preview' && check.conclusion === 'SKIPPED')
  const determined = previews.length > 0 || (previewSkipped && !appDeployRunning) || (appDeployChecks.length > 0 && !appDeployRunning)
  return { previews, determined }
}

// ---------- stage ----------

async function evaluateStageDeploy(pr, ctx, projects) {
  const runs = await ctx.getStageRuns()
  const shas = [...new Set(runs.map((run) => run.sha))].slice(0, 12)
  const containment = await Promise.all(shas.map(async (sha) => ({ sha, result: await compare(sha, pr.headRefOid) })))
  const containing = new Set(containment.filter(({ result }) => ['behind', 'identical'].includes(result.status)).map(({ sha }) => sha))
  if (containing.size === 0) return { state: 'queued' }

  const relevantRuns = runs.filter((run) => containing.has(run.sha))
  const runningRun = relevantRuns.find((run) => run.status !== 'completed')
  if (runningRun) return { state: 'deploying', url: runningRun.url }

  // Newest containing commit first: its deploy jobs are what's live now.
  const orderedShas = shas.filter((sha) => containing.has(sha)).slice(0, 4)
  for (const sha of orderedShas) {
    const checkRuns = await fetchCheckRuns(sha)
    const deployRuns = checkRuns.filter((run) =>
      projects.some((project) => new RegExp(`^(Deploy (Preview|Production) \\(${project}, stage|${project} / build-and-deploy)`).test(run.name))
    )
    const failed = deployRuns.find((run) => run.status === 'completed' && !['success', 'skipped'].includes(run.conclusion))
    if (failed) return { state: 'failed', url: failed.url }
    if (deployRuns.some((run) => run.conclusion === 'success')) return { state: 'deployed' }
  }
  const failedRun = relevantRuns.find((run) => run.conclusion === 'failure')
  if (failedRun && projects.length === 0) return { state: 'failed', url: failedRun.url }
  return { state: 'deployed' }
}

function stageLinks(projects) {
  const links = TEST_APPS.filter((app) => projects.includes(app)).map((app) => ({ label: app, url: STAGE_URLS[app] }))
  if (links.length === 0) links.push({ label: 'journeys-admin', url: DEFAULT_STAGE_URL })
  return links
}

function latestStageLabelAt(pr) {
  const events = pr.timelineItems.nodes.filter((event) => event.label?.name === STAGE_LABEL)
  return events.length ? events[events.length - 1].createdAt : null
}

async function evaluateStage(pr, ctx, projects, autoLabelAllowed) {
  const hasLabel = pr.labels.nodes.some((label) => label.name === STAGE_LABEL)
  if (!hasLabel) {
    if (autoLabelAllowed && (await ctx.autoLabel(pr.number))) {
      return { state: 'wait', label: 'Added “on stage” — waiting for the stage merge bot', auto: true }
    }
    return { state: 'todo', tag: 'grey', label: 'Add “on stage” label to test on stage', actions: [{ type: 'add-stage-label', label: 'Add on stage' }] }
  }

  const inStage = ctx.stageSha ? await compare(ctx.stageSha, pr.headRefOid) : { status: 'unknown' }
  if (!['behind', 'identical'].includes(inStage.status)) {
    const labelAt = latestStageLabelAt(pr) ?? ''
    const botComments = pr.comments.nodes.filter((comment) => comment.author?.login === STAGE_BOT && comment.createdAt >= labelAt)
    const lastBot = botComments[botComments.length - 1]
    if (lastBot && /conflict/i.test(lastBot.body)) {
      return { state: 'todo', tag: 'red', label: 'Fix stage merge conflict (merge into stage by hand)', short: 'Fix stage conflict', link: lastBot.url }
    }
    return { state: 'wait', label: 'Waiting for the bot to merge into stage' }
  }

  const deploy = await evaluateStageDeploy(pr, ctx, projects)
  if (deploy.state === 'queued') return { state: 'wait', label: 'In stage — deploy not started yet' }
  if (deploy.state === 'deploying') return { state: 'wait', label: 'Stage deploying', link: deploy.url }
  if (deploy.state === 'failed') return { state: 'todo', tag: 'red', label: 'Stage deploy failed', link: deploy.url }
  return { state: 'todo', tag: 'blue', label: 'Test on stage', links: stageLinks(projects), ready: true }
}

// ---------- manual testing ----------

export function extractTestingSteps(body) {
  if (!body) return ''
  const sections = body.split(/\n(?=#{1,4} )/)
  const wanted = sections.filter((section) => {
    const heading = section.match(/^#{1,4} (.*)/)?.[1] ?? ''
    if (/coderabbit/i.test(heading)) return false
    return /manual|\bqa\b|walkthrough|how to test|test plan|testing|verif/i.test(heading)
  })
  return wanted
    .map((section) =>
      section
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/^.*Generated with \[Claude Code\].*$/gm, '')
        .trim()
    )
    .join('\n\n')
    .trim()
}

function testHistory(pr, login) {
  return pr.comments.nodes
    .filter((comment) => comment.author?.login === login && TEST_MARKER.test(comment.body))
    .map((comment) => {
      const [, sha, skip] = comment.body.match(TEST_MARKER)
      const firstLine =
        comment.body
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line && !TEST_MARKER.test(line)) ?? ''
      // Where it was tested: the markdown links in the comment's first line.
      const where = [...firstLine.matchAll(/\[([^\]]+)\]\((https:[^)\s]+)\)/g)].map(([, label, url]) => ({ label, url }))
      return { sha: shortSha(sha), fullSha: sha, url: comment.url, createdAt: comment.createdAt, skipped: Boolean(skip), where }
    })
    .reverse()
}

// Only PR comments count: deleting the comment on GitHub clears the tick.
async function evaluateTested(pr, history) {
  const latest = history[0] && { sha: history[0].fullSha, skipped: history[0].skipped }
  if (!latest) return { tested: false }
  if (pr.headRefOid.startsWith(latest.sha)) return { tested: true, sha: shortSha(latest.sha), skipped: latest.skipped }

  // Only count files this PR itself changes, so merging main into the branch doesn't reset the tick.
  const prFiles = new Set(pr.files.nodes.map((file) => file.path))
  const since = await compare(latest.sha, pr.headRefOid)
  const changed = since.files.filter((path) => prFiles.has(path) && needsTestingFile(path))
  if (since.status !== 'unknown' && changed.length === 0) {
    return { tested: true, sha: shortSha(latest.sha), skipped: latest.skipped, carried: true }
  }
  return { tested: false }
}

function buildCommentDraft(pr, steps, where) {
  const sha = shortSha(pr.headRefOid)
  const stepLines = steps
    ? steps
        .split('\n')
        .filter((line) => !/^#{1,4} /.test(line))
        .map((line) => line.replace(/^\s*(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, '- [x] '))
        .join('\n')
        .trim()
    : '- [x] <what you checked>'
  const whereText = where ? `[${where.label}](${where.url})` : 'preview'
  return [
    `<!-- pr-dashboard:tested sha=${sha} -->`,
    `✅ **Manually tested** on ${whereText} at ${sha} — working as expected.`,
    '',
    '**What I checked**',
    stepLines,
    '',
    '<!-- drop screenshots / video below -->',
    ''
  ].join('\n')
}

// ---------- reviews ----------

function evaluateReview(pr, login) {
  const requested = pr.reviewRequests.nodes.map((node) => node.requestedReviewer?.login ?? node.requestedReviewer?.name).filter(Boolean)
  const reviews = pr.latestOpinionatedReviews.nodes
  const items = reviewStatus(pr, requested, reviews)
  // Unresolved threads split by who spoke last: someone else (your move) or you (waiting on them).
  const unresolved = pr.reviewThreads.nodes.filter((thread) => !thread.isResolved)
  const lastComment = (thread) => thread.last.nodes[0]
  const threadLinks = (threads) =>
    threads.map((thread, index) => ({ label: String(index + 1), url: lastComment(thread)?.url ?? `${pr.url}/files` }))
  // One line per thread for the expanded row: who to answer (or who you're waiting on) and what it's about.
  const threadLines = (threads, from) =>
    threads.map((thread, index) => {
      const comment = from(thread)
      return {
        label: String(index + 1),
        author: comment?.author?.login ?? 'someone',
        summary: summarise(comment?.body) || summarise(thread.first.nodes[0]?.body),
        url: lastComment(thread)?.url ?? `${pr.url}/files`
      }
    })
  const toReply = unresolved.filter((thread) => lastComment(thread)?.author?.login !== login)
  const waiting = unresolved.filter((thread) => lastComment(thread)?.author?.login === login)
  const plural = (n) => (n === 1 ? '' : 's')
  // Changes asked for in a review's body, on the commit that's still the head: no fix has been pushed yet.
  const changeReviews = reviews.filter((review) => review.state === 'CHANGES_REQUESTED')
  const unaddressed = changeReviews.filter((review) => review.commit?.oid && review.commit.oid === pr.headRefOid && !requested.includes(review.author.login))
  const feedbackOpen = unresolved.length + unaddressed.length
  // Changes were requested and not re-requested yet. While feedback still needs your answer,
  // that is the to-do; once none does, the to-do is asking for review again.
  const reRequest = items.findIndex((item) => item.key === 'approval' && item.state === 'todo')
  if (reRequest !== -1 && (toReply.length || unaddressed.length)) items.splice(reRequest, 1)
  if ((pr.reviewThreads.nodes.length || changeReviews.length) && !feedbackOpen) {
    items.push({ key: 'threads', state: 'done', label: 'All feedback resolved' })
  }
  // Threads waiting on you and review bodies asking for changes are one list: feedback to act on.
  const reviewLines = unaddressed.map((review) => ({ author: review.author.login, summary: reviewSummary(review.body), url: review.url }))
  const toActOn = [...reviewLines, ...threadLines(toReply, lastComment)].map((line, index) => ({ ...line, label: String(index + 1) }))
  if (toActOn.length) {
    items.push({
      key: 'threads',
      state: 'todo',
      label: `Respond to ${toActOn.length} piece${plural(toActOn.length)} of feedback`,
      short: 'Respond to feedback',
      open: feedbackOpen,
      links: toActOn.map((line) => ({ label: line.label, url: line.url })),
      threads: toActOn
    })
  }
  if (waiting.length) {
    items.push({
      key: 'threads-waiting',
      state: 'wait',
      label: `Waiting on a reply in ${waiting.length} thread${plural(waiting.length)}`,
      // Carries the open-threads seal only when no thread is waiting on you.
      open: toActOn.length ? undefined : feedbackOpen,
      links: threadLinks(waiting),
      threads: threadLines(waiting, (thread) => thread.first.nodes[0])
    })
  }
  return items
}

// What a review asking for changes is about. Review bots end each section with a tally like
// "Spec: 1 existing Low finding; worst issue: failed retry feedback disappears", which names it best.
function reviewSummary(body = '') {
  const worst = [...(body ?? '').matchAll(/^\s*[\w ]+:\s*(\d+)[^;\n]*findings?;\s*worst issue:\s*(.+?)\.?\s*$/gim)]
    .find((match) => Number(match[1]) > 0)?.[2]
  if (worst) return worst.charAt(0).toUpperCase() + worst.slice(1)
  return summarise(body)
}

// First sentence of a comment, with markdown, HTML, code and bot boilerplate stripped.
export function summarise(body = '') {
  const text = (body ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<details>[\s\S]*?<\/details>/gi, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<[^>]+>/g, '')
  const line = text
    .split('\n')
    .map((raw) => raw.trim())
    .filter((raw) => raw && !raw.startsWith('>') && !raw.startsWith('|'))
    // Bot severity tags like "Minor · Correctness" or "_⚠️ Potential issue_ | _Major_".
    .filter((raw) => !/ · /.test(raw) && !/^_[^_]+_(\s*\|\s*_[^_]+_)*$/.test(raw))
    .map((raw) => raw.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#]+/g, '').replace(/^[-+] /, '').trim())
    .find((clean) => clean.length > 2)
  if (!line) return ''
  // Reviewer prefixes like "Medium: [Spec]" or "Nit: Style —" say how serious, not what about.
  const topic = line
    .replace(/^(critical|high|medium|low|minor|major|nit|nitpick|blocker|suggestion|question)\b\s*[:\-—–]?\s*/i, '')
    .replace(/^(\[[^\]]+\]|[A-Za-z]+ [—–-])\s*/, '')
  const rest = topic || line
  const first = rest.match(/^.*?[.!?]["”’')]*(?=\s|$)/)?.[0] ?? rest
  // Telegraphic: "This fixes the hostname" → "Fixes hostname". Leaves `code` and quotes alone.
  const terse = first
    .replace(/^(this|it|that) (?=[a-z]+s\b)/i, '')
    .split(/(“[^”]*”|"[^"]*"|`[^`]*`)/)
    .map((part, index) => (index % 2 ? part : part.replace(/(^|[\s(])(the|a|an) (?=[A-Za-z])/gi, '$1')))
    .join('')
  const sentence = terse.charAt(0).toUpperCase() + terse.slice(1)
  return sentence.length > 160 ? `${sentence.slice(0, 157).trimEnd()}…` : sentence
}

function reviewStatus(pr, requested, reviews) {
  const items = []

  if (requested.length === 0 && reviews.length === 0) {
    items.push({ key: 'reviewer', state: 'todo', tag: 'grey', label: 'Request a reviewer', actions: requestReviewActions(pr) })
    items.push({ key: 'approval', state: 'wait', label: 'Approval (needs a reviewer first)' })
    return items
  }
  const reviewerNames = [...new Set([...requested, ...reviews.map((review) => review.author?.login)])].filter(Boolean)
  // Avatars for the reviewer seals; teams have none and get a plain seal.
  // and the first word of their GitHub name, shown when hovering over their seal.
  const users = new Map()
  for (const node of pr.reviewRequests.nodes) if (node.requestedReviewer?.login) users.set(node.requestedReviewer.login, node.requestedReviewer)
  for (const review of reviews) if (review.author?.login) users.set(review.author.login, review.author)
  const people = (logins) =>
    logins.map((login) => ({ login, avatar: users.get(login)?.avatarUrl ?? null, name: users.get(login)?.name?.trim().split(/\s+/)[0] || login }))
  // First names in a sentence: "Siyang", "Siyang and Tataihono", "A, B and C".
  const names = (logins) => {
    const list = people(logins).map((person) => person.name)
    return list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0] ?? 'your reviewer'
  }
  items.push({ key: 'reviewer', state: 'done', label: `Reviewer: ${reviewerNames.join(', ')}`, people: people(reviewerNames) })

  const approvers = reviews.filter((review) => review.state === 'APPROVED').map((review) => review.author.login)
  if (pr.reviewDecision === 'APPROVED' || (!pr.reviewDecision && approvers.length > 0)) {
    items.push({ key: 'approval', state: 'done', label: `Approved by ${approvers.join(', ') || 'reviewer'}`, people: people(approvers) })
    return items
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    const changers = reviews.filter((review) => review.state === 'CHANGES_REQUESTED').map((review) => review.author.login)
    const allReRequested = changers.every((login) => requested.includes(login))
    if (allReRequested) {
      items.push({ key: 'approval', state: 'wait', label: `Waiting for ${names(changers)} to approve` })
    } else {
      items.push({
        key: 'approval',
        state: 'todo',
        tag: 'purple',
        label: `Re-request review from ${changers.join(', ')}`,
        short: 'Re-request review',
        actions: [{ type: 'request-review', label: 'Re-request review', reviewers: changers }]
      })
    }
    return items
  }
  items.push({ key: 'approval', state: 'wait', label: `Waiting for ${names(requested.length ? requested : reviewerNames)} to approve` })
  return items
}

// ---------- the card ----------

export async function evaluatePr(pr, ctx) {
  const commit = pr.commits.nodes[0]?.commit
  const checks = latestChecks(commit?.statusCheckRollup?.contexts?.nodes ?? [])
  const items = []

  if (pr.isDraft) items.push({ key: 'draft', state: 'todo', tag: 'grey', label: 'Mark ready for review', link: pr.url })

  const ci = evaluateChecks(pr, checks)
  const busyRuns = new Set(checks.filter((check) => check.running && check.runId).map((check) => check.runId))
  if (ci.failing.length) {
    // GitHub refuses to re-run a workflow run while any of its jobs are still going, so offer it only once the run is done.
    const flakyRuns = [...new Set(ci.failing.filter((check) => check.flaky && check.runId).map((check) => check.runId))]
    const rerunIds = flakyRuns.filter((runId) => !busyRuns.has(runId))
    const waitToRerun = flakyRuns.length > rerunIds.length ? ' — re-run once the rest of its run finishes' : ''
    // Danger fails a PR with no assignee; say so on the row and offer the fix there, not only in the expanded list.
    const dangerWantsAssignee = ci.failing.some((check) => /^danger$/i.test(check.name)) && pr.assignees.nodes.length === 0
    const actions = rerunIds.length ? [{ type: 'rerun', label: 'Re-run failed', runIds: rerunIds }] : []
    items.push({
      key: 'ci',
      state: 'todo',
      tag: 'red',
      label: `Fix CI: ${ci.failing.map((check) => check.name).join(', ')}${waitToRerun}`,
      short: 'Fix CI',
      failing: ci.failing,
      actions,
      sub: dangerWantsAssignee ? { text: 'No one assigned', actions: [{ type: 'assign-me', label: 'Assign me' }] } : null
    })
  } else if (ci.running.length) {
    items.push({ key: 'ci', state: 'wait', label: `CI running (${ci.total - ci.running.length}/${ci.total} checks)` })
  } else {
    items.push({ key: 'ci', state: 'done', label: 'CI green' })
  }

  if (pr.mergeable === 'CONFLICTING') items.push({ key: 'conflicts', state: 'todo', tag: 'red', label: 'Resolve conflicts with main', short: 'Resolve conflicts' })
  else if (pr.mergeable === 'UNKNOWN') items.push({ key: 'conflicts', state: 'wait', label: 'Checking for conflicts' })
  else items.push({ key: 'conflicts', state: 'done', label: 'No conflicts with main' })

  items.push(...evaluateReview(pr, ctx.login))

  // Manual testing
  const relevantFiles = pr.files.nodes.map((file) => file.path).filter(needsTestingFile)
  const inferredNeeded = relevantFiles.length > 0 || pr.files.totalCount > 100
  const needed = inferredNeeded
  const history = testHistory(pr, ctx.login)
  const tested = await evaluateTested(pr, history)
  const { previews, determined } = evaluatePreviews(pr, checks)
  const projects = projectsFromFiles(pr.files.nodes.map((file) => file.path))
  const target = previews.length ? 'preview' : determined ? 'stage' : null
  let testLinks = previews
    .filter((preview) => preview.state === 'ready')
    .sort((a, b) => TEST_APPS.indexOf(a.app) - TEST_APPS.indexOf(b.app))
    .map((preview) => ({ label: preview.app, url: preview.url }))
  // Previews run against stage data, so a journeys-only preview still needs stage admin to set up a journey to test with.
  // It goes last: the first link is where the tested comment says you tested.
  if (testLinks.length && !testLinks.some((link) => link.label === 'journeys-admin')) {
    testLinks.push({ label: 'journeys-admin (stage)', url: STAGE_URLS['journeys-admin'] })
  }
  let autoLabeled = Boolean(ctx.store.autoLabeled[pr.number])

  if (!needed) {
    items.push({ key: 'testing', state: 'na', label: 'No manual testing needed (no app code changed)' })
  } else if (tested.tested) {
    const what = tested.skipped ? 'Manual testing not needed' : 'Manually tested'
    items.push({ key: 'testing', state: 'done', skipped: tested.skipped, label: `${what} at ${tested.sha}${tested.carried ? ' (no app changes since)' : ''}` })
  } else {
    if (target === 'preview') {
      const ready = previews.filter((preview) => preview.state === 'ready')
      const deploying = previews.filter((preview) => preview.state === 'deploying')
      const failed = previews.filter((preview) => preview.state === 'failed')
      if (ready.length) items.push({ key: 'testing', state: 'todo', tag: 'blue', label: 'Test on preview', links: testLinks, ready: true })
      else if (deploying.length) items.push({ key: 'testing', state: 'wait', label: 'Preview deploying', link: deploying[0].logUrl })
      else if (failed.length) {
        items.push({
          key: 'testing',
          state: 'todo',
          tag: 'red',
          label: 'Preview deploy failed',
          link: failed[0].logUrl,
          actions: failed[0].runId && !busyRuns.has(failed[0].runId) ? [{ type: 'rerun', label: 'Re-run failed', runIds: [failed[0].runId] }] : []
        })
      } else items.push({ key: 'testing', state: 'wait', label: 'Waiting for preview deploy' })
    } else if (target === 'stage') {
      const stage = await evaluateStage(pr, ctx, projects, !pr.isDraft)
      if (stage.auto) autoLabeled = true
      if (stage.links) testLinks = stage.links
      items.push({ key: 'testing', ...stage })
    } else {
      items.push({ key: 'testing', state: 'wait', label: 'Setting up test environments' })
    }
  }

  const blocking = items.filter((item) => item.state === 'todo' || item.state === 'wait')
  const readyToMerge = blocking.length === 0 && !pr.isDraft
  const queued = pr.mergeQueueEntry
  // Shown whenever it's queued, even if it was queued straight from GitHub with steps still open here.
  if (queued) {
    items.push({ key: 'queue', state: 'wait', label: `${QUEUE_STATES[queued.state] ?? 'In merge queue'}${queued.position ? ` (position ${queued.position})` : ''}`, link: `${pr.url.replace(/\/pull\/\d+$/, '')}/queue/main`, linkLabel: true, actions: [{ type: 'dequeue', label: 'Undo', prId: pr.id }], progress: queueProgress(queued) })
  } else {
    // Only once every check is stamped, so it doesn't pile onto a card that still has work on it.
    const pulled = readyToMerge ? await pulledFromQueue(pr, commit, ctx) : null
    if (pulled) items.push(pulled)
    if (readyToMerge) items.push({ key: 'merge', state: 'todo', tag: 'green', label: pulled ? 'Merge again' : 'Merge it', link: pr.url })
  }

  const moves = items.filter((item) => item.state === 'todo')
  const waits = items.filter((item) => item.state === 'wait')
  let colour = 'wait'
  if (readyToMerge) colour = 'merge'
  else if (moves.length) colour = 'go'

  const headline = moves.length
    ? `${moves.length} to do: ${moves.map((item) => item.short ?? item.label.split(' — ')[0]).join(' · ')}`
    : `Waiting: ${waits.map((item) => item.label).join(' · ')}`

  const steps = extractTestingSteps(pr.body)
  const where = testLinks[0] ?? null
  if (target === 'stage' && !testLinks.length) testLinks = stageLinks(projects)

  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    headSha: shortSha(pr.headRefOid),
    fullHeadSha: pr.headRefOid,
    prId: pr.id,
    isDraft: pr.isDraft,
    colour,
    readyToMerge,
    moves: moves.length,
    headline: readyToMerge ? 'Ready to merge 🎉' : headline,
    items,
    warnings: ci.warnings,
    testing: {
      needed,
      inferredNeeded,
      target,
      tested: tested.tested,
      steps,
      links: testLinks,
      history,
      commentDraft: buildCommentDraft(pr, steps, where)
    },
    autoLabeled
  }
}

// The queue drops a PR when its checks fail against the latest main (or it conflicts). GitHub only notes
// that on the timeline, so it's shown until the PR is queued again or gets a new commit.
// Only drops after you queued it with this dashboard's Merge button count; leaving the queue yourself doesn't.
const QUEUE_BOT = 'github-merge-queue'
async function pulledFromQueue(pr, commit, { login, store }) {
  const event = pr.queueEvents?.nodes?.at(-1)
  if (event?.__typename !== 'RemovedFromMergeQueueEvent') return null
  const clickedAt = store?.queuedHere?.[pr.number]
  if (!clickedAt || event.createdAt < clickedAt) return null
  if (commit?.committedDate && commit.committedDate > event.createdAt) return null
  const by = event.actor?.login
  if (by === login) return null
  const reason = event.reason ?? ''
  const item = { key: 'queue', state: 'todo', tag: 'red', short: 'Pulled from the merge queue' }
  if (by && by !== QUEUE_BOT) return { ...item, label: `${by} removed it from the merge queue` }
  if (reason === 'merge_conflict') return { ...item, label: 'Pulled from the merge queue — conflicts with main' }
  if (reason !== 'failed_checks' || !event.beforeCommit?.oid) {
    return { ...item, label: `Pulled from the merge queue${reason ? ` (${reason.replace(/_/g, ' ')})` : ''}` }
  }
  // The checks ran on the queue's own test commit, not the PR's head.
  const runs = await fetchCheckRuns(event.beforeCommit.oid)
  const failed = runs.filter((run) => run.status === 'completed' && !['success', 'skipped', 'neutral'].includes(run.conclusion))
  return {
    ...item,
    label: `Pulled from the merge queue — ${failed.length ? `${failed.map((run) => run.name).join(', ')} failed` : 'checks failed'}`,
    link: failed[0]?.url
  }
}

export function isBusy(pr) {
  const state = pr.commits.nodes[0]?.commit?.statusCheckRollup?.state
  return state === 'PENDING' || state === 'EXPECTED'
}

export function evaluateReviewPr(pr, login) {
  const requested = pr.reviewRequests.nodes.some((node) => node.requestedReviewer?.login === login)
  const mine = pr.latestOpinionatedReviews.nodes.filter((review) => review.author?.login === login)
  const myReview = mine[mine.length - 1]
  const lastCommitAt = pr.commits.nodes[0]?.commit?.committedDate ?? ''
  let status = 'You commented'
  let rank = 3
  if (requested) {
    status = 'Needs your review'
    rank = 0
  } else if (myReview && lastCommitAt > myReview.submittedAt) {
    status = 'New commits since your review'
    rank = 1
  } else if (myReview?.state === 'APPROVED') {
    status = 'You approved'
    rank = 4
  } else if (myReview?.state === 'CHANGES_REQUESTED') {
    status = 'Waiting on author'
    rank = 2
  }
  const previewLinks = new Set()
  for (const comment of pr.comments.nodes) {
    if (!/add-pr-comment:/.test(comment.body)) continue
    for (const url of comment.body.match(/https:\/\/[a-z0-9-]+-\d+-jesusfilm\.vercel\.app/g) ?? []) previewLinks.add(url)
  }
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author?.login,
    isDraft: pr.isDraft,
    createdAt: pr.createdAt,
    status,
    rank,
    links: [...previewLinks]
      .map((url) => ({ label: url.replace('https://', '').replace(/-\d+-jesusfilm\.vercel\.app$/, ''), url }))
      .filter((link) => TEST_APPS.includes(link.label))
  }
}
