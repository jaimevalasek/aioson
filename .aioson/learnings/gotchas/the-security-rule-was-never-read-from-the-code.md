---
title: A regra de segurança nunca era conferida no código
scope: security-baseline.md, rules:check (insecure-pattern, missing-protection), audit:code, security:audit, fechamento de DEV e QA
src: "AIOSON supervised session: o dono perguntou o que o ciclo faz pela segurança dos apps que conversam entre servidor, PWA e banco, 2026-12-24"
---

# A regra de segurança nunca era conferida no código

## O que acontecia

O dono criou vários apps com servidor, tela instalada no celular e banco, e perguntou se alguém no ciclo pensava em segurança. Medição somente leitura, antes de mudar qualquer coisa:

- **O planejamento pensava, no que a regra cobria.** De 132 planos com parte de servidor, 124 tinham linha de proteção (quem vê o quê, dono do dado). Cabeçalhos do navegador apareciam em 15, sessão em 20, limite de tentativas em 23: exatamente o que os oito controles não diziam ou diziam pouco.
- **A entrega repetia o buraco do plano.** Em 28 apps web, as falhas clássicas quase não existiam (nenhum SQL montado com valor do pedido, nenhum segredo publicado no navegador), mas 16 não mandavam nenhuma proteção ao navegador. Dois apps da mesma pilha, feitos com dias de diferença, saíam um com e outro sem.
- **Nada lia a regra no código.** `security-baseline.md` não tinha `enforcement:`. O `audit:code`, que dispara sozinho, dizia no cabeçalho que segurança era do `security:audit`; nenhum agente chama o `security:audit`, e ele espera um "Attack Surface Map" no PRD que ninguém escreve (0 de 84).
- O guia em português descrevia sete dos oito controles com outro conteúdo, inclusive "headers de segurança", que a regra não tinha.

Classificação: **misfire** (dois motores apontando um para o outro, nenhum rodando) mais **uncovered surface** (quatro assuntos sem controle).

## O que vale agora

- Quatro controles novos (`SEC-SBD-09..12`): navegador e origem, sessão e pedidos, o que entra e sai da API, app instalado e offline.
- A regra liga dois verificadores do `rules:check` (`src/lib/security/app-protection.js`). O caminho já existia inteiro: roda na conclusão de DEV e QA, o kernel do QA manda rodar, `--baseline` aceita dívida, e a edição na hora avisa o que é `HIGH`.
- `HIGH` só para o que o texto prova; o resto é `MED`, que o fechamento **nomeia** com arquivo e linha (contar "1 MED" não chega a ninguém).

- **A revisão completa é perguntada antes da primeira publicação** (escolha do dono, no mesmo dia). Dos 4 apps com diário de deploy, 3 tinham ido ao ar com login, pagamento ou dados pessoais e nenhuma revisão. `publication-review.js` lê o código, as revisões do `@pentester` e a resposta gravada pelo `aioson decide --record`; perguntam o `@deployer` (antes da etapa 1 e no fechamento) e o `system:publish` (para a primeira ida à loja). Só uma revisão do app inteiro ou a resposta do dono encerra.

## Armadilhas

- **Medir antes de escolher as checagens.** O protótipo rodou em 28 apps: SQL com interpolação deu 50 acertos e quase todos eram comandos administrativos legítimos; `create(req.body)` deu 3 de 3 falsos (validado no serviço). As duas saíram ou foram estreitadas.
- **Ausência se prova contra a árvore inteira e se cala na dúvida.** Um relatório HTML gerado e uma pasta de saída faziam o app parecer protegido; teste, script e comentário não contam como proteção.
- **O PRD não serve para saber o que o app faz:** o detector por texto marcava 84 de 86 funcionalidades como sensíveis. Lido no código (pacotes, conferência de senha, campos do banco), 13 de 29 projetos ficam em silêncio.
- **Uma pergunta que trava precisa ter onde guardar a resposta:** fora de um projeto aioson o `decide` recusa gravar, e a publicação pararia para sempre. Ali só avisa.
- **Expressão regular sem limite trava a sessão.** Um arquivo malformado de 500 KB levou mais de 30 s; todo trecho aberto tem teto, e há teste.
- O trecho citado no relatório nunca repete o segredo encontrado: o `rules-check.json` pode ir para o git.
- Cada verificador de árvore percorria as pastas por conta própria (até 13 s num projeto com muitos arquivos de dados); a lista agora é feita uma vez por checagem.
- `rules-check.js` usa CRLF: edição por âncora precisa normalizar e devolver o fim de linha.
