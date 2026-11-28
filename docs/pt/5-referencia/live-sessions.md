# Live Sessions — Sessões Rastreadas

> **Para quem é:** quem quer ver o progresso das sessões no dashboard do AIOSON, ou quer telemetria de milestones.
> **Tempo de leitura:** 6 min
> **O que você vai sair sabendo:**
> - A diferença entre sessão direta e sessão rastreada
> - Como abrir, monitorar, transferir e fechar uma live session

## Para que serve

Quando você digita `@dev` no Claude Code e o agente começa a trabalhar, isso é uma sessão direta: o trabalho acontece, artefatos são criados, mas o dashboard não sabe o que está acontecendo em tempo real.

Uma live session é um *envelope rastreado*: ela registra quem está trabalhando, quando começou, quais milestones passou e quando fechou — tudo em SQLite local (`.aioson/runtime/aios.sqlite`) que o dashboard lê.

Você usa live sessions quando quer:
- Acompanhar progresso no dashboard em tempo real
- Registrar milestones de execução como eventos
- Fazer handoff formal entre agentes numa mesma sessão rastreada
- Ter histórico auditável de sessões por agente

## Quando usar

- Projetos MEDIUM com múltiplos agentes em sequência — cada handoff fica registrado.
- Times que acompanham progresso via dashboard.
- Sessões longas (horas) onde você quer checkpoints.
- Antes de começar um `@dev` de feature crítica — você abre a session, o agente trabalha dentro dela, você fecha ao fim.

## Quando NÃO usar

- Projetos MICRO de sessão única. Overhead de setup não compensa.
- Quando você usa `aioson workflow:next` — ele já cria a telemetria automaticamente.
- Exploração rápida sem intenção de registrar.

## Comandos

```bash
# Abrir uma sessão rastreada
aioson live:start . --agent=dev --tool=claude

# Com tmux (lança o cliente AI numa pane separada automaticamente)
aioson live:start . --agent=dev --tool=claude --tmux

# Sem lançar o cliente AI (apenas cria o envelope de sessão)
aioson live:start . --agent=dev --tool=claude --no-launch

# Retomar uma sessão existente
aioson live:start . --agent=dev --tool=claude --resume

# Ver status da sessão ativa (atualiza a cada 2s)
aioson live:status . --agent=dev --watch=2

# Ver status uma única vez
aioson live:status . --agent=dev

# Emitir milestone dentro da sessão
aioson runtime:emit . --agent=dev --type=checkpoint --summary="Stripe handler concluído"

# Emitir milestone de plano (quando existe um plano em andamento)
aioson runtime:emit . --agent=dev --type=plan_checkpoint --plan-step=2

# Transferir sessão para outro agente (mantém o envelope rastreado)
aioson live:handoff . --agent=dev --to=qa --reason="Implementação concluída, 4 testes passando"

# Fechar sessão
aioson live:close . --agent=qa --summary="QA passou 12/12 ACs. Feature pronta."

# Listar sessões ativas
aioson live:list .
```

## Várias sessões na mesma pasta (sessão própria)

Por padrão existe uma sessão por rótulo por pasta: um segundo `live:start` com o mesmo rótulo
reaproveita a sessão aberta, ou a fecha quando a ferramenta é outra. Quem precisa de várias sessões
lado a lado (o AIOSON Play abre uma por aba) usa a **sessão própria**:

```bash
# Abrir: quem abre escolhe a chave (6 a 128 caracteres: letras, dígitos, . _ : -)
aioson live:start . --tool=claude --session=aba-1-7f3a --own-session
aioson live:start . --tool=claude --session=aba-2-91bc --own-session

# Consultar e fechar só aquela sessão
aioson live:status . --session=aba-1-7f3a --json
aioson live:close . --session=aba-1-7f3a

# Saber se a CLI instalada aceita isso
aioson tool:capabilities --json     # live_sessions: { own_session, session_feature }
```

- A sessão própria nunca reaproveita, fecha ou altera outra sessão da pasta, e não grava o ponteiro
  do rótulo. Uma busca pelo rótulo ou pela pasta nunca cai nela.
- Uma chave vale para uma sessão: reabrir pede chave nova.
- `--own-session` exige `--session` e não combina com `--tmux`.

### Feature por sessão

Dentro de uma sessão viva, a feature em que ela trabalha é dela. Um comando de fluxo com a feature
explícita (`pulse:update --feature`, `context:brief --feature`, `phase:next --feature`,
`dev:state:write --feature`, `workflow:next --expect-feature`, `feature:register --feature`) liga a
sessão àquela feature, e `aioson feature:current . --json` passa a responder
`{ "slug": "<feature>", "source": "session" }` ali, mesmo que outra sessão registre ou avance outra
feature. Sessão sem feature e com mais de uma em andamento recebe `ambiguous`. Fora de uma sessão viva
nada muda: vale o `project-pulse.md`.

O estado de retomada do `@dev` também é por feature: `dev:state:write --feature=<slug>` grava
`.aioson/context/features/<slug>/dev-state.md` e mantém `.aioson/context/dev-state.md` como cópia do
último gravado.

### Dois chats comuns na mesma pasta

Sem `live:start --own-session`, dois chats na mesma pasta compartilham a árvore de trabalho, o índice do git, o `HEAD` e a ligação do workflow (`active_feature` do `project-pulse.md`). Partes diferentes do sistema não ajudam: o que se compartilha é por projeto, não por área. Três sinais mostram a colisão em vez de escondê-la:

- o gate técnico que bloqueia com `implementation_changed_during_checks` lista os arquivos que mudaram durante a execução (`source_change.paths`, e `head_changed` quando houve commit ou checkout). Arquivo que você não escreveu é do outro chat: rode de novo quando ele terminar, sem reverter;
- o `Workflow binding mismatch` diz quem escreveu o pulse por último (`last_agent`, `active_work`, `last_updated`);
- `aioson dev:resume-data . --json` devolve `ambiguous: true` e `open_threads` quando o chat não nomeia a feature e há mais de um fio de `@dev` escrito nos últimos 7 dias (feature ou Simple Plan ainda não concluído).

Para isolar de verdade: uma sessão própria por chat (acima) separa a ligação e a retomada; um `git worktree` por chat separa também a árvore. A receita completa está em `.aioson/docs/dev/parallel-sessions.md`.

### Cada sessão sabe das outras

Cada sessão já responde por si qual é a sua feature: uma sessão `live:start` (cada aba do AIOSON Play) pelo `.aioson/runtime/live/<sessão>/feature.json`, um chat comum pelo `.aioson/runtime/chats/<chat>.json`. O que faltava era uma sessão saber que **outra** está trabalhando ali (`src/lib/open-fronts.js`): uma sessão ao vivo ainda rodando no projeto e com o estado tocado nas últimas 12 horas, ou um chat visto nesse prazo, com feature própria — nunca a própria sessão.

- **Ao abrir a conversa** (Claude Code: `startup`, `resume`, `clear`; Codex: os mesmos e `fork`; OpenCode: o primeiro turno), o `hooks:recap` diz uma vez quais outras sessões estão ali e que as features e os arquivos delas não são desta sessão. Sozinha na pasta, a sessão não recebe nada.
- **O `project-pulse.md`**, com outras frentes abertas, ganha `open_fronts:` no frontmatter e a linha `- **Open fronts:**` no Status, avisando que o `active_feature` é só a última sessão que escreveu. Sem outras frentes, as duas linhas somem e o arquivo fica como sempre foi.
- **O `pulse:update`** avisa quando tira o `active_feature` de uma feature que outra sessão (aba do Play ou chat) ainda está fazendo (`other_front`).
- **O `feature:current`** de uma sessão que não nomeou feature não devolve mais a feature do pulse quando outra sessão está nela: responde `ambiguous` com `held_by_other_session` (aba) ou `held_by_other_chat` (chat).
- **O `@dev` e o `@qa`** pegam a própria feature do `aioson feature:current . --json`, não do pulse.

## Exemplo prático

```
# Você abre o terminal e inicia a sessão
$ aioson live:start . --agent=dev --tool=claude --no-launch
> Live session aberta: session-key=dev-1715103120-a3b4
> Registrado em: .aioson/runtime/aios.sqlite
> Abra seu cliente AI e comece com @dev.

# Dentro do Claude Code
Você > @dev
@dev > Lendo project-pulse e dossier checkout-stripe...
       Implementando: stripe-handler, webhook route, checkout form.

# Você acompanha no terminal (outra janela)
$ aioson live:status . --agent=dev --watch=2
> Session: dev-1715103120-a3b4 | Status: active | Duração: 00:23:14
> Último evento: "webhook route implementada" (há 2 min)

# Agente emite milestone
$ aioson runtime:emit . --agent=dev --type=checkpoint --summary="Stripe handler OK"

# Handoff para @qa
$ aioson live:handoff . --agent=dev --to=qa --reason="Implementação concluída"
> Session transferida para @qa. Histórico preservado.

# Dentro do Claude Code
Você > @qa
@qa > Retomando sessão rastreada. Lendo handoff-protocol...
      Testando: 4 ACs identificados.

# Fechar ao fim
$ aioson live:close . --agent=qa --summary="12/12 ACs passando. Feature pronta."
> Session fechada. Duração total: 01:45:30. Registrado no dashboard.
```

## O tmux launcher

Com `--tmux`, o AIOSON lança o cliente AI numa pane separada do tmux e exibe uma status bar compacta com: agente atual, duração, último evento. Util para trabalho longo sem precisar alternar entre terminais.

Requer `tmux` instalado (`apt install tmux` ou `brew install tmux`).

```bash
aioson live:start . --agent=dev --tool=claude --tmux
# Abre: pane esquerda (status bar) + pane direita (claude)
```

## Saídas em disco

```
.aioson/runtime/
├── aios.sqlite                    ← banco principal (dashboard lê daqui)
└── live/<session-key>/
    ├── state.json                 ← estado da sessão
    ├── feature.json               ← feature em que a sessão trabalha (quando ela nomeou uma)
    ├── events.ndjson              ← stream de eventos (até 10 por sessão)
    └── summary.md                 ← resumo ao fechar
```

## Diferença: live session vs workflow:next

| | `live:start` | `workflow:next` |
|---|---|---|
| Quem controla routing | Você | O CLI |
| Registra telemetria | Sim | Sim |
| Lança cliente AI | Opcional | Sim |
| Flexibilidade | Total | Workflow-driven |

Use `workflow:next` para seguir o fluxo automático do SDD. Use `live:start` quando quer controle manual sobre qual agente está ativo.

## Próximo passo

- [Agent-chain continuity](./agent-chain-continuity.md) — como milestones e handoffs se conectam com dossier
- [Runtime observability](./runtime-observability.md) — visualizar telemetria no dashboard
- [Hooks & Session Guard](./hooks-session-guard.md) — visibilidade automática sem live session
