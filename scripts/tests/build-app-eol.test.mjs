import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeSrcAppSha256 } from '../build-app.mjs';

test('App source hash ignores line endings in both app files and shared dependencies, not content changes', t => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const tmp = fs.mkdtempSync(path.join(root, '.build-hash-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const src = path.join(tmp, 'src');
  const shared = path.join(tmp, 'dep.mjs');
  fs.mkdirSync(src);
  const app = path.join(src, 'main.js');
  const deps = [path.relative(root, shared).split(path.sep).join('/')];
  const readHash = () => computeSrcAppSha256(src, deps);
  const source = '/* 欄位 */\nexport default 42;\n';
  fs.writeFileSync(app, source);
  fs.writeFileSync(shared, source);
  const lf = readHash();
  for (const file of [app, shared]) {
    for (const eol of ['\r\n', '\r']) {
      fs.writeFileSync(file, source.replaceAll('\n', eol));
      assert.equal(readHash(), lf);
    }
    fs.writeFileSync(file, source);
  }
  fs.writeFileSync(shared, source.replace('42', '24'));
  assert.notEqual(readHash(), lf);
});
