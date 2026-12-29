# Autopilot simplificado de features

O autopilot remove confirmações mecânicas de handoff, mas preserva decisões humanas reais e o gate humano de fechamento/publicação.

## Rota canônica

```text
[fontes opcionais → Briefing → Refiner → aprovação] → Product → Sheldon → Planner → DEV → QA → fechamento autorizado ou homologação
```

Briefing e Refiner são opcionais quando o usuário já possui direção de produto aprovada. Quando o Briefing é usado, o Refiner e a aprovação fecham essa entrada antes do Product. Sheldon é a revisão independente obrigatória do PRD. Os antigos consultores foram absorvidos pelo ciclo principal: regras de domínio no Product; decisões de arquitetura, descoberta do repositório e sequenciamento no Planner; direção visual no Refiner/protótipo; revisão de escopo no QA. A classificação não cria pacotes obrigatórios de artefatos.

MICRO, SMALL e MEDIUM usam a mesma rota. A classificação altera profundidade, cobertura de risco e orçamento de implementação — não a quantidade de agentes de especificação.

`@dev --auto` (ou `aioson agent:prompt dev . --auto`) ativa o Autopilot apenas para essa ativação, mesmo quando o padrão do projeto está desligado. `--step` faz o inverso e vence em caso de conflito. Esses flags não reescrevem a preferência persistente da feature. Em qualquer modo, a cadeia termina no veredito do QA e aguarda autorização humana para `feature:close`/publicação.

Novos manifestos de execução usam o schema v2 e começam em Autopilot. O `orchestration.mode`, pertencente ao desenvolvedor e create-once, pode manter esse padrão, herdar a configuração do projeto ou forçar o modo passo a passo. Com Autopilot efetivo, `max_checkpoints` do manifesto substitui o limite legado de uma única transição. Manifestos v1 continuam válidos e nunca são regravados; um desarme explícito por `--step` continua vencendo.

## Execução do DEV

DEV lê o PRD aprovado, o único plano de implementação, evidência do repositório, rules/docs selecionados e o dossier não bloqueante.

Se `agent-execution-{slug}.json` habilitar explicitamente faixas de desenvolvimento, DEV pode despachar hosts/modelos diferentes para escopos separados:

```text
DEV → faixa backend → faixa frontend → integração pelo DEV → QA
```

As faixas rodam sequencialmente no worktree compartilhado. Elas são workers de runtime, não estágios do workflow nem agentes canônicos. Host/modelo ausente pausa, salvo quando a própria faixa declara fallback aplicável. O cliente atual nunca substitui silenciosamente o host indisponível por si mesmo.

O manifesto também roteia itens da Neural Chain. DEV recebe inspeções/correções; itens de teste e segurança vão para Tester/Pentester somente quando esses especialistas opt-in estão habilitados, caso contrário retornam ao DEV. A conclusão do DEV fica bloqueada enquanto houver itens acionáveis sob sua responsabilidade, e QA recebe supervisão somente leitura para revalidar correções.

Cada fase do plano termina com `aioson phase:next . --feature={slug} --finished={n} --note="<decisões que não estão no disco>"`. A nota vai para o Agent Trail do dossiê, e o comando devolve a próxima fase, ou o QA depois da última. O que acontece depois depende de `phase_restart` no `project.context.md`:

- `auto` (o padrão dentro do AIOSON Play): a conversa termina. O Play segue com a próxima fase e digita o texto de retomada que vem de `aioson session:kickoff` — numa conversa nova, ou na mesma enquanto o contexto ainda é pequeno. A fase que começa do zero parte da própria cápsula, e não de tudo o que as fases anteriores leram. Fora do Play ninguém lê o pedido, então o próprio agente inicia o laço de fases descrito abaixo e encerra a conversa: as fases que faltam rodam cada uma na sua sessão.
- `suggest` (o padrão no terminal): a cadeia segue na mesma conversa, cita o texto de retomada uma vez para você reiniciar à mão se quiser, e oferece uma vez rodar as fases que faltam cada uma na sua sessão — responda sim e o agente inicia o laço abaixo.
- `off`: a cadeia segue como antes.

**Uma sessão por fase sem o Play.** Você não digita este comando: o agente inicia (`aioson phase:run . --feature={slug} --tool=<ferramenta> --detach`), consulta quando você pergunta como está (`--status`) e encerra quando você pede (`--halt`). O laço roda como processo próprio, então continua depois que a conversa que o iniciou termina, e as sessões dele não param para pedir permissão. Ele faz o que o Play faz no `auto`: abre uma sessão nova e desassistida da ferramenta para cada fase em aberto, cada uma a partir do próprio texto de retomada, então nenhuma fase carrega a conversa das anteriores. Ele sabe que a fase fechou porque o `phase:next` registrou o fechamento (depois da prova abaixo), e não lendo a conversa. A sessão que termina com a fase aberta é iniciada de novo com a causa — a saída da prova recusada, ou como a sessão acabou — até `--max-rekicks` vezes (2 por padrão); a ferramenta que esgotou a janela de uso é esperada; a sessão que passa de `--timeout` minutos (180 por padrão) é encerrada. O laço para na passagem para o QA e mostra o texto que inicia o QA, e o mesmo comando continua da primeira fase aberta depois de qualquer parada. `--from`/`--to` limitam as fases, `--dry-run` mostra as fases e o primeiro prompt sem iniciar nada. Enquanto um laço implementa uma feature, a conversa que abrir essa feature é avisada (`dev:resume-data` responde `phase_loop`) e não implementa ao mesmo tempo. Rodado sem `--detach` num terminal seu, o mesmo comando mostra a saída de cada sessão ao vivo e Ctrl+C encerra.

A passagem da última fase para o QA é troca de etapa, então segue o Autopilot, e não o `phase_restart`: com o Autopilot desligado (ou `--step` naquela ativação) o `phase:next` não grava nada e manda o agente parar e mostrar o texto de retomada do QA.

Antes de gravar o fim de uma fase, o `phase:next` roda as verificações do DEV cuja última execução medida cabe em 60 segundos (`AIOSON_PHASE_PROOF_BUDGET_MS` muda o limite, `0` desliga a prova). Uma verificação que estava verde e ficou vermelha recusa o fim da fase e mostra o fim da saída do erro, então quem quebrou a suíte fica sabendo na própria fase. `--unproven="<motivo>"` aceita um vermelho intencional uma vez e grava o motivo no dossiê; o fim do DEV continua bloqueando nele. Uma verificação que ninguém mediu ainda, uma mais lenta que o limite ou uma que nunca esteve verde no projeto nunca recusa uma fase. No fim do DEV, o `workflow:next --complete=dev` roda ele mesmo o build e os testes detectados, e o QA reaproveita o resultado provado nos mesmos arquivos.

## Revisão

QA é o único revisor padrão e recebe orçamento proporcional:

- MICRO/Simple Plan: ACs alterados, testes focados e um smoke pelo caminho real;
- SMALL: todos os ACs da feature, regressão focada e um smoke pelo caminho real;
- MEDIUM: negativos/integrações mais profundos somente nos riscos nomeados.

Nenhum QA roda entre fases do DEV. Ao encontrar um defeito reproduzível, QA para de ampliar a investigação e devolve o menor pacote de correção. O mesmo diagnóstico sem evidência nova não é repetido mais de duas vezes.

Tester, Pentester e Validator começam desligados. Só rodam quando estão habilitados em `agent-execution-{slug}.json` e possuem gatilho por escolha explícita do usuário, necessidade do plano aprovado ou finding concreto do QA. Classificação sozinha nunca os ativa.

Quando Tester/Pentester encontra um defeito determinístico que preserva comportamento, contratos, dados e arquitetura e cabe no orçamento limitado do especialista, ele persiste os paths permitidos, implementa a correção em um ciclo finito e devolve ao QA como `needs_validation`. O CLI limita o pacote a 3 paths de comportamento/5 totais, captura o baseline Git e impede o retorno ao QA quando o diff sai do escopo. Um passe direto sobre especialista desligado exige `--manual` no `review-cycle:advance` e não altera o manifesto. Correções transversais são consolidadas uma única vez para o DEV. QA sempre reinspeciona o diff e é o único dono do PASS/Gate D.

Essas correções baseadas em evidência não abrem confirmação mecânica no Autopilot. O fluxo pausa apenas para decisão material, limite esgotado ou ação externa/destrutiva sem autorização.

O vínculo de protótipo também é resolvido sem confirmação mecânica: somente o protótipo e manifesto da pasta do slug ativo podem ser `current`; um artefato ausente, cruzado ou pertencente a uma feature fechada vira `none`, é citado como referência histórica excluída e o repositório passa a ser o baseline. Product, Sheldon, Planner, DEV e QA mostram essa resolução no chat. O Autopilot só pausa se o usuário quiser promover o protótipo histórico a nova autoridade de produto.

## Fechamento automático e homologação

Com o Autopilot, a feature que o QA aprovou se fecha sozinha, passando por todas as checagens de fechamento. Se alguma barrar, ela continua aberta e o agente diz o motivo. Fechar nunca faz commit nem publica.

No passo a passo, o agente pergunta no chat, roda o que você escolher e guarda a resposta:

| Escolha | O que acontece |
|---|---|
| Fechar, e daqui em diante fechar sempre que o QA aprovar | Fecha esta e não pergunta mais |
| Fechar só esta | Fecha esta e pergunta na próxima |
| Deixar aberta | Nada muda |

Para mudar depois, peça a qualquer agente, ou rode o comando abaixo (`on` volta a fechar sozinho). `--step` nunca fecha sozinho naquela execução.

```bash
aioson feature:closure . --auto-close=off --by="Responsável"
```

Aceitar uma entrega com pequenos defeitos conhecidos é outra autorização, dada com `aioson feature:closure . --enable --auto --by="Responsável"`: as correções viram Simple Plans. Acrescente `--allow-secondary` somente se quiser permitir pendências em critérios secundários de baixo impacto. `aioson feature:closure . --disable --by="Responsável"` revoga as duas.

Quando a implementação puder seguir sem acesso a um servidor, o DEV registra o teste externo e continua as fases independentes. O QA tenta a verificação no final. Se o teste continuar indisponível e a entrega for segura para testar, a feature sai de **In progress** e vai para **Awaiting validation**, em qualquer modo. O relatório em `.aioson/context/features/{slug}/validation.md` mostra o que passou, como testar e o que esperar. O Gate D continua pendente.

### Quando um teste não pode ser feito aqui

Login revogado, máquina que ninguém tem, conta paga: o QA pergunta uma vez se a ferramenta responde e, se não, deixa o teste pendente e segue com o resto. Quando só faltam testes assim, ele apresenta as opções no chat e roda o comando que você escolher:

| Escolha | O que acontece |
|---|---|
| Vou arrumar o acesso | O teste continua pendente e é feito quando você voltar |
| Ignorar de vez (`--as=skip`) | O teste para de travar a entrega e não volta |
| Ignorar agora e tentar de novo depois (`--as=recheck`) | O teste para de travar a entrega e reaparece na revisão das próximas features |

O critério fica marcado como `WAIVED`, nunca como aprovado, com o seu motivo. Um teste que rodou e falhou é defeito e não pode ser ignorado.

Consulte as entregas e os Simple Plans com `aioson feature:closure . --list`. Para retomar a homologação, use o identificador da feature nos dois comandos.

```bash
aioson feature:triage . --resume={slug}
aioson workflow:next . --expect-feature={slug}
```

O QA precisa registrar o resultado de cada teste externo. Para ajustes pontuais, chame `@dev` com um Simple Plan. Para mudar o escopo, abra outra feature com `@briefing`.

## Condições de parada

O autopilot pausa por:

- decisão real de produto/segurança;
- host/modelo solicitado indisponível sem fallback explícito;
- finding bloqueante de QA ou limite de correção esgotado;
- falta de autorização para ação externa, destrutiva, deploy, publish ou release.

O autopilot nunca roda `feature:close`, commit, publish, deploy ou release sem aprovação explícita do usuário.
