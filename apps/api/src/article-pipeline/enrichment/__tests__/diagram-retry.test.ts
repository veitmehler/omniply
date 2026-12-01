/**
 * A single diagram stylized again: only that figure's image changes in the stored article.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@omniply/shared', () => ({ prisma: {}, brandSettingsForUser: vi.fn(), uploadBufferWithKey: vi.fn(), downloadImageFromUrl: vi.fn() }))
vi.mock('../index', () => ({ buildDiagramRestyleConfig: vi.fn(), ensureSquare: vi.fn(), getCdnUrl: (k: string) => `https://cdn.example/${k}` }))
vi.mock('../diagram-ladder', () => ({ runRestyleLadder: vi.fn() }))
vi.mock('../diagram-logo', () => ({ overlayBrandLogo: vi.fn() }))

import { swapFigureImage } from '../diagram-retry'

const fig = (n: number, file: string, w: number, h: number) =>
  `<figure class="article-diagram">\n  <img src="https://cdn.example/a/${file}" alt="Diagram ${n}" aria-describedby="diagram-desc-s-${n}" loading="lazy" width="${w}" height="${h}" style="max-width:100%;height:auto" />\n  <figcaption id="diagram-desc-s-${n}">Caption ${n}</figcaption>\n</figure>`
const page = `<h2>One</h2>${fig(1, '1-stylized.png', 1024, 1024)}<p>Text.</p><h2>Two</h2>${fig(3, '3.svg', 273, 1175)}<p>More.</p>`

describe('swapFigureImage', () => {
  it('points the one figure at the new file and gives it that file\'s size', () => {
    const r = swapFigureImage(page, 'https://cdn.example/a/3.svg', 'https://cdn.example/a/3-stylized-rabc.png', 1024, 1024)
    expect(r.swapped).toBe(1)
    expect(r.html).toContain('<img src="https://cdn.example/a/3-stylized-rabc.png" alt="Diagram 3" aria-describedby="diagram-desc-s-3" loading="lazy" width="1024" height="1024" style="max-width:100%;height:auto" />')
    expect(r.html).not.toContain('3.svg')
  })
  it('leaves every other figure, caption and paragraph as it was', () => {
    const r = swapFigureImage(page, 'https://cdn.example/a/3.svg', 'https://cdn.example/a/3-stylized-rabc.png', 1024, 1024)
    expect(r.html).toContain(fig(1, '1-stylized.png', 1024, 1024))
    expect(r.html).toContain('<figcaption id="diagram-desc-s-3">Caption 3</figcaption>')
    expect(r.html.replace('3-stylized-rabc.png', '3.svg').replace('width="1024" height="1024" style="max-width:100%;height:auto" />\n  <figcaption id="diagram-desc-s-3">', 'width="273" height="1175" style="max-width:100%;height:auto" />\n  <figcaption id="diagram-desc-s-3">')).toBe(page)
  })
  it('changes nothing when the figure is not in the page', () => {
    const r = swapFigureImage(page, 'https://cdn.example/a/9.svg', 'https://cdn.example/a/9-stylized.png', 1024, 1024)
    expect(r.swapped).toBe(0)
    expect(r.html).toBe(page)
  })
  it('adds the size when the image had none', () => {
    const bare = '<figure class="article-diagram"><img src="https://cdn.example/a/2.svg" alt="x" loading="lazy" /></figure>'
    const r = swapFigureImage(bare, 'https://cdn.example/a/2.svg', 'https://cdn.example/a/2-s.png', 800, 800)
    expect(r.html).toMatch(/src="https:\/\/cdn\.example\/a\/2-s\.png"[^>]*width="800"[^>]*height="800"/)
  })
})
