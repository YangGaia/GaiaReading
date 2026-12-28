'use strict';

// CI 专用测试入口：正常输出 spec 结果，同时把失败用例写成 GitHub Actions 注解（::error），
// 这样不打开完整日志也能在提交页直接看到哪条用例失败、为什么失败。
// 本地开发仍用 npm test。

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_TARGETS = ['tests/*.test.js'];
const MAX_MESSAGE = 600;

function decodeXml(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 从 node --test 的 junit 报告里取出失败用例（含子测试），忽略通过与跳过的用例。 */
function failingCases(junitXml, root = ROOT) {
  const cases = [];
  const tag = /<testcase\b([^>]*?)(\/?)>/g;
  const decodeAttrs = (attrs) => (name) => {
    const found = new RegExp(`\\b${name}="([^"]*)"`, 's').exec(attrs);
    return found ? decodeXml(found[1]) : '';
  };
  let match;
  while ((match = tag.exec(junitXml))) {
    const attrs = match[1];
    if (!/\bfailure=/.test(attrs)) continue;
    const read = decodeAttrs(attrs);
    // 失败类型写在子元素 <failure type="..."> 上，需要看标签体。
    const bodyEnd = match[2] === '/' ? -1 : junitXml.indexOf('</testcase>', tag.lastIndex);
    const body = bodyEnd < 0 ? '' : junitXml.slice(tag.lastIndex, bodyEnd);
    const failureTag = /<failure\b([^>]*)>/.exec(body);
    const type = failureTag ? decodeAttrs(failureTag[1])('type') : '';
    const file = read('file');
    cases.push({
      name: read('name'),
      file: file ? path.relative(root, file).replace(/\\/g, '/') : read('classname'),
      message: read('failure'),
      type,
    });
  }
  return cases;
}

/** 读取 junit 报告末尾的汇总注释（<!-- tests N --> 等）；缺失时退回 0。 */
function counters(junitXml) {
  const read = (name) => {
    const found = new RegExp(`<!-- ${name} (\\d+) -->`).exec(junitXml);
    return found ? Number(found[1]) : 0;
  };
  return { tests: read('tests'), passed: read('pass'), failed: read('fail'), skipped: read('skipped') };
}

/** 把单条失败转成一行 GitHub 注解命令；消息只保留首段并截断。 */
function annotationLine(testCase) {
  const firstParagraph = testCase.message.split(/\r?\n\s*\r?\n/)[0];
  const message = firstParagraph.replace(/\s*\r?\n\s*/g, ' ').slice(0, MAX_MESSAGE);
  // 消息体只转义百分号与换行；file/title 位于属性列表，还需转义逗号和冒号。
  // 先转义百分号再替换其他字符，顺序反了会把 %2C 里的 % 再转成 %25。
  const escapeData = (value) => value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const property = (value) => escapeData(value).replace(/,/g, '%2C').replace(/:/g, '%3A');
  const file = property(testCase.file);
  const title = property(testCase.name.slice(0, 200));
  return `::error file=${file},title=${title}::${escapeData(message)}`;
}

function summaryMarkdown(counts, failures) {
  const lines = [`**单元测试**：${counts.passed} 通过，${counts.failed} 失败，${counts.skipped} 跳过`];
  if (!failures.length) return lines.join('\n') + '\n';
  lines.push('', '| 用例 | 文件 | 原因 |', '| --- | --- | --- |');
  for (const item of failures) {
    const reason = item.message.split(/\r?\n/)[0].replace(/\|/g, '\\|').slice(0, 300);
    lines.push(`| ${item.name.replace(/\|/g, '\\|')} | ${item.file} | ${reason || item.type} |`);
  }
  return lines.join('\n') + '\n';
}

if (require.main === module) {
  const junitPath = path.join(process.env.RUNNER_TEMP || os.tmpdir(), `gaia-junit-${process.pid}.xml`);
  const targets = process.argv.slice(2);
  const args = [
    '--test',
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=junit', `--test-reporter-destination=${junitPath}`,
    ...(targets.length ? targets : DEFAULT_TARGETS),
  ];
  const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  const status = result.status === null ? 1 : result.status;

  if (fs.existsSync(junitPath)) {
    const xml = fs.readFileSync(junitPath, 'utf8');
    const failures = failingCases(xml);
    for (const item of failures) console.log(annotationLine(item));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const counts = counters(xml);
      counts.failed = Math.max(counts.failed, failures.length);
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(counts, failures));
    }
    fs.rmSync(junitPath, { force: true });
  }
  process.exit(status || 0);
}

module.exports = { failingCases, counters, annotationLine, summaryMarkdown, decodeXml };
