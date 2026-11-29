'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describeDroppedBooks } = require('../src/shared/book-files');
const { keepBookWithRecords } = require('../src/shared/book-import');

test('拖入列表保留文件次序，去除重复路径并跳过目录和不支持的文件', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-drop-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const txt = path.join(dir, '纸上 来信.TXT');
  const epub = path.join(dir, '第二本.epub');
  const folder = path.join(dir, '目录.epub');
  const image = path.join(dir, '封面.png');
  for (const file of [txt, epub, image]) fs.writeFileSync(file, '');
  fs.mkdirSync(folder);
  const formatOf = (file) => ['.txt', '.epub'].includes(path.extname(file).toLowerCase()) && path.extname(file).slice(1).toLowerCase();
  const result = await describeDroppedBooks([txt, image, txt, folder, '', epub, path.join(dir, '缺失.txt')], formatOf);
  assert.equal(result.skipped, 4);
  assert.deepEqual(result.books, [
    { path: txt, format: 'txt', filename: '纸上 来信.TXT', title: '纸上 来信' },
    { path: epub, format: 'epub', filename: '第二本.epub', title: '第二本' },
  ]);
});

test('加入书架的快照与阅读记录一起生成，并保留其他书或旧数据', () => {
  const book = { path: 'C:/Books/open.txt', title: '雾港来信', format: 'txt' };
  const other = { path: 'C:/Books/other.epub' };
  const data = { library: [other], annotations: { [book.path]: [{ id: 'old' }], [other.path]: [{ id: 'keep' }] }, prefs: { theme: 'eye' } };
  const snapshot = structuredClone(data);
  const progress = { page: 3, percent: 40 };
  const bookmarks = [{ loc: 'page:3' }];
  const saved = keepBookWithRecords(data, book, { progress, bookmarks, annotations: null });
  assert.deepEqual(saved.library, [other, book]);
  assert.deepEqual(saved.progress, { [book.path]: progress });
  assert.deepEqual(saved.bookmarks, { [book.path]: bookmarks });
  assert.deepEqual(saved.annotations, { [other.path]: [{ id: 'keep' }] });
  assert.deepEqual(saved.prefs, data.prefs);
  assert.deepEqual(data, snapshot);
  assert.throws(() => keepBookWithRecords(saved, { ...book, path: 'c:\\books\\OPEN.txt' }, {}), /已经在书架/);
});
