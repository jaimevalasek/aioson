# Armazenamento local do runtime

O AIOSON usa um único banco local por clone: `.aioson/runtime/aios.sqlite`. Ele continua no `.gitignore`,
não é enviado pelo `aioson update`, não deve ser versionado e não precisa de servidor. Cada desenvolvedor
tem seu próprio runtime operacional; o histórico compartilhável do projeto permanece nos arquivos Markdown/JSON
versionados de features, learnings, brains, rules, docs, dossiers e planos.

## O que usa o SQLite

| Família de comandos | Estado principal | Valor atual | Retenção |
|---|---|---|---|
| `runtime:*`, `live:*`, `agent:done`, `agent:recover` | `tasks`, `agent_runs`, `execution_events`, `agent_events`, `artifacts` | sessões, tarefas pai/filho, handoffs e observabilidade | trabalho ativo é protegido; histórico terminal expira |
| `agent:execution:*` e dispatcher | `agent_execution_runs`, `agent_execution_events` | processo/modelo/estado e saída segura limitada | saída bruta: removida quando a feature fecha, senão 14 dias; execuções: 30 dias sem atividade, qualquer que seja o último estado |
| `runner:queue*`, `runner:daemon` | `runner_queue` | fila local e fallback entre modelos | pending/running é protegido; terminal expira |
| `chain:*` | `chain_edges`, `chain_work_items` | relações e fila causal com claim/lease | work items acionáveis nunca são podados pela manutenção |
| `squad:*` | handoffs, eventos, planos, workers, catálogos e métricas | coordenação de squads | estado em curso e configuração são protegidos |
| outputs de squads | `content_items` | índice local dos arquivos em `output/{slug}/` | linhas com `source_path` expiram; arquivos e linhas legadas sem origem permanecem |
| `learning`, memória e evolução | `project_learnings`, `squad_learnings`, `evolution_log` | busca e materialização de conhecimento | não é podado pela manutenção do runtime |

`cascade` no runner significa atualmente fallback/escalonamento entre modelos. O importador de plano registra a
ordem das fases na descrição/prioridade, mas ainda não mantém um grafo executável de dependências entre tarefas.
O banco já é útil para filas, tarefas pai/filho, claims e Neural Chain; uma futura cascata de tarefas deve reutilizar
essas superfícies sem depender de logs brutos.

## O que fica guardado e o que é da feature

| Tipo | Tabelas | Vida útil |
|---|---|---|
| Conhecimento durável | `artifacts`, `project_learnings`, `squad_learnings`, `evolution_log`, `chain_edges`, `implementation_plans`, `plan_phases`, catálogos e configuração de squads | fica; nunca é podado |
| Coordenação aberta | `chain_work_items` abertos, `runner_queue` pendente, `squad_handoffs` não resolvidos | fica enquanto estiver aberto |
| Saída bruta das lanes | `agent_execution_events` com `event_type = 'output'` | só serve enquanto a feature está em andamento: removida no `feature:close` (qualquer veredito) |
| Histórico de execuções | `agent_execution_runs` e seus eventos de ciclo de vida | 30 dias |
| Telemetria de sessão | `execution_events`, `agent_events`, `agent_runs` e `tasks` terminais | 30 dias |

A saída bruta é de longe a maior família. Por isso, a maior parte do tamanho pertence à feature em construção e sai quando ela fecha.

## Manutenção do ciclo de vida (automática)

O `feature:close` roda o ciclo de vida ao final de todo fechamento (PASS, FAIL ou ACCEPTED_WITH_FOLLOWUPS) e reporta numa
linha `runtime db:`. Ele remove a saída bruta das lanes da feature fechada, aplica a tabela de retenção acima e executa
`VACUUM` quando as páginas livres somam pelo menos 8 MB e 25% do arquivo. Linhas apagadas nunca diminuem o `aios.sqlite`
sozinhas; só o `VACUUM` devolve o espaço ao disco. Uma execução cujo motor morreu fica em `running` ou `correcting` para
sempre, então a retenção olha há quanto tempo a execução está sem atividade, qualquer que seja o último estado registrado.

Só conta como trabalho vivo o que se moveu nos últimos 120 minutos, e só isso segura a compactação. Linhas que uma sessão
morta deixou num status ativo aparecem como `stale` no `runtime:storage`; `aioson agent:recover .` as marca como
abandonadas para que expirem.

O `aioson doctor .` reporta `runtime:db_health` (advisory). Ele avisa quando as páginas livres passam desse limite ou quando os
dados vivos passam de 64 MB. O `aioson doctor . --fix` poda e compacta.

## Diagnóstico e manutenção

```bash
aioson runtime:storage . --json
aioson runtime:prune . --dry-run --older-than=30 --output-older-than=14 --json
aioson runtime:prune . --older-than=30 --output-older-than=14 --compact --json
aioson runtime:compact . --json
```

- `runtime:storage` é somente leitura e mostra bytes/linhas por tabela e categoria, estado ativo e prévia da retenção.
- `runtime:prune --dry-run` não apaga dados.
- `runtime:prune` remove telemetria antiga e histórico terminal, preservando coordenação ativa e memória durável.
- Índices de conteúdo file-backed são regeneráveis com `aioson runtime:ingest . --squad={slug}`; o prune não remove os arquivos.
- `runtime:compact` executa `quick_check`, checkpoint e `VACUUM` para devolver espaço físico. Ele recusa trabalho vivo
  (atividade nos últimos 120 minutos), a menos que o operador use `--force` explicitamente.

O `aioson update` abre e migra o mesmo `aios.sqlite` de forma aditiva. Não cria um segundo banco e não executa
limpeza destrutiva automaticamente. Depois da atualização, o NEO pode diagnosticar, mostrar uma prévia e, mediante
pedido explícito, executar apenas esses comandos guardados.

Arquivos próprios com nomes novos dentro de `.aioson/docs/` e `.aioson/rules/` permanecem intactos no update.
Arquivos de framework que também existem no template são gerenciados pelo AIOSON e recebem backup antes da
substituição; use arquivos separados para regras/documentação do projeto. `.aioson/config/*.json` usa merge aditivo,
enquanto `.aioson/config.md` é configuração gerenciada e local. `.aioson/constitution.md` e o contexto versionado em
`.aioson/context/` são protegidos e não são sobrescritos pelo update.

## Crescimento novo

A ponte de telemetria agrupa linhas adjacentes do mesmo stream em blocos limitados (até 16 KB), mantendo ordem,
redação de segredos e o teto de 1 MB por execução. Isso reduz drasticamente o número de linhas e índices quando
um agente produz muita saída. Ao iniciar novas execuções, ela também remove em lotes a saída acima de 14 dias e
execuções sem atividade há mais de 30 dias. O `wal_checkpoint` sozinho não reduz o arquivo principal; quem recupera
esse espaço é o `VACUUM`, que o `feature:close` executa quando vale a pena.

## Evidência de browser em disco

Fora do SQLite, os gates visual e de browser deixam binários regeneráveis ao lado dos relatórios: capturas em
`.aioson/context/features/{slug}/visual-screenshots/` (de `verify:artifact --kind=visual --screenshots`) e snapshots por
passo em `.aioson/briefings/{slug}/browser/{script}/` ou `.aioson/context/features/{slug}/browser/{script}/` (de `browser:run`).
Eles não são a evidência — o JSON e o Markdown ao lado são — e cada relatório carrega a linha que regenera a sua pasta.
Os produtores substituem o que gravaram depois que a execução mediu (uma captura estreitada por `--route` mantém as
capturas vizinhas), a política de `.gitignore` do instalador os mantém fora do repositório,
o `feature:archive` os descarta ao fechar a feature (`--keep-diagnostics` para arquivar junto), o `hygiene:scan` lista o
que ficou órfão ou pesado em `heavy_evidence_artifacts`, e `aioson evidence:prune . --dry-run` mostra o que
`aioson evidence:prune .` remove (órfãos por padrão; `--all` para toda captura; `--slug` para um dono).

## Arquivos que não vão para o Git

O DEV, o QA e os comandos do aioson regravam vários arquivos a cada sessão. O `aioson update` grava em
`.aioson/.gitignore` as regras que os mantêm fora do repositório:

| O que é | Arquivos |
|---|---|
| Relatórios dos gates | `audit-code.json`, `rules-check.json`, `verify-artifact-*.json` e `spec-analyze-*.json` em `.aioson/context/`; `last-check-output.json` do plano |
| Logs do workflow | `workflow.events.jsonl`, `workflow.errors.jsonl` |
| Passagem de sessão | `last-handoff.json`, `handoff-protocol.json` |
| Walkthroughs de uma feature em andamento | `browser/` da feature e do briefing. O `feature:archive` leva o último relatório para `done/`, e lá ele é versionado uma vez, como prova da entrega |
| Saída de comandos | `*.log`, `*.exitcode`, `*.exit-code` e `*.exit` dentro de `.aioson/` |
| Rascunho | `.aioson/tmp/` (perfis de navegador incluídos) e `.aioson/preview.json` |
| Capturas de scripts de QA | `out/` dos walkthroughs e vídeos ou áudios em `.aioson/qa/` |

Continua versionado o que outra máquina precisa para retomar o trabalho: `features.md`, dossiês, `dev-state.md`,
`project-pulse.md`, `workflow.state.json`, `observations.json`, relatórios de QA e tudo em `done/`.

Num projeto que já versionava esses arquivos, o `update` avisa quantos são. O `@committer` os tira do Git num commit
separado, ou peça ao `@neo` para limpar. Eles continuam no disco; quem puxar esse commit em outra cópia perde a cópia
local deles, que a próxima execução regrava. As capturas de QA que o projeto já versionou ficam como estão. Para manter
um deles no Git, acrescente `!/context/<arquivo>` no fim de `.aioson/.gitignore`.

Peça ao `@neo` "limpe caches, logs e arquivos desnecessários": ele mostra a lista do `aioson storage:triage .`, pergunta
uma vez e remove só o que você aceitar.
