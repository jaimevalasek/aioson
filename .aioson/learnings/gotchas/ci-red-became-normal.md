---
title: O CI ficou vermelho por semanas porque a catraca só rodava depois do push
scope: .github/workflows/ci.yml, src/lib/git-commit-guard.js, src/lib/quality/result.js, .quality/fallow-baseline.json, src/cli.js
src: "AIOSON supervised session: o dono perguntou como melhorar um CI vermelho havia 26 execuções"
---

# O CI ficou vermelho por semanas porque a catraca só rodava depois do push

De 2026-11-08 a 2026-11-30 o passo "Lint and test" falhou em toda execução, e todo
release saiu com `--allow-red-ci`. Testes, lint e cobertura passavam; só o
`quality:static` (Fallow contra a baseline revisada) falhava, com 444 achados.

**Por que nenhum gate segurou:**

- Os commits vão direto para o `main` e a catraca só rodava no CI: cada onda
  acrescentava dívida sem ninguém ver na hora. Um vermelho que não bloqueia nada
  vira paisagem.
- A regra bloqueia qualquer métrica que cresça numa função registrada. A `main`
  do `src/cli.js` tinha um `else if (command === ...)` por comando: todo comando
  novo reabria o vermelho.
- Um único passo "Lint and test" e log que só abre com login: dava para saber o
  que falhou apenas pelo tamanho do artefato.

**O que impede agora:**

- `.aioson/git-guard.json` tem `qualityBaseline`: o hook de pre-commit roda a
  mesma catraca nos arquivos de código do stage e diz o tamanho do crescimento
  (`cyclomatic 774 -> 820`). O remédio para uma função grande é mover o acréscimo
  para uma função própria, nunca crescer a grande.
- `src/cli.js` despacha por tabela: comando novo é uma linha, não um ramo.
- O CI tem um passo por verificação e escreve teste falho e achado novo como
  anotação, que se lê sem login (`scripts/testing/github-annotations.js`).

**Armadilhas desta limpeza:**

- Consolidar uma função duplicada e reexportar a versão compartilhada pode trocar
  a semântica de quem importava a cópia antiga. O `prd-lint` tirava aspas do
  frontmatter e a versão compartilhada não; o `verify:artifact` passou a ler
  `"orders"` com aspas. Antes de trocar uma cópia, procure quem importa aquele nome
  daquele módulo.
- Uma string de substituição com `$&` foi corrompida numa edição e virou texto
  solto (`idPattern`); um replacer em função não tem esse risco.
- O Fallow mede a árvore de trabalho: grave a baseline a partir de um worktree
  limpo do commit, nunca da árvore compartilhada com trabalho de outra sessão.
- Um reporter do `node:test` que guarda a saída para o fim perde tudo quando o
  comando tem `--test-force-exit` (o `npm test` tem) e outro reporter também
  escreve no stdout. O primeiro CI vermelho depois da onda de travamentos
  (2026-11-30) saiu sem anotação e sem resumo; cada metade sozinha funcionava.
  Reporter de CI escreve cada evento quando acontece, e o teste dele roda o
  comando exato do `ci.yml`, não uma versão simplificada.
