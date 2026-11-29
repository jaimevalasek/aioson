# Resultados das entregas e avaliação

> O aioson aprende com o seu próprio uso qual forma de trabalhar traz resultados melhores, sem gastar token: mede cada entrega quando ela fecha, guarda no projeto e devolve uma dica no momento em que a próxima feature começa.

## O ciclo

```
prática detectada ─┐
                   ├─► .aioson/outcomes/{slug}.json ─► REPORT.md ─► dica no @briefing/@refiner/@product
resultado medido ──┘                │
                                    └─ sua nota e seus comentários (tela de avaliação)
```

1. **No fechamento**, o `feature:close` (ou o `agent:done` do `@dev`, quando um Simple Plan fica `status: done`) grava `.aioson/outcomes/{slug}.json`. Um Simple Plan conta como recém-concluído quando a varredura anterior o viu aberto, ou, sem isso, pela data que ele mesmo declara (lida como o arquivador lê, com ou sem frontmatter); a data do arquivo só vale para um plano sem data nenhuma. A gravação acontece logo depois dos gates, antes de qualquer arquivamento, e não usa modelo de IA. Um registro que o aioson não consegue ler (conflito de merge, ou gravado por uma versão mais nova) nunca é sobrescrito: a linha `outcome:` avisa, o arquivo fica como está e o `REPORT.md` o cita. Chaves que esta versão não conhece são ignoradas na leitura, e o resto do registro conta.
2. **O `REPORT.md`** compara as entregas com e sem cada prática, dentro da mesma classificação (MICRO, SMALL, MEDIUM).
3. **A dica** aparece no `context:brief` do `@briefing`, do `@refiner` e do `@product` quando há evidência forte de uma prática que a feature atual ainda não usa. É uma linha só, e o agente oferece, nunca impõe.
4. **A tela de avaliação** abre no navegador no fim de uma entrega aceita e mostra, em "O que suas entregas mostram", o que os registros já dizem (ou quanto falta para comparar).
5. **O resumo do fechamento** ganha uma linha `outcome: o que mais tem funcionado neste projeto — …` quando há evidência forte, e o agente a repassa.

Ninguém precisa conhecer os comandos `outcome:*`: tudo isso acontece sozinho, nos momentos em que a pessoa já está olhando.

Telas coladas no chat só contam se ficarem com a entrega: o `@briefing` guarda os arquivos com `aioson briefing:attach . --slug=<slug> <arquivo>...` e conta as imagens que só existem no chat com `--pasted=<n>`.

## O que é medido

| Prática | Lida de |
|---|---|
| Telas ou referências em imagem na entrada | `plans/{slug}/` (incluindo `attached/`, do `briefing:attach`), `source_plans` do registro de briefings, `references/` do briefing, imagens citadas nos `.md` do briefing, imagens coladas contadas com `--pasted` |
| Documentos e dados reais na entrada | Os mesmos lugares, pelo tipo de arquivo |
| Identidade visual extraída de referências | `identity.md` com `source: references` |
| Protótipo aprovado antes do código | Vínculo do protótipo no PRD e manifesto aprovado |
| Mais de uma direção visual explorada | `features/{slug}/design-seed.json` |
| PRD revisado pelo `@sheldon` | `sheldon_review: approved` ou o enriquecimento do sheldon |
| Plano em fases | `implementation-plan-{slug}.md` com duas fases ou mais |
| Build, boot e smoke provados | As verificações de runtime que o gate do fechamento acabou de rodar |
| Uso real no navegador | Evidência do `browser:run` |
| Caçada pós-entrega, decisões registradas, relatório de testes, regras do projeto | Os artefatos de cada um |
| Forma de execução | Simple plan, DEV único ou orquestrada |

| Resultado | Lido de |
|---|---|
| QA aprovado de primeira e voltas FAIL→PASS | A trilha de agentes do dossiê (o mesmo minerador do `harness:retro`) |
| Achados por severidade | Relatórios de QA, planos de correção e relatórios de verificação |
| Tokens | Só quando o host informa (execução orquestrada); nunca estimado |
| Duração | Do primeiro início registrado ao fechamento |
| Gates forçados | Bloqueios pulados com `--force` naquele fechamento |

Valor `null` quer dizer "não dá para medir nesta entrega" e não conta em nenhum lado da comparação.

## Quando uma prática é "melhor"

- É preciso ter pelo menos **3 entregas com e 3 sem** a prática, na mesma classificação.
- A medida principal é o **QA aprovado de primeira**. Quando ela não está registrada, vale a **nota da pessoa** (1 a 5).
- Evidência **forte** = 40 pontos de diferença no QA de primeira, ou 1 ponto de nota. Evidência **fraca** = 20 pontos, ou meio ponto.
- O texto sempre diz "associado a", nunca "causa".

## A tela de avaliação

- Tem nota de 1 a 5, "o que foi bom", "o que poderia ter sido melhor" e a prévia de como o comentário vai ficar guardado.
- Opções para não responder: **Agora não** (só esta entrega), **Pausar por 1 semana**, **Pausar por 1 mês** e **Não perguntar mais**.
- Para não incomodar:
  - abre no máximo uma vez a cada 20 horas;
  - só depois de uma entrega aceita;
  - nunca em teste, CI, máquina sem tela, com `AIOSON_FEEDBACK=off` ou num fechamento com `--no-feedback`.
- `AIOSON_FEEDBACK=off` e `--no-feedback` só calam o convite: `aioson outcome:feedback .` abre a tela quando você pede. `--on` religa os convites.

## Compartilhamento com o aioson.com (opcional)

Vem **desligado** e só liga quando a pessoa diz sim.

**Quando o aioson pergunta.** Na própria tela de avaliação, nunca na instalação. A pergunta só aparece quando o projeto já tem 3 entregas registradas, ou uma prática com evidência forte.
- Os botões **Compartilhar**, **Agora não** e **Nunca perguntar** têm o mesmo peso, e nada vem marcado.
- "Ver exatamente o que seria enviado" abre o `.md` que sairia. **Compartilhar** põe na fila exatamente as entregas dessa prévia (a nota que você deu nessa mesma tela vai junto); uma entrega fechada depois, em outra sessão, só vai num envio seguinte.
- "Agora não" volta a perguntar uma única vez, 30 dias depois, em qualquer projeto desta máquina. O segundo "Agora não" é a última pergunta. "Nunca perguntar" não volta.

**O que sai.** Um texto `.md` legível, com um bloco de dados `json aioson-outcomes`.
- O texto inteiro é gerado a partir desse bloco. Antes de qualquer envio, uma verificação bloqueante confere se o texto é exatamente o gerado, se o bloco segue o esquema fechado e se os comentários estão limpos. Um caractere a mais e nada sai.
- Os comentários passam de novo pela limpeza da versão atual antes de sair (um comentário guardado por uma versão antiga não sai como foi guardado).
- Não vão o slug da feature nem o nome do projeto. Cada entrega vira um id opaco (HMAC do projeto e do slug com a chave desta máquina).

**Para onde sai.** Só para o site do consentimento: aioson.com, ou o site que você nomeou com `aioson outcome:share --on --base-url=<site>`. O site configurado para a loja e a variável `AIOSON_BASE_URL` não mudam esse destino. Para trocar de site depois de um envio, apague primeiro (`--forget`) e consinta de novo.

**Identificação.**
- Um número aleatório desta máquina, criado só quando a pessoa aceita. Nunca vem do e-mail, do nome ou do hardware.
- Uma chave secreta guardada em `~/.aioson/outcomes-sharing.json` (permissão 0600) prova ao servidor que o envio vem desta máquina.
- A instalação só é ligada à sua conta quando você pede: `aioson auth:login` no site do consentimento, ou `aioson outcome:share --link`. Um envio nunca liga sozinho. Se você desligar a instalação pelo site, ela continua desligada até você pedir de novo.

**Quando sai.** No fechamento de cada entrega, num processo em segundo plano; o fechamento nunca espera. Se a tela de avaliação está aberta, o envio sai quando ela fecha, já com a sua nota.
- Sem internet, fica na fila (`~/.aioson/outbox/outcomes/`) e sai no próximo fechamento.
- Uma fila grande sai em lotes (até 64 KiB e 200 entregas cada).
- Uma entrega que não passa na verificação, ou que o servidor recusa, é posta de lado e não trava as outras.
- O texto sai no idioma em que você viu a prévia.
- Se você apagar os dados pelo site, esta máquina recebe essa resposta no próximo envio e deixa de compartilhar.

| Comando | O que faz |
|---|---|
| `aioson outcome:share .` | Situação: desligado/ligado, instalação, se está ligada à conta, fila, último envio |
| `aioson outcome:share . --preview` | O que sairia: a fila, quando há; senão as entregas deste projeto; senão um exemplo do formato. O `--json` traz `label`, a frase que diz qual dos três é, e `preview_id`: `--on --preview-id=<id>` só liga se as entregas ainda forem as da prévia |
| `aioson outcome:share . --on` | Liga (é o seu sim) para aioson.com, ou `--base-url=<site>`, no idioma de `--locale` (pt-BR ou en), e põe na fila as entregas deste projeto. Fora de um projeto, nada do passado vai: só as próximas entregas de todos os projetos desta máquina |
| `aioson outcome:share . --off` | Desliga; nada mais sai e a fila é apagada |
| `aioson outcome:share . --link` | Liga a instalação à conta do `aioson auth:login` no site do consentimento |
| `aioson outcome:share . --forget` | Apaga no servidor tudo o que esta máquina enviou e depois esquece a instalação aqui |
| `aioson outcome:share . --send` | Envia a fila agora (é o que o envio em segundo plano roda) |

`AIOSON_OUTCOME_SHARE=off` impede qualquer envio na máquina.

## Privacidade

- Tudo fica no projeto, em `.aioson/outcomes/`. As preferências de convite ficam em `~/.aioson/outcomes.json`. **Sem o seu sim ao compartilhamento, o aioson não envia nada para a internet.** A pasta é versionada junto com o resto de `.aioson/`, então vai para o seu repositório quando você faz commit. Se não quiser isso, coloque `.aioson/outcomes/` no `.gitignore`.
- O registro tem esquema fechado: só números, sim/não e categorias. Um registro com qualquer outro campo é recusado e nunca gravado.
- O único texto livre é o seu comentário, limpo antes de ser guardado: saem caminhos, nomes de arquivo, links, e-mails (em qualquer alfabeto), IPs, números longos, segredos, trechos de código e o nome do projeto. O que a limpeza não reconhece (um nome próprio qualquer, por exemplo) fica como você escreveu; a prévia da tela mostra exatamente o texto guardado.
- A página roda só em `127.0.0.1`, com um token no endereço, e recusa pedidos de outros sites.
