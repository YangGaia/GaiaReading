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
  assert.ok(display.includes('convertedEpubTarget(') && display.includes('displayEpubCfi(current, converted)'), '位置恢复经过 displayEpubCfi');
});

test('所有按 CFI 定位的显示都先校验，CFI 失效时退回章节开头而不是让 epub.js 队列卡死', () => {
  const resolves = bodyOf('epubCfiResolves');
  assert.ok(/try \{ parsed = new window\.ePub\.CFI\(cfi\); \} catch/.test(resolves), '解析失败视为不可定位');
  assert.ok(/try \{ new window\.ePub\.CFI\(cfi\)\.toRange\(doc\); return true; \} catch \(error\) \{ return false; \}/.test(resolves), '用目标文档试解析');
  const safe = bodyOf('displayEpubCfi');
  assert.ok(safe.includes('if (epubCfiResolves(current, cfi)) return current.rendition.display(cfi);'), '可定位才按 CFI 显示');
  assert.ok(safe.includes('return current.rendition.display(section ? section.href : undefined);'), '失效时退回章节 href');
  // 直接调用 rendition.display 的地方只剩下校验包装内部和按 href 显示。
  const direct = [...app.matchAll(/rendition\.display\(([^)]*)\)/g)].map((match) => match[1]);
  const allowed = ['cfi', 'section ? section.href : undefined', 'result.locator.href || undefined', 'href', 'best.href'];
  assert.deepEqual(direct.map((argument) => argument.trim()).filter((argument) => !allowed.includes(argument)), []);
  assert.ok(direct.includes('cfi') && bodyOf('displayEpubCfi').includes('rendition.display(cfi)'), '唯一按 CFI 直接显示的一处位于包装内部');
});

test('书内搜索跳转在章节已显示时直接在当前 DOM 上定位，不依赖 epub.js 队列再次解析 CFI', () => {
  const move = bodyOf('moveEpubToCfi');
  assert.ok(move.includes('view.locationOf(cfi)') && move.includes('manager.moveTo(location, view.width())'), '同步定位并滚动');
  assert.ok(move.includes('await displayEpubCfi(current, cfi);'), '无法直接定位时退回到校验后的显示');
  const search = bodyOf('activateBookSearchResult');
  assert.ok(search.includes('await moveEpubToCfi(c, cfi, content);'), '搜索结果跳转使用 moveEpubToCfi');
  assert.ok(!/await displayEpubCfi\(c, cfi\);/.test(search), '搜索结果跳转不再直接按 CFI 重新 display');
});
