---
title: A oferta saiu no chat de quem julga, e quem age abriu outro chat
scope: src/commands/correction-lanes.js, src/lib/correction-lanes.js, src/commands/preflight.js, src/commands/dev-resume.js, src/harness/done-gate.js, src/lib/project-copies.js
src: "AIOSON supervised session: o dono trouxe um projeto que trabalha com git worktree e perguntou como acelerar implementar, revisar e corrigir"
---

# A oferta saiu no chat de quem julga, e quem age abriu outro chat

As correções em paralelo existiam desde 2026-12-21. Medido em 2027-01-02: oferecidas em pelo
menos 11 rodadas de projetos reais, usadas em nenhuma.

**Por que ninguém usou:**

- O `workflow:next --complete=qa` dizia "o pacote se divide" na conversa do QA. O DEV corrige em
  outra conversa, às vezes horas depois, e nada do que ele roda ao abrir falava disso.
- A divisão levava só os três maiores grupos. De 33 achados em 20 grupos, 21 continuavam numa
  fila só, e o DEV concluía, com razão, que não compensava.
- O texto oferecia ("se divide em N grupos") em vez de dizer o que fazer e quem corrige o quê.

**O que impede agora:**

- O aviso sai de uma função só (`correctionLines`) e chega pelo que o DEV roda primeiro:
  `preflight`, `dev:resume-data` e o prompt do `workflow:next`.
- Todo achado tem um lugar, e o DEV é um deles, na pasta do projeto, onde o build está quente.
- Quando dividir não rende, a resposta diz o motivo com números, e a ordem vale.
- O uso fica na rodada (`lanes` em `qa-rounds.json`): a próxima medição não depende de abrir
  transcrições.

**Regra que fica:** um comando novo só está pronto quando aparece na conversa de quem age, no
primeiro comando que essa pessoa ou agente roda. Meça o uso, não a oferta.

**No mesmo dia, outra regra dita em dois lugares:** os documentos chamavam o Validator de opcional
e dois portões exigiam o veredito dele sempre que havia contrato. Em 31 das 32 features em que ele
rodou, ninguém o tinha ligado. Quando um agente "às vezes é chamado", procure o portão que o exige,
não o documento que o descreve.
