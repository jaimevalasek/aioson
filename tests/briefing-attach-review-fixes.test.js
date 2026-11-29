'use strict';

/**
 * briefing:attach and the screens check — the defects the second review
 * reproduced: a junction in the destination carried the copy out of the
 * project; Windows device names (con, aux, nul, com1…) were kept as they
 * came and made `git add` abort for the whole project; a briefing saying
 * that NO screen was attached was read as "screens were attached".
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { attachFiles, chatScreensMentioned } = require('../src/lib/briefing-attach');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function project() {
  const dir = tmp('aioson-attach-fix-');
  write(path.join(dir, '.aioson', 'context', 'project.context.md'), '---\nproject_name: "Acme"\n---\n');
  return dir;
}

test('a junction or link in the destination never carries the copy out of the project', () => {
  const dir = project();
  const elsewhere = tmp('aioson-attach-fix-elsewhere-');
  const source = tmp('aioson-attach-fix-src-');
  write(path.join(source, 'tela.png'), 'png-bytes');
  fs.symlinkSync(elsewhere, path.join(dir, 'plans'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = attachFiles(dir, 'checkout', [path.join(source, 'tela.png')]);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'destination_outside_project');
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing was created in the folder the link points to');
});

test('a deeper link (plans/{slug}/attached) is refused too, and a plain folder still works', () => {
  const dir = project();
  const elsewhere = tmp('aioson-attach-fix-elsewhere-');
  const source = tmp('aioson-attach-fix-src-');
  write(path.join(source, 'tela.png'), 'png-bytes');
  fs.mkdirSync(path.join(dir, 'plans', 'checkout'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(dir, 'plans', 'checkout', 'attached'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(attachFiles(dir, 'checkout', [path.join(source, 'tela.png')]).reason, 'destination_outside_project');
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  const ok = attachFiles(dir, 'pedidos', [path.join(source, 'tela.png')]);
  assert.equal(ok.ok, true);
  assert.equal(ok.attached[0].to, 'plans/pedidos/attached/tela.png');
});

test('Windows device names are renamed, in any case and with any extension', () => {
  const dir = project();
  const source = tmp('aioson-attach-fix-src-');
  const names = ['con.png', 'NUL.png', 'aux.jpg', 'COM1.png', 'prn.pdf', 'lpt9.txt', 'Con.tar.png', 'conin$.png'];
  names.forEach((name, i) => write(path.join(source, name), `bytes-${i}`));
  const result = attachFiles(dir, 'telas', names.map((n) => path.join(source, n)));
  assert.equal(result.ok, true);
  assert.equal(result.attached.length, names.length, JSON.stringify(result.skipped));
  const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;
  for (const a of result.attached) {
    const base = a.to.split('/').pop();
    assert.ok(!reserved.test(base.split('.')[0]), `${base} is a device name`);
  }
  assert.ok(result.attached.some((a) => a.to.endsWith('/con-file.png')), result.attached.map((a) => a.to).join());
  assert.ok(!result.attached.some((a) => /\$/.test(a.to)), 'no shell-special character in a kept name');
});

test('a briefing that says no screen was attached is not read as screens attached, in four languages', () => {
  const sources = (line) => `# B\n\n## Sources\n\n${line}\n\n## Open questions\n\n1. x\n`;
  for (const line of [
    '- Nenhuma tela anexada ao chat.',
    '- Nenhuma imagem foi enviada.',
    '- O cliente não colou telas.',
    '- No screenshots were attached.',
    '- Screens were not shared in the chat.',
    '- Ninguna captura enviada.',
    "- Aucune capture d'écran jointe."
  ]) assert.equal(chatScreensMentioned(sources(line)).mentioned, false, line);
  for (const line of [
    '- O cliente colou 3 telas no chat.',
    '- O cliente colou 3 telas, não tem logo ainda.',
    '- No chat, o cliente colou 3 telas.',
    '- Telas coladas no chat pelo dono.',
    '- Screenshots pasted in the chat by the owner.',
    '- Capturas enviadas por el cliente.',
    "- Captures d'écran jointes par le client."
  ]) assert.equal(chatScreensMentioned(sources(line)).mentioned, true, line);
});
