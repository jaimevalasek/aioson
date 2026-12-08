---
title: "A memória nunca aprendia a pessoa entre projetos, e uma reclamação virou a regra contrária"
scope: [operator-memory, habits, op-profile, op-capture, complaint, archive]
kind: gotcha
captured: 2026-12-08
src: "AIOSON supervised session: the owner asked whether aioson learns the user per project and across projects; measured on their real operator store (702 decisions, 70 registered projects)"
---

## O que se sentiu

O dono perguntou se o aioson aprende quem ele é, no nível do projeto e no nível de todos os projetos. A medição na memória real mostrou:

- **No nível do projeto:** funcionava. Eram 245 decisões ativas e 287 aprendizados em 22 projetos.
- **No nível de todos os projetos:** estava vazio. Das 702 decisões, nenhuma valia em todo projeto e 691 nunca tinham sido reforçadas. Mesmo assim, a mesma escolha aparecia em 3 a 5 projetos: "DEV único", "DEV ↔ QA sozinho até concluir" e "aceitar as recomendações do briefing".
- **Uma regra invertida:** a fala "você continua me respondendo em inglês em todas as sessões" foi salva como "Always reply to the user in English in every session" e carregada em toda sessão daquele projeto.

## Por que passava

- **Hábitos:** só um projeto que repetisse a decisão a alargava para todos, e a repetição era reconhecida por palavras e identificadores (`equivalence.js`). Cada sessão escreve a decisão em volta da feature do momento ("na feature X, executar com um único @dev"). Por desenho, outras palavras com outros slugs não contam como repetição, então nada nunca alargava. O comparador estava certo para o que olhava, mas olhava o eixo errado.
- **Regra invertida:** a correção é salva na primeira detecção, e a regra é a paráfrase do agente. Nada conferia a paráfrase contra a fala. Foi autoavaliação: o mesmo modelo que escreveu a regra era o único juiz dela.

## O que impede agora

- `complaint.js`: quando uma correção ou exclusão cita uma reclamação ("você continua…", "you keep…") e a regra diz a mesma coisa do mesmo jeito, o `op:capture` recusa e não grava nada. "A mesma coisa" é o idioma nomeado ou a maioria das palavras; "do mesmo jeito" é a mesma paridade de negações e verbos de omissão, sem contraste. Uma decisão já gravada assim sai do recall com o motivo `restates_complaint`. Na memória real (902 entradas), pegou exatamente a decisão invertida e nenhuma outra.
- `habits.js`: um catálogo das escolhas do próprio fluxo do aioson (DEV único ou lanes, ciclo automático DEV↔QA, portão humano de fechamento e publicação, aceitar recomendações, main direto). Uma escolha vira candidata quando aparece em 3 projetos distintos e em pelo menos 3 de cada 4 dos projetos que escolheram de um jeito ou de outro.
  - O `op:profile` mostra a prova e as duas respostas.
  - Só o `--accept` torna o hábito global, e o digest já o lista em todo projeto.
  - Decisões novas que mostram o hábito o mantêm fresco.

## Critério reutilizável

- Um sinal que precisa se repetir entre contextos não pode ser comparado no texto livre que cada contexto reescreve. Leia uma dimensão estável (um catálogo fechado das escolhas que o próprio sistema pede) e conte os contextos distintos.
- Generalizar uma escolha do usuário pede o sim do usuário, mostrando a prova.
- Toda paráfrase que vira regra na primeira detecção precisa de um teste de texto contra a fala de origem: mesma polaridade e mesmo objeto significa que a fala foi invertida.
