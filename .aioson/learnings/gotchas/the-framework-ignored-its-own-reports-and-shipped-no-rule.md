# O framework ignorava os próprios relatórios e nunca entregou a regra aos projetos

**Escopo:** `src/lib/generated-files.js` (a lista única), política de ignore do instalador, `commit:prepare`, `storage:triage`, `feature:archive`, módulo `runtime-storage.md` do Neo.

## O que aconteceu

O dono viu na tela do Git arquivos que não deviam ser versionados: `audit-code.json`, relatórios `browser/*.json|md`, passagem de sessão. Medido em 42 projetos: 30 versionavam `handoff-protocol.json`, 28 o `workflow.events.jsonl` e os `verify-artifact-*`, 23 o `audit-code.json`. Num deles, o mesmo relatório entrou em 27 de 240 commits. Dois projetos tinham perfis inteiros de navegador em `.aioson/tmp/` no repositório (2.076 arquivos).

O `.gitignore` **deste** repositório já ignorava três desses relatórios, com o comentário "generated gate reports". A regra nunca foi para a política que o `install`/`update` escreve. Os projetos remendavam o próprio `.gitignore` à mão, um caminho por vez.

## Por que todo gate ficou verde

- O `git:guard` olha segredo, dependência, build e log. Um relatório regravado não é nada disso.
- O `hygiene:scan` só mostrava caminhos de 50 MB ou mais. Havia 1.088 nomes diferentes de rascunho de agente em `.aioson/runtime/`, todos invisíveis.
- Três observações abertas já descreviam o caso, cada uma num arquivo só; ninguém olhou o conjunto.

## O que não funcionou

Comparar o relatório de walkthrough sem porta, relógio e milissegundos: restaram de 122 a 195 diferenças reais por arquivo (nome de arquivo compilado, identificador, contagem). O critério certo não é "mudou?", é "quem lê isto em outra cópia do projeto?".

## O que previne agora

- Uma lista só, lida pela política de ignore, pelo preparo do commit e pela limpeza do Neo.
- Citar um arquivo gerado no `commit:prepare` tira o arquivo do Git em vez de commitar a versão nova.
- O relatório de walkthrough é local enquanto a feature anda, e versionado uma vez em `done/`, no arquivamento.
- `tests/project-leftovers.test.js` lê o `src/` e falha se um nome novo em `.aioson/runtime/` não estiver na lista do que é do aioson, para o Neo nunca oferecê-lo como rascunho.

## Receita

Todo arquivo novo que um comando grava em `.aioson/` responde: outra cópia do projeto retoma o trabalho a partir dele? Se não, entra em `GENERATED_FILES` no mesmo commit. E regra que o framework aplica em si mesmo é candidata a regra de todo projeto: compare o `.gitignore` daqui com a política do instalador.
