# `aioson system:publish` — Publicar apps no marketplace

Como devs publicam apps via CLI no aioson.com para que clientes possam
instalar via aioson-play.

---

## Comando

```bash
aioson system:publish [dir] [opções]
```

`[dir]` é o caminho da pasta do app (default: `.`). A pasta precisa ter
`system.json` (manifesto) + `package.json` na raiz.

### Opções

| Flag | Efeito |
|------|--------|
| `--private` | Sem efeito: só imprime um aviso. App novo sempre entra como Privado; o acesso (Privado, Grátis, Beta ou Pago) é definido no admin do aioson.com (Apps da loja) |
| `--paid` | Sem efeito: só imprime um aviso e não exige preço no `system.json`. O acesso é definido no admin do aioson.com (Apps da loja) |
| `--invite="email1,email2,..."` | Emails autorizados a instalar quando privado |
| `--build` | Roda o `build_command` e publica a saída compilada mais arquivos necessários em runtime (por exemplo `package.json`, `vite.config.*` e `.aioson/squads/`, sem o que o uso dos squads gravou ali: sessões, memória, anexos e contas dos conectores). Exclui `src/`, sourcemaps e testes; transforma JS/JSX e TypeScript de runtime/config antes de empacotar. Pastas de saída fora de `dist/build/out/.next` entram por `"build_output_dirs"` no `system.json`. Falha se código não puder ser protegido, um segredo reconhecido aparecer no pacote, algum arquivo elegível for omitido por erro, ou a entrada básica de `start` estiver ausente |
| `--protection=standard\|max` | Com `--build`: `standard` (padrão) minifica todo JS com Terser, inclusive bundles de frontend; `max` também ofusca todo JS com `javascript-obfuscator`, carregado do `node_modules` do app com versão exata (`npm i -D -E --ignore-scripts javascript-obfuscator`). `max` pode aumentar o pacote e o custo em runtime |
| `--allow-raw-source` | Com `--build`: permite publicar código TS/JS/JSX que não pôde ser protegido. Reduz deliberadamente a proteção; não desativa o bloqueio de segredos reconhecidos nem de arquivos omitidos por erro |
| `--dry-run` | Roda o build, lista todos os arquivos coletados e retorna erro se houver falha de proteção, coleta ou `start`. Não precisa de login e não envia o ZIP |
| `--images-only` | Reenvia só a capa e a galeria declaradas no `system.json` (`cover`, `gallery`), sem pacote e sem versão nova. É o comando que a CLI indica quando uma imagem falha depois de a versão ser aceita |

### Capa, galeria e novidades da Loja

```json
{
  "cover": "store/capa.png",
  "gallery": ["store/tela-1.png", "store/tela-2.jpg"],
  "release_notes": "Novo painel.\nCorrige a exportação."
}
```

- `cover`/`gallery`: arquivos dentro da pasta do app (jpg, png ou webp, até 5 MB cada, galeria até 10). Arquivo fora da pasta, inexistente, de outro formato ou grande demais é recusado antes de publicar. Capa fora de 16:9 ou menor que 1280×720 e galeria acima de 1920 px de largura só geram aviso.
- As imagens vão depois que a versão é aceita: cada uma em `POST /api/store/systems/{slug}/images` (bytes crus) e o conjunto em `POST /api/store/systems/{slug}/images/commit`. O site troca capa + galeria do app inteiro; publish sem `cover`/`gallery` mantém as imagens atuais. Declarar só `cover` (ou só `gallery`) gera aviso: a outra parte fica vazia na Loja. A mesma imagem duas vezes (ou a capa repetida na galeria) é recusada antes de publicar. Falha de envio deixa a versão publicada e o conjunto anterior no lugar, e o comando termina com código de saída 3 (versão publicada, imagens não).
- `release_notes`: texto simples até 5.000 caracteres, gravado na versão publicada e mostrado na página do app no Play.

### Emails autorizados (privates)

Aceita 2 formas, com flag tendo precedência sobre o manifest:

```bash
aioson system:publish ./meu-app --private \
  --invite="cliente1@empresa.com, cliente2@empresa.com"
```

Ou declarado no `system.json`:

```json
{
  "slug": "meu-app",
  "name": "Meu App",
  "version": "1.0.0",
  "authorized_emails": ["cliente1@empresa.com", "cliente2@empresa.com"]
}
```

A lista é normalizada (lowercase, trim, dedup, validação básica de `@`).

---

## Fluxo no servidor

`POST https://aioson.com/api/store/systems/publish` recebe:

```json
{
  "kind": "aioson.store.system",
  "slug": "meu-app",
  "version": "1.0.0",
  "files": { "system.json": "...", "package.json": "...", "src/...": "..." },
  "manifest": { ... },
  "visibility": "private",
  "paid": false,
  "authorizedEmails": ["cliente1@empresa.com"],
  "workspaceSlug": null
}
```

Server-side (`storePublishSystem` em `aioson-com/lib/store.ts`):
1. Cria/atualiza `System`. `visibility` e `paid` do corpo são ignorados: app
   novo nasce `PRIVATE` e uma nova versão mantém o acesso, o nível e o status
   anteriores. O acesso muda só no admin do aioson.com (Apps da loja)
2. Cria nova `SystemVersion` com `manifestJson` + `filesJson` + `packageHash`
3. Quando privado: sincroniza tabela `SystemInvitee` (delete-then-insert)
4. Retorna `{ ok, slug, version, packageHash, inviteeCount, quarantined, accessManagedInAdmin }`.
   Quando o servidor também informa se o app é novo (`created`, `isNew` ou
   `isUpdate`), o CLI imprime "App novo publicado como Privado" ou "Nova versão
   X publicada"

---

## Como o cliente instala

Pelo aioson-play instalado:

1. Login com email autorizado
2. HomePage → Loja
3. App aparece (filtrado por `getMarketplaceForUser`: visibilidade + invitee)
4. Click no card → `POST /api/store/systems/install` → `storeInstallSystem`
   valida visibilidade + invitee → devolve files+manifest
5. Aioson-play extrai em `apps/{slug}/`

---

## Doc relacionada

- `aioson-com/docs/apps-publish-install-spec.md` — spec consolidada do flow
- `aioson-play/docs/aioson-app-developer-guide.md` §9 — visão do dev de app
- `aioson-play/docs/dev-link-install.md` — alternativa pra dev (symlink)
