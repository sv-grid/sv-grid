/**
 * CSV / formula injection. A cell a spreadsheet would read as a formula has to
 * come out of every CSV the grid writes as text, and nothing else may change:
 * a negative amount that turned into text would break every export of money.
 */
import { describe, expect, it } from 'vitest'
import { escapeFormulaCell } from './csv-injection'
import { serializeDelimited } from './export-format'
import { chartSpecToCsv } from './chart-export'

describe('escapeFormulaCell', () => {
  it.each([
    ['=HYPERLINK("http://x","click")', `'=HYPERLINK("http://x","click")`],
    ['=1+1', "'=1+1"],
    ['@SUM(A1:A9)', "'@SUM(A1:A9)"],
    ["+cmd|' /C calc'!A0", "'+cmd|' /C calc'!A0"],
    ["-2+3+cmd|' /C calc'!A0", "'-2+3+cmd|' /C calc'!A0"],
    ['\t=1+1', "'\t=1+1"],
    ['\r=1+1', "'\r=1+1"],
    ['\n=1+1', "'\n=1+1"],
    ['-', "'-"],
    ['- not a number', "'- not a number"],
  ])('neutralises %j', (input, out) => {
    expect(escapeFormulaCell(input)).toBe(out)
  })

  it.each(['-5', '+5', '-12.50', '-1,234.50', '-$12', '-$ 1,234', '+4.5 %', '-12,5 €', '-1e5', 'plain', '', '5-3', 'a=b'])(
    'leaves %j alone',
    (input) => {
      expect(escapeFormulaCell(input)).toBe(input)
    },
  )
})

describe('a long run of one character does not slow the guard down', () => {
  // Cubic before 3.0.72: 4,000 spaces took about 19 s. Linear takes about 1 ms.
  const run = 20_000
  it.each([
    ['spaces after the number', '-1' + ' '.repeat(run) + 'x'],
    ['line breaks after the number', '-1' + '\n'.repeat(run) + 'x'],
    ['no-break spaces after the number', '-1' + '\u00a0'.repeat(run) + 'x'],
    ['spaces after the sign', '-' + ' '.repeat(run) + 'x'],
    ['spaces around a currency sign', '-' + ' '.repeat(run) + '$' + ' '.repeat(run) + 'x'],
    ['spaces after an exponent', '-1e5' + ' '.repeat(run) + 'x'],
    ['spaces around a percent sign', '-1' + ' '.repeat(run) + '%' + ' '.repeat(run) + 'x'],
    ['digits', '-' + '1'.repeat(run) + 'x'],
  ])('%s', (_, input) => {
    const start = performance.now()
    expect(escapeFormulaCell(input)).toBe("'" + input)
    expect(performance.now() - start).toBeLessThan(500)
  })

  it.each(['- $ 12', '-1e5 %', '-4.5 % €', '-1 234,50 €', '-12 '])('still leaves %j alone', (input) => {
    expect(escapeFormulaCell(input)).toBe(input)
  })
})

describe('serializeDelimited', () => {
  const rows = [
    { name: 'Name', note: 'Note', amount: 'Amount' },
    { name: '=1+1', note: '@evil', amount: -5 },
    { name: 'Ada', note: '-12.50', amount: 3 },
  ]
  const fields = ['name', 'note', 'amount']

  it('escapes formula-like text by default, and not numbers', async () => {
    const csv = await serializeDelimited(rows, fields, { csv: { bom: false } })
    expect(csv.split('\r\n')).toEqual(['Name,Note,Amount', "'=1+1,'@evil,-5", 'Ada,-12.50,3'])
  })

  it('writes the text as given with escapeFormulas: false', async () => {
    const csv = await serializeDelimited(rows, fields, { csv: { bom: false, escapeFormulas: false } })
    expect(csv.split('\r\n')[1]).toBe('=1+1,@evil,-5')
  })

  it('escapes before quoting, so a quoted payload is still neutralised', async () => {
    const csv = await serializeDelimited([{ a: '=HYPERLINK("x","y")' }], ['a'], { csv: { bom: false } })
    expect(csv).toBe(`"'=HYPERLINK(""x"",""y"")"`)
  })
})

describe('chart CSV', () => {
  it('escapes a category label that would run as a formula', () => {
    const csv = chartSpecToCsv({
      type: 'bar',
      categories: ['=1+1', 'ok'],
      series: [{ label: '@x', values: [1, -2] }],
    } as never)
    expect(csv).toContain("'=1+1")
    expect(csv).toContain("'@x")
    expect(csv).toContain('-2')
    expect(csv).not.toMatch(/(^|,)=1\+1/m)
  })
})
