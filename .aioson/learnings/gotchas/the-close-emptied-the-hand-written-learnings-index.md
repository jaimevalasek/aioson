---
title: "O feature:close zerava o índice de aprendizados escrito à mão"
scope: [learnings, feature-close, index, materialize, retro-promote]
kind: gotcha
captured: 2026-12-04
src: "AIOSON supervised session: a consumer project reported the close emptied .aioson/learnings/INDEX.md again (7 hand-written lines → placeholder)"
---

## O que se sentiu

Depois de um `feature:close`, o `.aioson/learnings/INDEX.md` voltou a `_No project learnings yet._`, pela segunda vez. Os sete arquivos em `gotchas/` e `recipes/` continuavam no disco, mas sem linha no índice nenhum agente os alcançava (o digest lê só as linhas).

## Por que passava

Dois escritores, um arquivo. O materializador do close (`src/learning-materialize.js`) regenerava o índice inteiro a partir das linhas `gotcha`/`resolution` do banco, e os agentes, o `/improve` e o `harness:retro-promote` escrevem aprendizado à mão (arquivo + linha). A guarda EC-CTPK-09 protegia o **arquivo** escrito à mão (só apaga quem tem `learning_id`), nunca a **linha** dele. Os testes só cobriam o índice vindo do banco, então todo gate ficou verde.

## O que impede agora

- O banco só é dono das linhas dos arquivos que ele grava; toda outra linha fica igual, na mesma ordem.
- Arquivo escrito à mão sem linha no índice ganha a linha de volta no próximo close (`status:` diferente de `active` fica de fora), o que conserta um índice já zerado.
- Linha do banco com o mesmo título de um arquivo escrito à mão não gera segundo arquivo (o retro grava os dois).

## Critério reutilizável

Quem regenera um arquivo compartilhado só reescreve o que ele mesmo gerou e prova isso com uma marca (aqui, `learning_id` no arquivo citado). O teste de um regenerador sempre parte de um arquivo que já tem conteúdo de outro escritor.
