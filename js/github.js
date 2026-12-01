// GitHub API calls straight from the browser, using a token kept in this browser's localStorage.
export const OWNER = 'JesusFilm'
export const REPO = 'core'
export const REPO_SLUG = `${OWNER}/${REPO}`

const TOKEN_KEY = 'pr-dashboard:token'
const API = 'https://api.github.com'

export class AuthError extends Error {}

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Storage blocked (private window): the token only lasts for this page load.
  }
  memoryToken = token
}

let memoryToken = null

// Latest allowance GitHub reported, per kind of request (graphql, core, ...).
const rateLimits = {}
export function getRateLimits() {
  return rateLimits
}

async function request(method, path, body) {
  const token = memoryToken ?? getToken()
  if (!token) throw new AuthError('No GitHub token')
  const res = await fetch(path.startsWith('http') ? path : `${API}/${path}`, {
    method,
    // GitHub marks REST responses cacheable for 60s; the dashboard always wants the live answer.
    cache: 'no-store',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  })
  const resource = res.headers.get('x-ratelimit-resource')
  if (resource) {
    rateLimits[resource] = { remaining: Number(res.headers.get('x-ratelimit-remaining')), limit: Number(res.headers.get('x-ratelimit-limit')) }
  }
  if (res.status === 401) throw new AuthError('GitHub rejected the token')
  const text = await res.text()
  const data = text ? JSON.parse(text) : null
  if (!res.ok) throw new Error(`${method} ${path}: ${data?.message ?? res.status}`)
  return data
}

export async function graphql(query, variables = {}) {
  const out = await request('POST', 'graphql', { query, variables })
  if (out.errors?.length) throw new Error(out.errors.map((e) => e.message).join('; '))
  return out.data
}

export function rest(path) {
  return request('GET', path)
}

export function restWrite(method, path, body) {
  return request(method, path, body)
}
