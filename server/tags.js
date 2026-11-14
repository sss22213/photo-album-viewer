// Parse a Stable Diffusion (AUTOMATIC1111-style) "parameters" string into
// Danbooru-style tags plus a few useful metadata fields.
//
// A typical parameters string looks like:
//
//   masterpiece, 1girl, solo, long hair, (blue eyes:1.2), nao tomori \(charlotte\)
//   Negative prompt: lowres, bad anatomy, worst quality
//   Steps: 28, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 237837857,
//   Size: 1024x1024, Model hash: 67ab2fd8ec, Model: ponyDiffusionV6XL
//
// We split it into the positive prompt, the negative prompt, and the trailing
// settings line, then tokenize the prompts into clean tags.

function tokenize(prompt) {
  if (!prompt) return []
  // Drop LoRA / textual-inversion tokens like <lora:foo:0.8> entirely.
  let s = prompt.replace(/<[^>]*>/g, ' ')
  // a1111 "BREAK" keyword is a prompt-chunk separator, not a tag.
  s = s.replace(/\bBREAK\b/g, ',')

  const seen = new Set()
  const out = []
  for (const part of s.split(',')) {
    let tag = part
    // Protect escaped parens (used in character names: nao tomori \(charlotte\))
    tag = tag.replace(/\\\(/g, '\x01').replace(/\\\)/g, '\x02')
    // Remove emphasis grouping characters: ( ) [ ] { }
    tag = tag.replace(/[()\[\]{}]/g, ' ')
    // Restore the protected name parens.
    tag = tag.replace(/\x01/g, '(').replace(/\x02/g, ')')
    // Strip a trailing weight like ":1.3".
    tag = tag.replace(/:\s*[-+]?[0-9]*\.?[0-9]+\s*$/, '')
    // Drop any stray backslashes, collapse whitespace.
    tag = tag.replace(/\\/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
    if (!tag || tag.length > 100) continue
    if (seen.has(tag)) continue
    seen.add(tag)
    out.push(tag)
  }
  return out
}

function parseFields(line) {
  const fields = { model: null, sampler: null, seed: null, size: null }
  if (!line) return fields
  const grab = (re) => {
    const m = line.match(re)
    return m ? m[1].trim() : null
  }
  // `(?:^|,)\s*Model:` deliberately won't match "Model hash:".
  fields.model = grab(/(?:^|,)\s*Model:\s*([^,]+)/)
  fields.sampler = grab(/(?:^|,)\s*Sampler:\s*([^,]+)/i)
  fields.seed = grab(/(?:^|,)\s*Seed:\s*([^,]+)/i)
  fields.size = grab(/(?:^|,)\s*Size:\s*([^,]+)/i)
  return fields
}

export function parseSdParameters(text) {
  const empty = { tags: [], negativeTags: [], model: null, sampler: null, seed: null, size: null }
  if (!text || typeof text !== 'string') return empty

  const normalized = text.replace(/\r\n?/g, '\n')

  // The settings line begins at "Steps:" (a1111 always emits it first there).
  let promptBlock = normalized
  let settingsLine = ''
  const stepsMatch = normalized.match(/(^|\n)Steps:\s/)
  if (stepsMatch) {
    const idx = stepsMatch.index + stepsMatch[1].length
    promptBlock = normalized.slice(0, idx)
    settingsLine = normalized.slice(idx)
  }

  // Split prompt block into positive / negative.
  let positive = promptBlock
  let negative = ''
  const negMatch = promptBlock.match(/(^|\n)Negative prompt:[ \t]?/)
  if (negMatch) {
    positive = promptBlock.slice(0, negMatch.index)
    negative = promptBlock.slice(negMatch.index + negMatch[0].length)
  }

  return {
    tags: tokenize(positive),
    negativeTags: tokenize(negative),
    ...parseFields(settingsLine),
  }
}

export default parseSdParameters
