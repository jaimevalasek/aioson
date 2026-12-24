# Secure by Default

> **Para quem é:** desenvolvedores que querem entender como o AIOSON trata segurança — e como configurar o baseline.
> **Tempo de leitura:** 7 min
> **O que você vai sair sabendo:**
> - Os 12 controles do baseline e o que cada um pede
> - O que é medido no código e o que continua sendo leitura
> - Como o git:guard protege seus commits

## Para que serve

Segurança costuma ser tratada como etapa opcional — "a gente adiciona autenticação depois". O AIOSON inverte isso: o baseline de segurança é o estado padrão. Quando a tarefa toca uma superfície de risco (login, dados pessoais, pagamento, upload, webhook, app instalado), `@sheldon`, `@planner`, `@dev` e `@qa` recebem o baseline sozinhos. Você não precisa pedir.

Isso é o **Artigo VII da Constitution: Zero Trust by Default**. Controles de segurança têm IDs estáveis (`SEC-SBD-01..12`) para que specs, QA reports e security-findings possam referenciá-los sem ambiguidade.

## Os 12 controles

O baseline vive em `.aioson/rules/security-baseline.md` (carregado automaticamente por agentes técnicos).

| Controle | O que protege | OWASP Top 10:2025 |
|---|---|---|
| **SEC-SBD-01** | Limites e validação de entrada no servidor | A05 / A06 / A10 |
| **SEC-SBD-02** | Uploads: o conteúdo do arquivo é conferido, não o nome | A05 / A06 / A08 |
| **SEC-SBD-03** | Dono do dado: uma pessoa ou empresa nunca alcança o registro de outra | A01 |
| **SEC-SBD-04** | Dinheiro, estoque, cotas e saldos mudam de uma vez só, mesmo com pedidos simultâneos | A06 / A10 |
| **SEC-SBD-05** | Segredos fora do código | A02 / A04 |
| **SEC-SBD-06** | URLs externas validadas (SSRF) | A05 / A06 |
| **SEC-SBD-07** | Armazenamento negado por padrão | A01 / A02 |
| **SEC-SBD-08** | Limite de tentativas no login, sem revelar se a conta existe | A07 |
| **SEC-SBD-09** | Navegador e origem: cabeçalhos de proteção, CORS, erros sem detalhes internos | A02 / A05 |
| **SEC-SBD-10** | Sessão e pedidos: cookies, fim de sessão, webhooks assinados | A07 / A01 / A08 |
| **SEC-SBD-11** | O que sai e o que entra na API: só os campos previstos; dono, papel e preço vêm do servidor | A01 |
| **SEC-SBD-12** | App instalado e offline (PWA, celular, desktop): o aparelho não é confiável | A06 / A04 |

Cada controle define o agente dono, a evidência exigida e quando não se aplica (com o motivo registrado).

## O que é medido no código

O `aioson rules:check` lê o código entregue contra o baseline e roda sozinho quando o `@dev` ou o `@qa` conclui:

| Resultado | O que significa | Exemplos |
|---|---|---|
| **HIGH**, recusa a passagem | O texto do código prova o furo | segredo com prefixo que vai para o navegador; valor do pedido escrito dentro do SQL; CORS que aceita qualquer origem com credenciais |
| **MED**, precisa de resposta | Sinal que alguém resolve ou explica | app sem cabeçalhos de proteção; login sem limite de tentativas; webhook sem prova de quem enviou; credencial no `localStorage`; segredo com valor padrão no código |

O fechamento do agente diz o que falta e em qual arquivo. Se a proteção vem de fora do repositório (um proxy, por exemplo), basta dizer qual. Num projeto antigo, `aioson rules:check . --baseline` aceita o que já existe como dívida contada, e só o que for novo bloqueia.

Isso não substitui a revisão: quem pode ver o quê, limites e regras do negócio continuam dependendo dos testes negativos que cada controle pede. Antes da primeira publicação de um app com login, pagamento ou dados pessoais, o `@deployer` e o `system:publish` perguntam se o `@pentester` revisa primeiro.

## O que muda por classificação

O tamanho da entrega muda a profundidade da conferência, nunca a proteção: um achado High ou Critical reproduzível bloqueia em qualquer tamanho.

| Classificação | Profundidade |
|---|---|
| **MICRO** | Só o controle da fronteira que mudou, com uma prova negativa. |
| **SMALL** | Os controles aplicáveis e um caminho de regressão. |
| **MEDIUM** | A fronteira de confiança de cada risco, com provas negativas e de integração. |

Em qualquer classificação, `@pentester` pode ser invocado manualmente quando a feature envolve auth, dinheiro, upload, URLs externas ou ownership.

## git:guard — proteção no commit

O `git:guard` inspeciona os arquivos em staging antes do commit. Detecta:

- Secrets em texto plano (tokens, senhas, chaves API em assignments)
- Arquivos que não deveriam ir para o repositório (node_modules, logs, etc.)
- Extensões ou paths bloqueados pela política do projeto

```bash
# Inspeção manual
aioson git:guard .

# Com saída JSON (para scripts)
aioson git:guard . --json

# Instalar como pre-commit hook (bloqueia automático antes de todo commit)
aioson git:guard . --install-hook

# Remover o hook
aioson git:guard . --uninstall-hook

# Inspecionar mas não bloquear em warnings
aioson git:guard . --allow-warnings
```

A política do projeto fica em `.aioson/git-guard.json`. Para um stage, o guard usa a versão presente no Git index; uma regra unstaged ou untracked nunca pode liberar conteúdo já staged:

```json
{
  "version": 1,
  "allowPaths": [],
  "contentAllowPaths": [],
  "contentAllowRules": [
    {
      "path": "tests/provider.fixture.js",
      "rules": ["github_token"],
      "reason": "fixture sintética revisada para testar o redactor"
    }
  ],
  "blockPaths": ["node_modules/**", "aioson-logs/**"],
  "allowExtensions": [],
  "blockExtensions": []
}
```

Arquivos de teste, mocks e fixtures continuam sendo inspecionados. O detector ignora mensagens naturais — por exemplo, uma tradução como `login_no_token: "No token provided"` — e suprime valores claramente sintéticos quando o nome (`FAKE_TOKEN`, `MOCK_API_KEY`) ou o marcador `aioson-secret: fixture` deixa a intenção explícita. Um segredo com aparência real dentro de `tests/` continua bloqueando o commit.

Use `contentAllowRules` somente depois de revisar a linha: a exceção vale para o par caminho + regra e exige justificativa. `contentAllowPaths` permanece por compatibilidade, mas desliga toda a inspeção de conteúdo do arquivo e não deve receber novas entradas.

No `commit:prepare`, `--agent-safe` exige `--mode=headless`. Os modos `guarded` e `trusted` são opções interativas/humanas e são rejeitados nesse modo automatizado.

## Como os agentes consomem o baseline

Quando `@dev` vai implementar uma rota de pagamento:

```
@dev > Carregando security-baseline.md...
       SEC-SBD-01: input limits — adicionando validação de amount > 0 e <= 999999.
       SEC-SBD-03: dono — o pedido é buscado pelo id e pela empresa da sessão.
       SEC-SBD-04: cobrança única — transação e chave de repetição.
       SEC-SBD-10: webhook — assinatura conferida sobre o corpo original.
```

O agente não precisa de instrução sua. Ele lê as regras e aplica. Se um controle não se aplica à feature, ele registra `N/A` com rationale na spec.

## Saídas em disco

```
.aioson/
├── rules/
│   └── security-baseline.md          ← baseline (carregado por agentes técnicos)
└── git-guard.json (na raiz do template) ← política de commit

.aioson/context/
└── security-findings-<slug>.json     ← findings gerados por @pentester ou @qa
```

## Quando NÃO usar

- `git:guard --install-hook` em projetos com pipeline CI que já faz análise similar. Pode gerar conflito de gatekeeping.
- Marcar controles como N/A sem rationale. A spec deve registrar explicitamente por que um controle não se aplica.
- Invocar `@pentester` em todo commit de MICRO. Ele é para features com superfície de ataque real.

## Próximo passo

- [Ficha do @pentester](../4-agentes/pentester.md) — revisão adversarial completa
- [SDD Framework](./sdd-framework.md) — como os gates bloqueiam em findings de segurança
- [Por que ele existe](../1-entender/por-que-existe.md) — Artigo VII da Constitution
