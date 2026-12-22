// core.js と tools/server.js をつなげて gas/Code.gs を作る:  node tools/build.mjs
import { readFileSync, writeFileSync } from 'node:fs';
const at = p => new URL('../' + p, import.meta.url);
writeFileSync(at('gas/Code.gs'), readFileSync(at('tools/server.js'), 'utf8') +
  '\n/* ==== ここから下は core.js と同じ内容 ==== */\n\n' + readFileSync(at('core.js'), 'utf8'));
