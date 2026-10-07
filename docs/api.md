# SDK et API HTTP

Le SDK (`@telegram-hub/sdk`) est une fine couche au-dessus de l'API HTTP ; une app écrite dans
un autre langage peut appeler l'API directement (dernière partie de ce document).

## Le client

```ts
import { createTelegramHub } from "@telegram-hub/sdk";

const hub = createTelegramHub({
  url: "https://hub.example.com",          // adresse du hub
  appKey: process.env.HUB_APP_KEY!,        // clé de l'app (le hub n'en connaît que le hash)
  signingSecret: process.env.HUB_SIGNING_SECRET, // seulement pour recevoir des événements
  bot: "ops",                              // bot par défaut ; chaque appel peut passer `bot`
});
```

| méthode | rôle |
|---|---|
| `send({ chatId, text, parseMode?, threadId?, replyToMessageId?, silent?, buttons?, replyMarkup?, extra? })` | `sendMessage` ; texte brut de plus de 4096 caractères découpé par le hub (la dernière partie est renvoyée) |
| `edit({ chatId, messageId, text, … })` | `editMessageText` |
| `answer({ callbackQueryId, text?, showAlert? })` | `answerCallbackQuery` pour les boutons propres à l'app |
| `sendPhoto` / `sendDocument({ chatId, file, caption?, … })` | par URL HTTPS ou `file_id` |
| `deleteMessage({ chatId, messageId })` | `deleteMessage` |
| `call(method, params, bot?)` | toute méthode autorisée, paramètres Bot API bruts (`sendMediaGroup`, `sendChatAction`, `pinChatMessage`…) |
| `prompt({ chatId, text, options \| input, mode?, ttlSeconds?, role?, metadata?, … })` | message d'action générique (voir plus bas) |
| `ask({ chatId, text, options })` | question à boutons, réponse unique |
| `askText({ chatId, text, placeholder? })` | question à réponse libre (ForceReply) |
| `updatePrompt(id, { text?, options? })` / `closePrompt(id, { text? })` / `getPrompt(id)` | faire évoluer ou clore un prompt |
| `broadcast({ chatIds, params, method? })` / `getBroadcast(id)` | envoi à plusieurs chats via la file, résultat par chat |
| `downloadFile(fileId)` | télécharge un fichier reçu (le token reste dans le hub) |
| `verifyAndParse(headers, rawBody)` | vérifie et décode un événement |

`buttons` est un raccourci pour un clavier inline : `[[{ text: "Valider", data: "rv:ok:42" }, { text: "Doc", url: "https://…" }]]`.
`replyMarkup` accepte tel quel un clavier inline, un clavier de réponse (`keyboard`), `remove_keyboard` ou `force_reply`.

Les erreurs sont des `HubApiError` (`status`, `description`, `retryAfter` en secondes pour un 429).

Échappement pour `parse_mode` : `escapeHtml`, `escapeMarkdownV2`, `escapeMarkdownV2Code`,
`escapeMarkdownV2Url` (règles de https://core.telegram.org/bots/api#formatting-options).

## Recevoir les événements

Le hub fait un `POST` JSON vers `deliveryUrl` avec :

| en-tête | contenu |
|---|---|
| `x-hub-timestamp` | secondes Unix de l'envoi |
| `x-hub-signature` | `v1=` + HMAC-SHA256 hexadécimal de `"<timestamp>.<corps brut>"` avec le secret de l'app |
| `x-hub-event-id` | identifiant stable de l'événement |
| `x-hub-event-type` | `message`, `command`, `callback`, `answer` ou `member` |

Toute réponse 2xx vaut accusé de réception ; sinon le hub réessaie (backoff exponentiel), puis
met l'événement en dead letter. Le SDK vérifie la signature **sur le corps brut** et refuse un
horodatage à plus de 5 minutes (`toleranceSeconds`).

```ts
import { nodeHandler, expressHandler, fetchHandler } from "@telegram-hub/sdk";

// node:http
http.createServer(nodeHandler({ signingSecret }, onEvent));

// Express : le corps doit rester brut sur cette route
app.post("/telegram/events", express.raw({ type: "application/json" }), expressHandler({ signingSecret }, onEvent));

// fetch (Hono, Bun, Deno, routes Next.js…) : (Request) => Promise<Response>
export const POST = fetchHandler({ signingSecret }, onEvent);
```

Le gestionnaire répond 200 quand `onEvent` se termine, 401 si la signature est fausse, 500 si
`onEvent` lève une erreur (le hub réessaiera). `express.raw` : https://expressjs.com/en/api/express/

### Types d'événements

Champs communs : `id`, `type`, `bot`, `updateId`, `receivedAt`, `chat`, `from`, `threadId`
(sujet de forum), `update` (l'update Telegram brut).

| `type` | champs | origine |
|---|---|---|
| `message` | `message`, `text` (texte ou légende), `files`, `edited`, `replyToMessageId` | message ou message édité |
| `command` | `command` (minuscules, sans `/` ni `@bot`), `args` (payload pour `/start`), `message`, `files`, `edited` | `/commande` |
| `callback` | `callbackQueryId`, `data`, `messageId`, `callbackQuery` | bouton de l'app (préfixe routé) ; l'app doit appeler `answer` |
| `answer` | `promptId`, `kind` (`button`/`text`), `option`, `text`, `message`, `files`, `promptMessageId`, `closed`, `metadata` | réponse à un prompt ; le hub a déjà répondu au clic |
| `member` | `scope` (`bot` = le bot lui-même ajouté/retiré/bloqué, `user`), `member`, `oldStatus`, `newStatus`, `change` | `my_chat_member` / `chat_member` |

`files` décrit les pièces jointes (`kind`, `fileId`, `fileUniqueId`, `fileSize`, `fileName`,
`mimeType`) ; le contenu se récupère avec `hub.downloadFile(fileId)`.

### Livraison au moins une fois : idempotence

Un même événement peut arriver deux fois (une réponse perdue entre l'app et le hub suffit).
`event.id` est **stable** : il vaut `<bot>:<update_id>` et ne change pas d'une livraison à
l'autre. Pour une action qui ne doit se produire qu'une fois (facturation, publication) :

- **recommandé** : écrire `event.id` dans une table à clé unique **dans la même transaction**
  que l'effet ; un doublon échoue sur la contrainte et ne fait rien ;
- **simple** (un seul process) : `runOnce(memoryIdempotencyStore(), event.id, handler)` ; ne
  protège pas entre redémarrages ni entre réplicas ;
- côté hub, un clic terminal ferme le prompt de façon atomique : un double clic ne produit
  qu'un seul événement `answer` (les doublons d'update et de `callback_query.id` sont aussi
  écartés).

## Prompts : messages d'action

Un prompt est un message dont le hub gère les boutons. Chaque clic revient à l'app qui a créé
le prompt sous forme d'événement `answer`, et le hub répond lui-même au clic (`answerCallbackQuery`).

```ts
const { promptId } = await hub.prompt({
  chatId,
  text: "Lot 42 : 120 articles, 3 % indisponibles",
  mode: "persistent",                     // reste ouvert jusqu'à une action terminale, closePrompt ou le TTL
  options: [
    [{ label: "Choisir un contact", value: "pick" }, { label: "Retirer le CC", value: "reset" }],
    [{ label: "Publier", value: "post", terminal: true, role: "admin" }, { label: "Rejeter", value: "reject", terminal: true }],
    [{ label: "Télécharger", url: "https://example.com/export.csv" }],
  ],
  metadata: { job: 42 },                  // renvoyé dans chaque événement answer
  ttlSeconds: 86400,
});

// en réaction à un clic : modifier le texte et/ou les boutons
await hub.updatePrompt(promptId, { text: "Lot 42…\nCC : @contact", options: [...] });
await hub.closePrompt(promptId, { text: "Publié" });
```

- `mode: "once"` (défaut, et ce que fait `ask`) : le premier clic ferme le prompt ;
  `"persistent"` : chaque clic est livré, seules les options `terminal: true` ferment.
- Une action terminale ferme le prompt **avant** de livrer l'événement (mise à jour
  conditionnelle en base) : deux clics simultanés ne produisent qu'un événement. Le hub ajoute
  « → choix (prénom) » au message et retire les boutons.
- Remplacer les boutons incrémente une version encodée dans `callback_data` : un clic sur un
  ancien clavier est refusé (« Ce message a changé, réessayez. »).
- `role` (sur une option ou tout le prompt) réserve le clic aux membres d'un rôle du bot.
- `askText` / `input: { placeholder }` envoie un ForceReply ; la réponse de l'utilisateur à
  ce message arrive en `answer` de `kind: "text"`.
- Prompt expiré : le clic reçoit « Cette question a expiré. » ; le hub retire les boutons.

## Broadcast

```ts
const { broadcastId } = await hub.broadcast({ chatIds: [111, 222, -100333], params: { text: "Maintenance à 22 h" } });
const status = await hub.getBroadcast(broadcastId); // { total, pending, sent, failed, results: [{ chatId, status, messageId?, error? }] }
```

Chaque envoi passe par la file persistante : limites de débit respectées, ordre conservé par
chat, `429` réessayés après `retry_after`, refus définitifs (bot bloqué, chat introuvable)
rapportés en `failed` sans retry.

## NestJS (sans dépendance Nest dans le SDK)

```ts
// main.ts : garder le corps brut (https://docs.nestjs.com/faq/raw-body)
const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });

// telegram-hub.provider.ts
import { createTelegramHub, type TelegramHub } from "@telegram-hub/sdk";
export const TELEGRAM_HUB = Symbol("TELEGRAM_HUB");
export const telegramHubProvider = {
  provide: TELEGRAM_HUB,
  useFactory: (): TelegramHub =>
    createTelegramHub({ url: process.env.HUB_URL!, appKey: process.env.HUB_APP_KEY!, signingSecret: process.env.HUB_SIGNING_SECRET!, bot: "ops" }),
};

// telegram-events.controller.ts
import { Controller, HttpCode, Inject, Post, Req, UnauthorizedException, type RawBodyRequest } from "@nestjs/common";
import type { Request } from "express";
import { HubSignatureError, type HubEvent, type TelegramHub } from "@telegram-hub/sdk";

@Controller("telegram")
export class TelegramEventsController {
  constructor(@Inject(TELEGRAM_HUB) private readonly hub: TelegramHub, private readonly approvals: ApprovalsService) {}

  @Post("events")
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>) {
    let event: HubEvent;
    try {
      event = this.hub.verifyAndParse(req.headers, req.rawBody ?? Buffer.alloc(0));
    } catch (error) {
      if (error instanceof HubSignatureError) throw new UnauthorizedException();
      throw error;
    }
    if (event.type === "answer") await this.approvals.resolve(event.id, event.metadata, event.option?.value);
    return { ok: true };
  }
}
```

Le SDK est un module ESM sans `await` de premier niveau : un projet Nest compilé en CommonJS le
charge avec `require()` sur Node 24 (le test `packaging` du dépôt le vérifie). Côté TypeScript,
utilisez `"module": "nodenext"` pour que l'import d'un paquet ESM depuis du CommonJS soit accepté.

## API HTTP

Authentification : `Authorization: Bearer <clé d'app>`. Réponses au format de la Bot API :
`{ "ok": true, "result": … }` ou `{ "ok": false, "error_code": 400, "description": "…", "parameters": { "retry_after": 3 } }`.

| méthode et chemin | rôle |
|---|---|
| `POST /v1/bots/<bot>/<méthode>` | appel Bot API (JSON) ; méthodes permises : `sendMessage`, `editMessageText`, `editMessageCaption`, `editMessageReplyMarkup`, `editMessageMedia`, `answerCallbackQuery`, `sendPhoto`, `sendDocument`, `sendVideo`, `sendAudio`, `sendVoice`, `sendAnimation`, `sendMediaGroup`, `sendLocation`, `sendChatAction`, `copyMessage`, `forwardMessage`, `deleteMessage`, `pinChatMessage`, `unpinChatMessage`, `getChat`, plus `options.extraMethods` |
| `POST /v1/bots/<bot>/prompts` | créer un prompt (corps : voir `prompt()`) |
| `GET /v1/prompts/<id>` | état d'un prompt de l'app |
| `PATCH /v1/prompts/<id>` | `{ text?, parseMode?, options? }` |
| `POST /v1/prompts/<id>/close` | `{ text?, parseMode? }` |
| `POST /v1/bots/<bot>/broadcasts` | `{ chatIds, params, method? }` |
| `GET /v1/broadcasts/<id>` | résultat par chat |
| `GET /v1/bots/<bot>/files/<file_id>` | contenu du fichier (`application/octet-stream`), 20 Mo max |

Codes : 400 requête invalide (texte vide, `callback_data` hors préfixe ou > 64 octets…),
401 clé absente ou fausse, 403 bot, méthode ou chat non autorisé, 404 inconnu, 409 prompt déjà
fermé, 429 limite de débit (avec `retry_after`), 502 Telegram injoignable. Les erreurs de
Telegram sont renvoyées avec leur code et leur description.

### Administration

`Authorization: Bearer $HUB_ADMIN_KEY`.

| chemin | rôle |
|---|---|
| `GET /healthz` | sans authentification ; vérifie aussi la base |
| `GET /admin/metrics` | compteurs, profondeur de file par état, dernière erreur et dernier update par bot, mémoire |
| `GET /admin/bots` | `getMe` et `getWebhookInfo` de chaque bot |
| `POST /admin/bots/<bot>/webhook` | (ré)enregistrer le webhook (`setWebhook`) |
| `DELETE /admin/bots/<bot>/webhook?drop_pending_updates=true` | supprimer le webhook |
| `POST /admin/bots/<bot>/commands` | publier les commandes décrites (`setMyCommands`) |
| `GET /admin/jobs?status=dead&app=<app>&limit=50&payload=true` | jobs par état (`pending`, `done`, `failed`, `dead`) ; contenu seulement avec `payload=true` |
| `POST /admin/jobs/replay` | `{ "id": 12 }`, `{ "app": "ops-api" }` ou `{}` (toutes les dead letters) |

La CLI `tg-hub` enveloppe ces appels (`HUB_URL`, `HUB_ADMIN_KEY`) : `tg-hub bots`,
`tg-hub webhook set ops`, `tg-hub queue`, `tg-hub replay --app ops-api`, `tg-hub metrics`.
