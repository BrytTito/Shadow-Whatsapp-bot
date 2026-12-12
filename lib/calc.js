// Safe arithmetic for `.calc`: a small recursive-descent parser. No eval(), no Function().
// Supports + - * / % ^, parentheses, decimals and unary minus.

export function calc(input) {
  const src = String(input ?? '').replace(/[\s,]/g, '')
  if (!src) throw new Error('Give me something to calculate.')
  if (src.length > 200) throw new Error('That expression is too long.')

  let i = 0
  const peek = () => src[i]
  const fail = (what) => { throw new Error(`${what} (at position ${i + 1}).`) }

  function expression() {
    let v = term()
    while (peek() === '+' || peek() === '-') {
      const op = src[i++]
      const r = term()
      v = op === '+' ? v + r : v - r
    }
    return v
  }

  function term() {
    let v = factor()
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = src[i++]
      const r = factor()
      if ((op === '/' || op === '%') && r === 0) throw new Error("Can't divide by zero.")
      v = op === '*' ? v * r : op === '/' ? v / r : v % r
    }
    return v
  }

  function factor() {
    if (peek() === '(') {
      i++
      const v = expression()
      if (peek() !== ')') fail('Missing a closing )')
      i++
      return v
    }
    if (peek() === '-') { i++; return -factor() }
    if (peek() === '+') { i++; return factor() }
    return power()
  }

  function power() {
    const base = number()
    if (peek() === '^') { i++; return Math.pow(base, factor()) }
    return base
  }

  function number() {
    const start = i
    while (i < src.length && /[0-9.]/.test(src[i])) i++
    if (start === i) fail('I expected a number')
    const raw = src.slice(start, i)
    if ((raw.match(/\./g) || []).length > 1) fail(`"${raw}" is not a number`)
    const v = Number(raw)
    if (!Number.isFinite(v)) fail(`"${raw}" is not a number`)
    return v
  }

  const value = expression()
  if (i < src.length) fail(`I don't understand "${src.slice(i)}"`)
  if (!Number.isFinite(value)) throw new Error('That result is too big.')
  return value
}

// trim floating point noise: 0.30000000000000004 -> 0.3
export const pretty = (n) => String(Number(n.toPrecision(12)))
