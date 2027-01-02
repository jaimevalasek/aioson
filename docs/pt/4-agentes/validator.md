# @validator — Verificação binária opt-in

> **Para quem é:** quem usa um harness-contract e quer um veredito isolado adicional.

## Para que serve

Validator verifica critérios binários do harness em contexto fresco. Ele complementa QA; não substitui o `qa-report-{slug}.md` como veredito canônico da entrega.

## Quando ele é chamado

| Critérios do contrato | Quem responde |
|---|---|
| Todos têm comando (`verification`, `must_match`) | Os próprios comandos. O validator **não é chamado** |
| Algum não tem comando | O validator, uma vez, quando o QA aprova. O portão diz o nome do critério |
| O validator recusou algo que nenhum comando cobre | Ele de novo, depois do contrato corrigido |

Você também pode chamá-lo quando quiser. Para que ele não entre numa entrega, dê um comando a cada critério do contrato.

Até a versão 1.105, o fechamento pedia o veredito dele sempre que existia um contrato, e o DEV só escreve contrato em feature com protótipo ou migração. Por isso ele aparecia em algumas features e em outras não.

## Sequência

```text
harness:check → harness:validate → execução isolada → consumo do veredito
```

O validator usa contrato, resultados determinísticos e diff necessário. Não herda o histórico de implementação.

## Handoff típico

- **Vem de:** usuário, plano ou recomendação justificada de QA.
- **Vai para:** DEV se falhar; QA/fechamento humano se passar.

## Veja também

- [Ficha do @qa](./qa.md)
- [Execução de agentes](../5-referencia/agent-execution.md)
