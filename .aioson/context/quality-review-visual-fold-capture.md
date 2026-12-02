# Revisão da captura indicada pelo alerta de densidade

O que conferir na segunda passada é simples. Se o relatório indicar um vazio depois da rolagem, a imagem que ele cita deve mostrar aquele trecho em tamanho de tela.

## O que mudou

Antes da correção, o verificador detectava a segunda tela vazia e encaminhava o revisor para a imagem da abertura. O runtime agora conserva o PNG que o Chromium já produziu ao amostrar a segunda ou a terceira tela. Ele confirma a posição da rolagem e vincula ao aviso somente a imagem correspondente. Se a página impedir essa captura, o aviso registra a indisponibilidade. [Runtime visual](../../src/lib/visual-runtime.js)

O verificador registra o arquivo e seu tamanho no relatório. A execução completa da matriz de uma feature preserva as imagens citadas e remove da pasta gerenciada as capturas de execuções anteriores que perderam a referência. Uma medição com capturas habilitadas gera até um detalhe extra por rota desktop sinalizada. No modo de página inteira, o inventário informa `mixed` quando inclui também esse recorte. O alerta de densidade continua consultivo, porque o espaço pode ser intencional. [Verificador](../../src/commands/verify-artifact.js) · [Contrato do protótipo](../../template/.aioson/docs/briefing/prototype-and-delegation.md)

## Evidência observada no Chromium

Cada página de teste tem três seções. A abertura é azul. O trecho propositalmente vazio é branco. As capturas abaixo foram geradas localmente e podem ser regeneradas.

| Caso | Ocupação das três telas no desktop | Imagens para comparar |
| --- | --- | --- |
| A segunda tela está vazia | 100%, 0%, 100% | [Abertura](../runtime/review-visual-fold-capture/fold-2/shots/entry-desktop.png) · [Trecho indicado](../runtime/review-visual-fold-capture/fold-2/shots/entry-desktop.fold-2.png) |
| A terceira seção está vazia e tem 70% da altura da janela, com rolagem suave habilitada | 100%, 100%, 0% | [Abertura](../runtime/review-visual-fold-capture/fold-3/shots/entry-desktop.png) · [Trecho indicado](../runtime/review-visual-fold-capture/fold-3/shots/entry-desktop.fold-3.png) |

As quatro imagens de desktop medem 1280 × 800 px. O pixel central da abertura é RGB(21, 62, 82). O pixel central de cada detalhe é branco, RGB(255, 255, 255). No segundo caso, o topo do recorte mostra o fim da seção anterior, pois o navegador chegou ao fim da página.

Em 2 de dezembro de 2026, os 49 testes focados de runtime visual, densidade e ciclo das evidências passaram. O comando `npm run ci` terminou com código zero. A suíte principal registrou 7.012 testes aprovados e 7 ignorados. A análise estática registrou zero achados novos.

## Achados da segunda passada

A segunda passada rodou cinco páginas de diagnóstico no Chromium e encontrou dois defeitos, ambos corrigidos no runtime.

| Página | Antes | Depois |
| --- | --- | --- |
| Duas telas pintadas e um rodapé de 10% da janela | `fold 3 is 100% empty`, com uma captura que mostrava a seção pintada | Duas telas medidas, nenhum aviso |
| Duas telas pintadas e uma faixa pintada de 40% da janela | Terceira tela com 40% de ocupação | Duas telas medidas, nenhum aviso |
| Terceira seção vazia com 70% da janela | Aviso sem dizer que o recorte começa na tela anterior | O aviso informa `the page ends 70% into fold 3, so its capture opens on the end of fold 2` |
| Rota recapturada com `--route=` ou `--screenshot-dir=` depois de corrigida | O detalhe antigo ficava na pasta | O detalhe antigo sai junto com a nova captura |

A ocupação de cada tela era dividida pela janela inteira, mesmo quando a página terminava no meio dela. Agora a conta usa só o trecho que a página alcança, e um resto menor que meia janela não conta como tela. As fotos de densidade seguem as mesmas telas. A limpeza do detalhe antigo acontece no momento da captura da rota, porque somente a execução completa da matriz varria a pasta.

Depois dessas correções, `npm run ci` terminou com código zero: 7.015 testes aprovados, 7 ignorados e zero achados novos na análise estática.

## Como conferir

- [ ] Abrir cada par de imagens e conferir que o trecho indicado corresponde ao número da tela no [primeiro relatório](../runtime/review-visual-fold-capture/fold-2/report.json) e no [segundo relatório](../runtime/review-visual-fold-capture/fold-3/report.json).
- [ ] Conferir que cada relatório lista três arquivos, a abertura no desktop, a abertura no celular e o detalhe no desktop.
- [ ] Rodar o teste abaixo. Ele compara os bytes do PNG e cobre a troca de tela sinalizada, a limpeza da evidência anterior, a página inteira, a captura desativada e a rolagem impedida. Também cobre a prioridade da primeira tela e as exceções para superfícies de operação e para o registro visual `Quiet`. [Teste de regressão](../../tests/visual-craft-weight-density.test.js)

```sh
node --test --test-name-pattern="later-fold warnings" tests/visual-craft-weight-density.test.js
```

### Como recriar as imagens em outro checkout

O exemplo em PowerShell deve ser executado na raiz do repositório, com Playwright e Chromium disponíveis. Ele cria páginas de diagnóstico e grava os arquivos referenciados acima em `.aioson/runtime/`.

```powershell
$reviewRoot = '.aioson/runtime/review-visual-fold-capture'
foreach ($fold in 2, 3) {
  $caseDir = Join-Path $reviewRoot "fold-$fold"
  New-Item -ItemType Directory -Path $caseDir -Force | Out-Null
  $sections = if ($fold -eq 2) { '<section></section><section class="ink"><h2>Obras</h2></section>' } else { '<section class="ink"><h2>Obras</h2></section><section style="height:70vh"></section>' }
  $html = @"
<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gravuras</title>
<style>*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:white;color:#111;font-family:Arial,sans-serif}section{height:100vh;padding:32px}.opening{background:#153e52;color:white}.ink{background:#632d47;color:white}h1,h2{margin:0}</style>
<main><section class="opening"><h1>Gravuras em madeira</h1></section>$sections</main></html>
"@
  Set-Content -Encoding utf8 -Path "$caseDir/index.html" -Value $html
  node bin/aioson.js verify:artifact . --kind=visual "--file=$caseDir/index.html" --runtime --screenshots "--screenshot-dir=$caseDir/shots" --surface-mode=brand --advisory --no-persist --json |
    Set-Content -Encoding utf8 -Path "$caseDir/report.json"
}
```
