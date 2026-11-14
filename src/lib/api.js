// Shared API base + URL helpers used by the new views.
export const API_BASE = import.meta.env.VITE_API_URL || ''

const enc = encodeURIComponent

export function thumbUrl(album, filename) {
  return `${API_BASE}/api/albums/thumb?album=${enc(album)}&filename=${enc(filename)}`
}

export function imgUrl(album, filename) {
  return `${API_BASE}/api/albums/img?album=${enc(album)}&filename=${enc(filename)}`
}

export function imageMetaUrl(album, filename) {
  return `${API_BASE}/api/image/meta?album=${enc(album)}&file=${enc(filename)}`
}

// Build a query string from search/timeline params:
// {include, exclude, any, text, model, dateFrom, dateTo, fav, sort, page, pageSize}.
export function searchQuery(params = {}) {
  const q = new URLSearchParams()
  for (const key of ['include', 'exclude', 'any']) {
    const v = params[key]
    if (Array.isArray(v) && v.length) q.set(key, v.join(','))
  }
  for (const key of ['text', 'model', 'dateFrom', 'dateTo']) {
    if (params[key]) q.set(key, params[key])
  }
  if (params.fav) q.set('fav', '1')
  if (params.sort) q.set('sort', params.sort)
  if (params.page) q.set('page', String(params.page))
  if (params.pageSize) q.set('pageSize', String(params.pageSize))
  return q.toString()
}
