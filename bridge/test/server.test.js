const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const directory = fsSync.mkdtempSync(path.join(os.tmpdir(), "feishu-bridge-regression-"));
const fake = path.join(directory, "codex");
fsSync.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (!args.includes('--json')) process.exit(42);
let input = '';
process.stdin.on('data', (data) => { input += data; });
process.stdin.on('end', () => {
 if (input.endsWith('bad-request')) {
  console.log(JSON.stringify({type:'turn.failed',error:{message:'Input exceeds test budget'}}));
  console.error('diagnostic details');
  process.exitCode = 1;
 } else {
  const answer = '桥接测试成功';
  fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], answer);
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:answer}}));
 }
});
`, { mode: 0o700 });
process.env.CODEX_BIN = fake;
process.env.CODEX_WORKDIR = directory;
const { runCodex, loadChatHistory, buildAgentPrompt, parseTimeoutMs } = require("../server");
const project = path.resolve(__dirname, "..");
const chatId = `regression-${crypto.randomUUID()}`;
const historyFile = path.join(project, 'data/conversations', crypto.createHash('sha256').update(chatId).digest('hex').slice(0,32) + '.json');
const messagePrefix = `regression-${crypto.randomUUID()}`;

test.after(async () => {
  await fs.rm(directory, { recursive: true, force: true });
  await fs.rm(historyFile, { force: true });
  for (const file of await fs.readdir(path.join(project, 'data'))) {
    if (file.includes(messagePrefix)) await fs.rm(path.join(project, 'data', file), { force: true });
  }
});

test("the bridge loads legacy history without injecting a million-character failure", async () => {
  await fs.mkdir(path.dirname(historyFile), { recursive: true });
  await fs.writeFile(historyFile, JSON.stringify([
    {role:'user',text:'之前的问题'},
    {role:'assistant',text:'Codex 执行失败：\n' + 'x'.repeat(1_122_076)}
  ]));
  const event = {chatId,messageId:messagePrefix,text:'当前的问题'};
  event.history = await loadChatHistory(event);
  const prompt = buildAgentPrompt(event,{agentName:'Codex',imagesAreCliAttachments:true});
  assert.ok(prompt.length < 9000);
  assert.ok(!prompt.includes('Codex 执行失败'));
  assert.ok(prompt.endsWith('当前的问题'));
});

test("the real bridge execution path uses JSON and returns the final answer", async () => {
  const result = await runCodex({chatId,messageId:messagePrefix + '-ok',text:'你好'});
  assert.deepEqual(result,{ok:true,output:'桥接测试成功'});
});

test("a failing process produces a short reason and private local diagnostics", async () => {
  const result = await runCodex({chatId,messageId:messagePrefix + '-error',text:'bad-request'});
  assert.equal(result.ok,false);
  assert.ok(result.output.startsWith('Input exceeds test budget\n诊断日志：'));
  assert.ok(result.output.length < 500);
  const files = (await fs.readdir(path.join(project,'data'))).filter((name) => name.includes(messagePrefix) && name.endsWith('.diagnostic.json'));
  assert.equal(files.length,1);
  const file = path.join(project,'data',files[0]);
  const diagnostic = JSON.parse(await fs.readFile(file,'utf8'));
  assert.equal(diagnostic.code,1);
  assert.equal(diagnostic.stderr,'diagnostic details\n');
  assert.equal((await fs.stat(file)).mode & 0o777,0o600);
});

test("parseTimeoutMs treats 0 as disabled and falls back on empty or invalid values", () => {
  assert.equal(parseTimeoutMs("0", 600000), 0);
  assert.equal(parseTimeoutMs(0, 600000), 0);
  assert.equal(parseTimeoutMs("1500", 600000), 1500);
  assert.equal(parseTimeoutMs("", 600000), 600000);
  assert.equal(parseTimeoutMs(undefined, 600000), 600000);
  assert.equal(parseTimeoutMs("-5", 600000), 600000);
  assert.equal(parseTimeoutMs("not-a-number", 600000), 600000);
});
