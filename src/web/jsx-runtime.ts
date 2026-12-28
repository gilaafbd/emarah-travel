// React's own JSX functions, with every fixed text on screen passed through the language dictionary first.
import * as R from 'react/jsx-runtime'
import { isBengali, tr } from './i18n.ts'

const ATTRS = ['placeholder', 'aria-label', 'title', 'alt']
function words(type: any, p: any) {
  if (!isBengali() || p.translate === 'no') return p // translate="no" marks what people typed themselves on printed papers
  let q = p
  const put = (k: string, v: unknown) => { if (v !== p[k]) { if (q === p) q = { ...p }; q[k] = v } }
  // a component hands its own fixed texts on to real elements; only links from the router library need them here
  for (const k of typeof type === 'string' ? ATTRS : ['aria-label']) if (typeof p[k] === 'string') put(k, tr(p[k]))
  const c = p.children
  if (typeof c === 'string') put('children', tr(c))
  else if (Array.isArray(c) && c.some(x => typeof x === 'string')) put('children', c.map(x => (typeof x === 'string' ? tr(x) : x)))
  return q
}
export const Fragment = R.Fragment
export const jsx: typeof R.jsx = (type: any, props: any, key?: any) => R.jsx(type, words(type, props), key)
export const jsxs: typeof R.jsxs = (type: any, props: any, key?: any) => R.jsxs(type, words(type, props), key)
export const jsxDEV = (type: any, props: any, key?: any) => (Array.isArray(props?.children) ? R.jsxs : R.jsx)(type, words(type, props), key)
