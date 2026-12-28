'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');

function bodyOf(name) {
  const start = app.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '缺少 ' + name);
  const open = app.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < app.length; index += 1) {
    if (app[index] === '{') depth += 1;
    else if (app[index] === '}') { depth -= 1; if (depth === 0) return app.slice(start, index + 1); }
  }
  throw new Error(name + ' 未闭合');
}

test('EPUB CFI 与当前 DOM 对不上时保留原 CFI，不让 relocated 回调抛出未捕获异常', () => {
  const translate = bodyOf('translateContentCfi');
  assert.ok(translate.includes('try {') && translate.includes('} catch (error) {'), 'toRange 必须在 try 里');
  assert.ok(translate.indexOf('try {') < translate.indexOf('.toRange(fromRoot.ownerDocument)'), 'try 必须包住 toRange');
  assert.ok(/catch \(error\) \{[\s\S]*return cfi;/.test(translate), '失败时返回原 CFI');

  const contents = bodyOf('epubCfiContents');
  assert.ok(/try \{ parsed = new window\.ePub\.CFI\(cfi\); \} catch/.test(contents), '解析 CFI 失败应返回 null');
  assert.ok(contents.includes('contents.document && contents.document.body ? contents : null'), '只接受仍然活着的章节文档');

  const target = bodyOf('convertedEpubTarget');
  assert.ok(/try \{ originalRange = new window\.ePub\.CFI\(target\)\.toRange\(section\.document\); \}\s*catch \(error\) \{ return target; \}/.test(target), '定位目标无法还原时按原目标定位');
});

test('relocated 与位置恢复都经过带保护的 CFI 换算', () => {
  const progress = bodyOf('updateEpubReadingProgress');
  assert.ok(progress.includes('sourceEpubCfi('), '进度保存使用 sourceEpubCfi');
  const display = bodyOf('displayEpubPosition');
  assert.ok(display.includes('convertedEpubTarget(') && display.includes('current.rendition.display(converted)'), '位置恢复经过 convertedEpubTarget');
});
