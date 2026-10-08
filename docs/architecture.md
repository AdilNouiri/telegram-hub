# Architecture et choix de conception

## Vue d'ensemble

```
                  ┌──────────────────────────── Telegram Hub (un process Node.js) ───────────────────────────┐
 Telegram ──────▶ │ POST /telegram/<bot>/webhook ─┐                                                           │
  (webhook)       │                               ├─▶ ingest : dédoublonnage ─▶ routage ─▶ file (SQLite) ─┐   │ ──▶ app A (POST signé)
 Telegram ◀────── │ boucle getUpdates (polling) ──┘          │                                           ├──▶│ ──▶ app B
  (polling)       │                                          └─▶ prompts (clics, réponses)               │   │
                  │ /v1 (clé d'app) ─▶ validation ─▶ limiteur de débit ─▶ Bot API                         │   │ ◀── apps (SDK)
                  │ /admin (clé admin), /healthz, alertes                                                │   │
                  └──────────────────────────────────────────────────────────────────────────────────────┘
```

Trois paquets npm workspaces, ESM, TypeScript strict :

- `packages/sdk` : client et récepteur pour les apps, **aucune dépendance** ; il porte aussi le
  protocole (types d'événements, signature) que le gateway importe : une seule définition.
- `packages/gateway` : le service. Dépendances d'exécution : le SDK, rien d'autre. Node 24
  fournit `node:http`, `node:sqlite` (utilisable sans option sur Node 24 : vérifié en
  l'exécutant), `node:crypto`, `fetch`.
- `packages/cli` : `tg-hub`.

Seules dépendances de développement : `typescript` et `@types/node`. Les tests utilisent
`node:test` ; Node exécute directement les sources `.ts` (suppression des types), le build
`tsc` produit `dist/` pour la production et pour le SDK publié.

## Décisions

### Configuration en JSON

Zéro dépendance (pas de parseur YAML), validée à la main avec des messages qui donnent le
chemin de chaque erreur, et toutes les erreurs d'un coup. Le fichier ne contient aucun secret
(noms de variables et empreintes), d'où `HUB_CONFIG_JSON` pour les plateformes où il est plus
simple de tout passer en variable.

### Un mécanisme de routage

Une seule table de routes ordonnée par bot, à clés combinables (`command`, `startPayload`,
`callbackPrefix`, `chat`, `thread`, `update`, plus `access`), au lieu de sous-systèmes séparés
pour les commandes, les boutons, les deep links ou les événements de membres. Deux règles
implicites passent avant la table : les prompts du hub et les réponses à un message envoyé par
une app (le hub enregistre l'app émettrice de chaque message). L'ordre complet est dans
[configuration.md](configuration.md#ordre-de-priorité) et couvert par les tests du routeur.

### Un mécanisme de prompt

Un prompt est un message dont le hub possède les boutons : `callback_data` vaut
`h:<id>:<version>:<index>` (au plus 25 octets, sous la limite de 64). Le mode `persistent` couvre
les flux en plusieurs étapes (choisir un contact, retirer le CC, publier) ; `ask` (un clic) et
`askText` (ForceReply) sont de simples préréglages. Les clics sur une option terminale ferment
le prompt par un `UPDATE … WHERE status = 'open'` dans la même transaction que la mise en file
de l'événement : sur deux clics, un seul passe.

### Une file

Une table `jobs` sert à tout ce qui doit être réessayé : livraisons aux apps (`deliver`) et
envois Telegram différés (`send` : broadcast, alertes). Une `order_key` (app+bot+chat pour les
livraisons, bot+chat pour les envois) garantit qu'un job attend tant qu'un job plus ancien de la
même clé est en attente, y compris pendant ses retries : l'ordre par chat est préservé. Retry :
backoff exponentiel `retryBaseMs × 2^(n-1)` plafonné à `retryMaxMs`, ±20 % d'aléa, dead letter
après `maxDeliveryAttempts`. Les `429` de Telegram replanifient l'envoi après `retry_after`
sans consommer de tentative ; les refus définitifs (4xx) sont marqués `failed` sans retry.

### Ingestion transactionnelle

Pour chaque update : dédoublonnage (`update_id`, puis `callback_query.id`), routage, mise en
file, dans **une** transaction SQLite. Le webhook ne répond 200 qu'après le commit : si le hub
tombe avant, Telegram renvoie l'update et le dédoublonnage absorbe un éventuel doublon. Les
appels Telegram qui suivent (répondre au clic, éditer le message) partent après le commit,
sans retarder la réponse au webhook. En polling, l'offset n'est avancé qu'après le commit.
Un update que le hub ne sait pas traiter (erreur interne au routage ou à la mise en file) est
tout de même marqué comme vu, l'erreur est journalisée et exposée comme dernière erreur du bot
dans `/admin/metrics`, et le webhook répond 200 : Telegram ne le renvoie pas en boucle et la
file du bot continue d'avancer. Seule une panne de stockage laisse l'update sans accusé de
réception.

### Événements signés

HMAC-SHA256 sur `"<timestamp>.<corps>"` avec un secret par app, en-tête `v1=<hex>` ; le préfixe
de version permet de changer d'algorithme plus tard. Le récepteur refuse un horodatage hors
fenêtre (5 min) : une requête capturée ne peut pas être rejouée au-delà. `event.id` (`<bot>:<update_id>`)
est stable d'une livraison à l'autre et sert de clé d'idempotence.

### Limiteur de débit

Espacement par clé : 1 s entre deux messages d'un même chat, 3 s dans un groupe (20/min),
1/30 s par bot. La place dans le chat est réservée d'abord, la place globale seulement au
moment de partir : un chat très actif ne retarde pas les autres. Un appel synchrone attend au
plus `maxWaitMs` (10 s), sinon le hub répond 429 avec `retry_after`. Un `429` de Telegram
pénalise le chat de `retry_after` secondes et l'appel est retenté une fois si l'attente tient
dans le budget.

### Une seule instance

L'état (dédoublonnage, file, prompts, offsets de polling) est dans **un fichier SQLite** tenu
par **un process**. C'est voulu :

- un bot n'a qu'un consommateur d'updates (un webhook ou un `getUpdates`) : multiplier les
  instances du hub recréerait exactement le problème qu'il résout ;
- le dédoublonnage, le verrou des actions terminales et l'ordre de la file reposent sur des
  transactions locales, sans coordination distribuée ;
- la charge d'un hub personnel (quelques bots, quelques dizaines de messages par seconde au
  plus à cause des limites Telegram elles-mêmes) tient largement dans un process.

Ce qui se réplique, ce sont les apps : elles ne parlent qu'en HTTP au hub. Disponibilité : un
redémarrage du hub ne perd rien (Telegram garde les updates non acquittés, la file est
persistante). Sur Railway, un service avec volume ne peut de toute façon pas avoir de réplicas
(https://docs.railway.com/reference/volumes).

### Sécurité

Voir le [README](../README.md#modèle-de-sécurité). Points de conception : comparaisons en temps
constant (hash puis `timingSafeEqual`, donc sans fuite de longueur) ; une app est authentifiée
en comparant son hash à **tous** les hashes ; liste blanche de méthodes Bot API avec un
ensemble de méthodes réservées au hub que la config ne peut pas rouvrir ; le journal masque
les secrets enregistrés et tout motif de token de bot, ainsi que les champs `text`/`caption`.

### Observabilité

Logs JSON sur stdout (un objet par ligne). `/admin/metrics` : compteurs (updates reçus,
doublons, refusés, non routés, événements en file, livraisons, envois, attentes de débit,
alertes), profondeur de file par état, dernier update et dernière erreur par bot, RSS.
`alerts` (optionnel) : le hub envoie lui-même dans un chat les dead letters, les erreurs de
webhook signalées par `getWebhookInfo` (vérifié toutes les 5 min) et les conflits de polling,
au plus une fois par type toutes les 10 minutes.

## Faits Telegram vérifiés

Vérifiés sur les pages officielles le 2026-10-07 (Bot API 10.3, publiée le 24 août 2026).

| fait | valeur | source |
|---|---|---|
| en-tête du secret de webhook | `X-Telegram-Bot-Api-Secret-Token` | https://core.telegram.org/bots/api#setwebhook |
| `secret_token` | 1 à 256 caractères, `A-Z`, `a-z`, `0-9`, `_`, `-` | https://core.telegram.org/bots/api#setwebhook |
| ports de webhook | 443, 80, 88, 8443 | https://core.telegram.org/bots/api#setwebhook, https://core.telegram.org/bots/webhooks |
| TLS du webhook | TLS 1.2 et plus | https://core.telegram.org/bots/webhooks |
| webhook et polling exclusifs | `getUpdates` ne fonctionne pas tant qu'un webhook est défini | https://core.telegram.org/bots/api#getupdates |
| `getUpdates` | `offset` (confirme les updates précédents), `limit` 1-100, `timeout`, `allowed_updates` | https://core.telegram.org/bots/api#getupdates |
| `chat_member` | reçu seulement s'il est demandé explicitement dans `allowed_updates` | https://core.telegram.org/bots/api#update |
| `callback_data` | 1 à 64 octets | https://core.telegram.org/bots/api#inlinekeyboardbutton |
| texte de `sendMessage` | 1 à 4096 caractères après analyse des entités | https://core.telegram.org/bots/api#sendmessage |
| légende | 0 à 1024 caractères | https://core.telegram.org/bots/api#sendphoto |
| `answerCallbackQuery` | obligatoire après un clic, sinon le bouton reste en chargement ; texte 0-200 caractères | https://core.telegram.org/bots/api#answercallbackquery |
| `BotCommand` | `command` 1-32 caractères (minuscules, chiffres, `_`), `description` 1-256 ; 100 commandes max | https://core.telegram.org/bots/api#botcommand, https://core.telegram.org/bots/api#setmycommands |
| deep link | payload jusqu'à 64 caractères `A-Z a-z 0-9 _ -` | https://core.telegram.org/bots/features#deep-linking |
| ForceReply | `force_reply`, `input_field_placeholder` 1-64 caractères, `selective` | https://core.telegram.org/bots/api#forcereply |
| fichiers par URL | 5 Mo pour une photo, 20 Mo pour le reste ; upload multipart 10 Mo / 50 Mo | https://core.telegram.org/bots/api#sending-files |
| téléchargement | `getFile` jusqu'à 20 Mo ; lien `https://api.telegram.org/file/bot<token>/<file_path>` valable au moins 1 h | https://core.telegram.org/bots/api#getfile |
| `sendMediaGroup` | 2 à 10 éléments | https://core.telegram.org/bots/api#sendmediagroup |
| erreurs | `ok`, `description`, `error_code`, `parameters.retry_after` (flood) | https://core.telegram.org/bots/api#making-requests, https://core.telegram.org/bots/api#responseparameters |
| noms de méthodes | insensibles à la casse | https://core.telegram.org/bots/api#making-requests |
| limites de débit | ~1 message/s par chat (rafales courtes tolérées), 20 messages/min par groupe, ~30 messages/s en diffusion (davantage avec les diffusions payantes) | https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this |
| échappement | MarkdownV2 : `_*[]()~\`>#+-=\|{}.!` ; HTML : `<`, `>`, `&`, entités nommées `&lt; &gt; &amp; &quot;` | https://core.telegram.org/bots/api#formatting-options |
| statuts de membre | `creator`, `administrator`, `member`, `restricted`, `left`, `kicked` | https://core.telegram.org/bots/api#chatmember |

### Non vérifié

- **Retrait du clavier par `reply_markup: { "inline_keyboard": [] }`** dans `editMessageText` /
  `editMessageReplyMarkup` : pratique courante, mais la documentation dit seulement que le
  paramètre est optionnel. Si Telegram changeait de comportement, les boutons resteraient
  affichés (sans conséquence sur la sécurité : le prompt est fermé côté hub).
- **Unité de la limite de 4096 « caractères »** : le découpage compte en unités UTF-16 (la
  longueur JavaScript), ce qui ne dépasse jamais 4096 points de code ; la documentation ne
  précise pas l'unité.
- **Limite par groupe** : appliquée comme un espacement de 3 s, ce qui peut laisser passer 21
  messages sur une fenêtre glissante d'exactement 60 s.
