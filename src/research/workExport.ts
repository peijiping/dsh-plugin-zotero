import type { MatrixReport } from './matrix.js'
import { proofsOf, quotesOf, states, type Work, type WorkRow } from './work.js'
import { normalizeIndexedText } from '../zotero/indexedText.js'

/** 导出的摘录走出口归一化；存储与定位仍用原始索引。 */
const shown = (quote: string) => normalizeIndexedText(quote)

export function backupJson(work: Work, history?: unknown[]) {
  return history
    ? JSON.stringify({ schema: 2, work, history })
    : JSON.stringify({ schema: 1, work }, null, 2)
}

export function workText(work: Work, rows = work.rows, cols = work.fields.map((_, i) => i)) {
  return [
    work.name,
    ...rows.map((r) =>
      [
        r.paper.title + ' · ' + r.subject,
        ...cols.map((j) => {
          const c = r.cells[j]
          return (work.fields[j] +
            '（' +
            states[c.state] +
            '） ' +
            (c.value || c.reason) +
            proofsOf(c)
              .map((q) => '\n「' + shown(q.quote) + '」 ' + q.label)
              .join(''))
        }),
      ].join('\n\n'),
    ),
  ].join('\n\n')
}

export function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
export function noteHtml(work: Work) {
  return workText(work).split('\n').map(line => '<p>' + escapeHtml(line) + '</p>').join('')
}

function dataRows(work: Work, rows: WorkRow[], cols: number[], report?: MatrixReport) {
  const byId = new Map(report?.results.map((v) => [v.id, v]))
  return [
    [
      ...(report ? ['问题', '固定条件', '单位', '研究标识', '使用状态', '原因', '变化（百分点）'] : []),
      '行 ID',
      '文献键',
      '文献',
      '作者',
      '年份',
      '实验条件',
      ...cols.flatMap((j) => [work.fields[j], '状态', '出处', '摘录']),
    ],
    ...rows.map((r) => [
      ...(report
        ? [
            work.name,
            work.rule!.criteria,
            work.rule!.unit,
            byId.get(r.id)!.study,
            { ok: '可比较', wait: '待处理', out: '暂不纳入' }[byId.get(r.id)!.state],
            byId.get(r.id)!.reason,
            String(byId.get(r.id)!.delta ?? ''),
          ]
        : []),
      r.id,
      r.paper.key,
      r.paper.title,
      r.paper.creators,
      r.paper.year,
      r.subject,
      ...cols.flatMap((j) => {
        const c = r.cells[j]
        return [
          c.value || c.reason || '',
          states[c.state],
          proofsOf(c)
            .map((q) => q.label)
            .join('\n'),
          shown(quotesOf(c)),
        ]
      }),
    ]),
  ]
}
export function csv(work: Work, rows: WorkRow[], cols: number[], report?: MatrixReport) {
  return (
    '\ufeff' +
    dataRows(work, rows, cols, report)
      .map((row) =>
        row
          .map((v) => '"' + (/^[\s\uFEFF]*[=+@-]/u.test(v) ? "'" : '') + v.replaceAll('"', '""') + '"')
          .join(','),
      )
      .join('\r\n')
  )
}

// OOXML inline strings keep identifiers, percentages and untrusted formulas as text.
export function workbook(work: Work, rows: WorkRow[], cols: number[], report?: MatrixReport) {
  const sheets: [string, string[][]][] = [
    ['数据', dataRows(work, rows, cols, report)],
    ['字段说明', [['字段', '提取指令'], ...cols.map((j) => [work.fields[j], work.instruction])]],
    [
      '证据',
      [
        ['行 ID', '字段', '来源键', '版本', '位置', '摘录', '证据 ID', '证据版本'],
        ...rows.flatMap((r) =>
          cols.flatMap((j) => {
            return proofsOf(r.cells[j]).map((p) => [
              r.id,
              work.fields[j],
              p.key,
              p.revision,
              p.label,
              shown(p.quote),
              p.evidenceId ?? '',
              String(p.evidenceRev ?? ''),
            ])
          }),
        ),
      ],
    ],
    [
      '处理记录',
      [
        ['行 ID', '字段', 'AI 原值', '历史值', '历史状态'],
        ...rows.flatMap((r) =>
          cols.flatMap((j) =>
            (r.cells[j].history ?? []).map((v) => [
              r.id,
              work.fields[j],
              v.ai ?? '',
              v.value,
              states[v.state],
            ]),
          ),
        ),
      ],
    ],
  ]
  if (report)
    sheets.push([
      '比较记录',
      [
        ['生成时间', '版本', '范围', '状态', '比较结果', '个人判断', '未纳入'],
        ...report.records.map((r) => [
          new Date(r.created).toISOString(),
          String(r.rev),
          r.rows.join(', '),
          r.stale ?? '已保存',
          r.summary,
          r.note,
          r.skipped.join('\n'),
        ]),
      ],
    ])
  const ns = 'http://schemas.openxmlformats.org/',
    rel = ns + 'officeDocument/2006/relationships',
    book = ns + 'spreadsheetml/2006/main',
    mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.'
  const join = (f: (i: number, name: string) => string) => sheets.map(([n], i) => f(i + 1, n)).join(''),
    rels = (body: string) =>
      '<Relationships xmlns="' + ns + 'package/2006/relationships">' + body + '</Relationships>'
  const files: Record<string, string> = {
    '[Content_Types].xml':
      '<Types xmlns="' +
      ns +
      'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="' +
      mime +
      'sheet.main+xml"/>' +
      join(
        (i) =>
          '<Override PartName="/xl/worksheets/sheet' + i + '.xml" ContentType="' + mime + 'worksheet+xml"/>',
      ) +
      '</Types>',
    '_rels/.rels': rels(
      '<Relationship Id="rId1" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/>',
    ),
    'xl/workbook.xml':
      '<workbook xmlns="' +
      book +
      '" xmlns:r="' +
      rel +
      '"><sheets>' +
      join((i, n) => '<sheet name="' + n + '" sheetId="' + i + '" r:id="rId' + i + '"/>') +
      '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': rels(
      join(
        (i) =>
          '<Relationship Id="rId' +
          i +
          '" Type="' +
          rel +
          '/worksheet" Target="worksheets/sheet' +
          i +
          '.xml"/>',
      ),
    ),
  }
  sheets.forEach(
    ([, data], i) =>
      (files['xl/worksheets/sheet' + (i + 1) + '.xml'] =
        '<worksheet xmlns="' +
        book +
        '"><cols><col min="1" max="6" width="25" customWidth="1"/></cols><sheetData>' +
        data
          .map(
            (line) =>
              '<row>' +
              line
                .map(
                  (v) =>
                    '<c t="inlineStr"><is><t>' +
                    escapeHtml(v).replace(/[\x00-\x08\x0b-\x1f]/g, '') +
                    '</t></is></c>',
                )
                .join('') +
              '</row>',
          )
          .join('') +
        '</sheetData></worksheet>'),
  )
  // ZIP store mode, one local header plus one central directory entry per file.
  const enc = new TextEncoder()
  const u = (n: number) => [n & 255, (n >> 8) & 255],
    w = (n: number) => [...u(n), ...u(n >>> 16)]
  const parts: BlobPart[] = [],
    dir: number[] = []
  let offset = 0
  for (const [path, xml] of Object.entries(files)) {
    const name = enc.encode(path),
      data = enc.encode(xml)
    let crc = -1
    for (const c of data) {
      crc ^= c
      for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    const core = [
      20,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      33,
      0,
      ...w(~crc),
      ...w(data.length),
      ...w(data.length),
      ...u(name.length),
      0,
      0,
    ]
    dir.push(80, 75, 1, 2, 20, 0, ...core, ...Array(10).fill(0), ...w(offset), ...name)
    const header = new Uint8Array([80, 75, 3, 4, ...core, ...name])
    parts.push(header, data)
    offset += header.length + data.length
  }
  const n = Object.keys(files).length
  return new Blob([
    ...parts,
    new Uint8Array([
      ...dir,
      80,
      75,
      5,
      6,
      0,
      0,
      0,
      0,
      ...u(n),
      ...u(n),
      ...w(dir.length),
      ...w(offset),
      0,
      0,
    ]),
  ])
}
