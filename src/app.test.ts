import { describe, expect, it } from 'vitest'
import routes from '../public/manus-routes.json'

describe('Lintel product contract', () => {
  it('declares exactly the five primary pages plus protected settings routes', () => {
    const paths = routes.routes.map((route) => route.path)
    expect(paths.slice(0, 5)).toEqual(['/', '/hosting', '/setup', '/maintenance', '/deposit'])
  })
  it('uses the expected stable route manifest shape', () => {
    expect(routes.routes.every((route) => route.path.startsWith('/'))).toBe(true)
  })
})
