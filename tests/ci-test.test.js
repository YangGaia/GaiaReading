'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { failingCases, counters, annotationLine, summaryMarkdown, decodeXml } = require('../scripts/ci-test.js');

const root = path.resolve('D:\\ci\\project');
const fixture = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testcase name="JsonStore 持久化读写" time="0.004" classname="test" file="D:\\ci\\project\\tests\\store.test.js"/>
  <testcase name="目录下没有样书" time="0.001" classname="test" file="D:\\ci\\project\\tests\\mobi.test.js">
    <skipped type="skipped" message="目录下没有 MOBI/AZW3 样书"/>
  </testcase>
  <testcase name="写失败用例" time="0.1" classname="test" file="D:\\ci\\project\\tests\\store.test.js" failure="expected 1 to be 2&#10;&#10;1 !== 2&#10;">
    <failure type="testCodeFailure" message="expected 1 to be 2&#10;&#10;1 !== 2">stack here
second line</failure>
  </testcase>
  <testsuite name="async parent" time="0.0002" disabled="0" errors="0" tests="1" failures="1" skipped="0">
    <testcase name="嵌套失败 &amp; 转义" time="0.00007" classname="test" file="D:\\ci\\project\\tests\\ai.test.js" failure="nested boom">
      <failure type="testCodeFailure" message="nested boom">stack</failure>
    </testcase>
  </testsuite>
  <!-- tests 5 -->
  <!-- suites 0 -->
  <!-- pass 1 -->
  <!-- fail 3 -->
  <!-- cancelled 0 -->
  <!-- skipped 1 -->
  <!-- todo 0 -->
</testsuites>`;

test('failingCases 只取出失败用例，包含子测试，忽略通过与跳过', () => {
  const cases = failingCases(fixture, root);
  assert.deepEqual(cases.map((item) => item.name), ['写失败用例', '嵌套失败 & 转义']);
  assert.equal(cases[0].file, 'tests/store.test.js', '文件路径应为相对路径并使用正斜杠');
  assert.equal(cases[1].file, 'tests/ai.test.js');
  assert.equal(cases[0].message, 'expected 1 to be 2\n\n1 !== 2\n');
  assert.equal(cases[0].type, 'testCodeFailure');
});

test('failingCases 在没有失败时返回空数组', () => {
  const clean = '<testsuites><testcase name="a" file="D:\\ci\\project\\tests\\a.test.js"/><testcase name="b" file="D:\\ci\\project\\tests\\a.test.js"><skipped/></testcase></testsuites>';
  assert.deepEqual(failingCases(clean, root), []);
});

test('counters 读取报告末尾的汇总注释', () => {
  assert.deepEqual(counters(fixture), { tests: 5, passed: 1, failed: 3, skipped: 1 });
  assert.deepEqual(counters('<testsuites></testsuites>'), { tests: 0, passed: 0, failed: 0, skipped: 0 });
});

test('decodeXml 解码数字、十六进制与命名实体', () => {
  assert.equal(decodeXml('&#65;&#x42;&quot;c&quot;&lt;d&gt;&amp;&#39;'), 'AB"c"<d>&\'');
});

test('annotationLine 生成单行 error 命令并转义百分号、逗号与冒号', () => {
  const line = annotationLine({ name: '用例, 含: 特殊字符', file: 'tests/a.test.js', message: '第一行 100%\n第二行\n\n后面段落', type: 'testCodeFailure' });
  assert.ok(line.startsWith('::error file=tests/a.test.js,title='));
  assert.ok(!line.includes('\n'), '注解必须单行');
  assert.ok(line.endsWith('第一行 100%25 第二行'), '首段内换行合并为空格，百分号转义，空行后的段落丢弃');
  assert.ok(line.includes('title=用例%2C 含%3A 特殊字符::'), '标题中的逗号与冒号需转义');
});

test('annotationLine 截断超长消息与标题', () => {
  const line = annotationLine({ name: 'n'.repeat(500), file: 'tests/a.test.js', message: 'm'.repeat(5000) });
  const message = line.slice(line.lastIndexOf('::') + 2);
  assert.equal(message.length, 600);
  assert.ok(line.includes('title=' + 'n'.repeat(200) + '::'));
});

test('summaryMarkdown 列出失败用例并转义竖线', () => {
  const failures = failingCases(fixture, root);
  const text = summaryMarkdown(counters(fixture), failures);
  assert.ok(text.startsWith('**单元测试**：1 通过，3 失败，1 跳过'));
  assert.ok(text.includes('| 嵌套失败 & 转义 | tests/ai.test.js | nested boom |'));
  assert.ok(text.includes('| 写失败用例 | tests/store.test.js | expected 1 to be 2 |'));
  assert.equal(summaryMarkdown({ passed: 3, failed: 0, skipped: 0 }, []), '**单元测试**：3 通过，0 失败，0 跳过\n');
  const pipe = summaryMarkdown({ passed: 0, failed: 1, skipped: 0 }, [{ name: 'a|b', file: 't.js', message: 'x|y', type: '' }]);
  assert.ok(pipe.includes('| a\\|b | t.js | x\\|y |'));
});
