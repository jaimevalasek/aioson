'use strict';

/**
 * The sharing question on the review screen. Shown only when it is due
 * (share.shouldAskConsent), with the exact text that would be sent one click
 * away, and three answers of equal weight: share, not now, never ask. Nothing
 * is pre-selected and declining costs the same click as accepting.
 */

const CONSENT = {
  'pt-BR': {
    title: 'Compartilhar com o aioson.com?',
    body: 'Se você topar, o aioson envia ao aioson.com os números das suas entregas (práticas usadas e resultados) e as suas avaliações já limpas. Serve para mostrar o que funciona melhor para você e para melhorar o aioson para todo mundo.',
    items: [
      'O aioson não envia código, nome do projeto, caminhos, PRD nem textos do seu projeto. Seus comentários vão como aparecem na prévia: sem caminhos, links, e-mails, segredos, números longos, trechos de código e o nome do projeto; o resto, como você escreveu.',
      'A identificação é um número aleatório desta máquina; ele só é ligado à sua conta se você pedir: aioson auth:login ou aioson outcome:share --link.',
      'Você pode desligar (aioson outcome:share --off) ou apagar tudo do servidor (aioson outcome:share --forget) quando quiser.'
    ],
    preview: 'Ver exatamente o que seria enviado ({n} entrega(s) deste projeto)',
    share: 'Compartilhar',
    declined: 'Agora não',
    never: 'Nunca perguntar',
    done_share: 'Compartilhamento ligado. Obrigado! O envio acontece em segundo plano.',
    done_declined: 'Tudo bem, nada foi enviado. Perguntamos de novo uma única vez, daqui a 30 dias.',
    done_never: 'Tudo bem, não vamos perguntar de novo. Nada foi enviado.',
    sharing_on: 'O compartilhamento com o aioson.com está ligado: esta avaliação e os números desta entrega vão para lá, já limpos. Desligar: aioson outcome:share --off',
    footer_on: 'aioson · avaliação local, compartilhada com o aioson.com'
  },
  en: {
    title: 'Share with aioson.com?',
    body: 'If you agree, aioson sends aioson.com the numbers of your deliveries (practices used and results) and your already-scrubbed reviews. It shows what works best for you and improves aioson for everyone.',
    items: [
      'aioson sends no code, project name, path, PRD or text of your project. Your comments go as the preview shows them: without paths, links, e-mails, secrets, long numbers, code snippets and the project name; the rest as you wrote it.',
      'You are identified by a random number of this machine; it is linked to your account only when you ask: aioson auth:login or aioson outcome:share --link.',
      'Turn it off (aioson outcome:share --off) or delete everything from the server (aioson outcome:share --forget) at any time.'
    ],
    preview: 'See exactly what would be sent ({n} delivery(ies) of this project)',
    share: 'Share',
    declined: 'Not now',
    never: 'Never ask',
    done_share: 'Sharing is on. Thank you! Sending happens in the background.',
    done_declined: 'All right, nothing was sent. We will ask once more, in 30 days.',
    done_never: 'All right, we will not ask again. Nothing was sent.',
    sharing_on: 'Sharing with aioson.com is on: this review and this delivery\'s numbers go there, already scrubbed. Turn it off: aioson outcome:share --off',
    footer_on: 'aioson · local review, shared with aioson.com'
  }
};

function consentStrings(locale) {
  return String(locale || '').toLowerCase().startsWith('pt') ? CONSENT['pt-BR'] : CONSENT.en;
}

/** The consent panel, or '' when the question is not due. `esc` escapes text. */
function consentMarkup(view, esc) {
  if (!view.consent) return '';
  const C = consentStrings(view.locale);
  return `<section class="card consent" id="consent" aria-labelledby="consent-title">
<h2 id="consent-title">${esc(C.title)}</h2>
<p>${esc(C.body)}</p>
<ul>${C.items.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>
<details><summary>${esc(C.preview.replace('{n}', String(view.consent.deliveries)))}</summary><pre>${esc(view.consent.markdown)}</pre></details>
<div class="consent-actions" role="group" aria-label="${esc(C.title)}">
<button type="button" data-consent="share">${esc(C.share)}</button>
<button type="button" data-consent="declined">${esc(C.declined)}</button>
<button type="button" data-consent="never">${esc(C.never)}</button>
</div>
<p class="consent-msg" id="consent-msg" role="status" aria-live="polite"></p>
</section>`;
}

module.exports = { consentStrings, consentMarkup, CONSENT };
