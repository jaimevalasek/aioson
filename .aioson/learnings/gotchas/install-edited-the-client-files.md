---
title: A instalação editava os arquivos do cliente, e cada update editava de novo
scope: src/installer.js, src/gateway-pointer-merge.js, src/lib/aioson-ignore.js, src/permissions-generator.js, src/squad/gateway-entry.js, src/commands/skill.js, src/commands/squad-agent-create.js
src: "AIOSON supervised session: cliente que não aceita alteração nos próprios arquivos queria usar os agentes mesmo assim"
---

# A instalação editava os arquivos do cliente, e cada update editava de novo

Medido numa instalação v1.85: o `CLAUDE.md` levava um bloco de ~4 KB que todo
`aioson update` reescrevia, o `.gitignore` do projeto ganhava ~60 linhas, o
`.claude/settings.json` ~47 regras, e `agents/`, `researchs/`,
`squad-searches/`, `aioson-logs/` e `aioson-models.json` nasciam na raiz. Para
um cliente que recusa qualquer alteração, cada update era um diff novo em
arquivo dele.

**Regra:** o que o AIOSON escreve mora em `.aioson/`. Um arquivo que o projeto
já tem muda por um bloco de ponteiro estável, uma vez:

- gateways → `.aioson/gateway/{claude,agents,opencode}.kernel.md`; a raiz guarda
  só `<!-- AIOSON:BEGIN -->` + uma linha + `<!-- AIOSON:END -->` (Claude importa
  com `@`, Codex/OpenCode/agy leem a frase — os quatro medidos ao vivo);
- entradas de projeto (squads, `## My agents`, `## Installed skills`) vão abaixo
  do marcador `AIOSON:PROJECT` do kernel, que o update preserva — todo escritor
  passa por `editGatewayEntries`;
- ignore → `.aioson/.gitignore` e `.git/info/exclude`; permissões do Claude →
  `.claude/settings.local.json`; nada de semente na raiz.

## As armadilhas

- Um kernel chamado `claude.md` é `CLAUDE.md` no Windows, e o Claude Code
  carrega `CLAUDE.md` aninhado sozinho: o nome é `*.kernel.md`.
- Um kernel que a raiz não cita nunca é lido: o doctor e os escritores só usam o
  kernel quando o arquivo raiz o nomeia.
- O `doctor --fix` copiava o template por cima do `CLAUDE.md` do cliente; agora
  usa o mesmo merge.
- Tirar linhas antigas do `.gitignore` só por texto exato apagaria regra do
  cliente: dentro de uma seção `# AIOSON —` tudo é nosso; fora dela, regra
  genérica (`.claude/settings.local.json`, `mappings/`) fica.

A prova é `tests/installer-gateway-pointer.test.js`: projeto git com arquivos
próprios, install + update duas vezes, todo arquivo pré-existente idêntico salvo
o ponteiro, nada fora de `.aioson/` além dos arquivos de host, segundo update
sem diff.
