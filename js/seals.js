// Seals stamped on a scroll for each finished check, in place of a list of ticks.
// Checks get a fixed kanji seal. Reviewers get their GitHub avatar redrawn as a line drawing in seal ink,
// built once per avatar in the browser and kept for the page's life.

const SIZE = 400 // seal images are 400px square, drawn from a 200-unit design
// Seal inks: red for done, charcoal for "not yet" (assigned, failed, in conflict).
const INK = { red: [181, 57, 47], charcoal: [51, 48, 44] }

const KANJI = { ci: 'ci', conflicts: 'conflicts', threads: 'threads' }

// Seal images carry the deploy's version (this module is loaded as seals.js?v=...), so a redrawn seal
// isn't hidden behind the old one in the browser cache.
const VERSION = new URL(import.meta.url).searchParams.get('v') ?? ''
const seal = (name) => `seals/${name}.webp${VERSION ? `?v=${VERSION}` : ''}`

// The seal image for a check, or null when it has no seal. Every check always has one: red once it's
// done, charcoal while it isn't (failing, in conflict, running, open threads, untested, no reviewer).
const NOT_YET = { ci: 'ci-running', conflicts: 'checking', threads: 'threads-open', testing: 'untested', reviewer: 'frame-unassigned' }
export function checkSeal(item) {
  // Open threads are counted in kanji numerals: 一 to 十, then 多 (many).
  if (item.open) return seal(item.open > 10 ? 'threads-open-many' : `threads-open-${item.open}`)
  if (item.state === 'todo' || item.state === 'wait') {
    if (item.key === 'ci' && item.state === 'todo') return seal('ci-failed')
    if (item.key === 'conflicts' && item.state === 'todo') return seal('conflict')
    return NOT_YET[item.key] ? seal(NOT_YET[item.key]) : null
  }
  if (KANJI[item.key]) return seal(KANJI[item.key])
  if (item.key === 'testing') return item.state === 'na' || item.skipped ? seal('skipped') : seal('tested')
  return null
}

// role: 'assigned' | 'approved'. Returns an image URL now: the finished seal if built, else the empty frame,
// and calls onReady once the seal with the face is built.
const built = new Map()
const building = new Set()
export function reviewerSeal(person, role, onReady) {
  const key = `${role}:${person.avatar ?? person.login}`
  if (built.has(key)) return built.get(key)
  if (person.avatar && !building.has(key)) {
    building.add(key)
    buildReviewerSeal(person.avatar, role)
      .then((url) => {
        built.set(key, url)
        onReady()
      })
      .catch(() => built.set(key, seal(`frame-${role}`)))
  }
  return seal(`frame-${role}`)
}

function loadImage(src, cors) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    if (cors) img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = src
  })
}

async function buildReviewerSeal(avatarUrl, role) {
  const [avatar, frame, mask] = await Promise.all([
    loadImage(avatarUrl, true),
    loadImage(seal(`frame-${role}`)),
    loadImage(seal('ink-mask'))
  ])
  const lines = lineDrawing(avatar, role === 'assigned' ? INK.charcoal : INK.red)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SIZE
  const ctx = canvas.getContext('2d')
  const u = SIZE / 200
  // The face fills the circle up to the inner ring; the band in the frame covers the shoulders.
  ctx.save()
  ctx.beginPath()
  ctx.arc(100 * u, 100 * u, 84 * u, 0, Math.PI * 2)
  ctx.clip()
  const zoom = 226
  ctx.drawImage(lines, (100 - 0.5 * zoom) * u, (80 - 0.43 * zoom) * u, zoom * u, zoom * u)
  ctx.restore()
  // Wear the ink like the rest of the stamp, then lay the rings and band on top.
  ctx.globalCompositeOperation = 'destination-in'
  ctx.drawImage(mask, 0, 0, SIZE, SIZE)
  ctx.globalCompositeOperation = 'source-over'
  ctx.drawImage(frame, 0, 0, SIZE, SIZE)
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
  return URL.createObjectURL(blob)
}

// Photo -> ink drawing: outlines from a difference of Gaussians, plus solid ink where the photo is
// very dark (hair, glasses frames). Returns a canvas of ink on transparent.
const N = 480
function lineDrawing(img, color) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = N
  const ctx = canvas.getContext('2d')
  ctx.drawImage(img, 0, 0, N, N)
  const data = ctx.getImageData(0, 0, N, N)
  const gray = new Float32Array(N * N)
  for (let i = 0; i < gray.length; i++) gray[i] = (0.3 * data.data[i * 4] + 0.59 * data.data[i * 4 + 1] + 0.11 * data.data[i * 4 + 2]) / 255
  const sigma = 1.5
  const near = blur(gray, sigma)
  const far = blur(gray, sigma * 1.6)
  const ink = new Uint8Array(N * N)
  for (let i = 0; i < ink.length; i++) ink[i] = near[i] - far[i] < -0.006 || near[i] < 0.2 ? 1 : 0
  // Thicken strokes by a pixel so they survive the worn-ink texture.
  const grown = ink.slice()
  for (let y = 1; y < N - 1; y++) {
    for (let x = 1; x < N - 1; x++) {
      const i = y * N + x
      if (!ink[i] && (ink[i - 1] || ink[i + 1] || ink[i - N] || ink[i + N])) grown[i] = 1
    }
  }
  for (let i = 0; i < grown.length; i++) {
    data.data[i * 4] = color[0]
    data.data[i * 4 + 1] = color[1]
    data.data[i * 4 + 2] = color[2]
    data.data[i * 4 + 3] = grown[i] * 255
  }
  ctx.putImageData(data, 0, 0)
  return canvas
}

function blur(src, sigma) {
  const radius = Math.ceil(sigma * 3)
  const kernel = []
  let sum = 0
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma))
    kernel.push(v)
    sum += v
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum
  const across = new Float32Array(N * N)
  const out = new Float32Array(N * N)
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      let total = 0
      for (let k = -radius; k <= radius; k++) total += src[y * N + Math.min(N - 1, Math.max(0, x + k))] * kernel[k + radius]
      across[y * N + x] = total
    }
  }
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      let total = 0
      for (let k = -radius; k <= radius; k++) total += across[Math.min(N - 1, Math.max(0, y + k)) * N + x] * kernel[k + radius]
      out[y * N + x] = total
    }
  }
  return out
}
