# Configuration

Le hub lit un fichier JSON (`HUB_CONFIG`, par défaut `hub.config.json`) ou la même
configuration directement dans la variable `HUB_CONFIG_JSON`. Le fichier ne contient **aucun
secret** : des noms de variables d'environnement et des empreintes SHA-256, rien d'autre. Il
peut donc être versionné.

Toute erreur est signalée au démarrage avec son chemin, toutes à la fois :

```
invalid hub configuration:
  - bots.ops.routes[0].command[0]: must match /^[a-z0-9_]{1,32}$/
  - bots.ops.routes[2].app: unknown app "ghost"
  - environment: missing variable(s): OPS_BOT_TOKEN
```

Vérification hors ligne : `tg-hub check-config hub.config.json` (ajouter `--skip-env` pour
ne contrôler que la structure, sans les variables d'environnement).

## Cas minimal : une app qui envoie seulement

```json
{
  "bots": { "notify": { "tokenEnv": "NOTIFY_BOT_TOKEN" } },
  "apps": { "billing": { "keySha256": "<hash>", "bots": ["notify"] } }
}
```

## Référence

```jsonc
{
  "publicUrl": "https://hub.example.com",   // URL publique HTTPS du hub ; requise pour le mode webhook
  "transport": "webhook",                   // défaut pour tous les bots : webhook si publicUrl, sinon polling
  "bots": {
    "<bot>": {                              // [a-z0-9_-], 32 caractères max ; apparaît dans les URL
      "tokenEnv": "OPS_BOT_TOKEN",          // variable qui contient le token BotFather
      "transport": "polling",               // optionnel, remplace le défaut pour ce bot
      "access": {                           // optionnel : qui peut parler au bot
        "chats": [111, -1001234567890],     //   chats autorisés (privé = id de l'utilisateur)
        "users": [222],                     //   utilisateurs autorisés…
        "roles": ["admin"]                  //   …ou membres de ces rôles
      },
      "roles": { "admin": [111] },          // rôles : nom -> ids d'utilisateurs Telegram
      "routes": [ /* voir plus bas, l'ordre compte */ ]
    }
  },
  "apps": {
    "<app>": {
      "keySha256": "<64 hex>",              // empreinte de la clé d'app (tg-hub new-key)…
      "keyEnv": "APP_KEY",                  // …ou la clé elle-même dans une variable (l'un ou l'autre)
      "bots": ["ops"],                      // bots que l'app peut utiliser (envoi et réception)
      "deliveryUrl": "https://app/events",  // optionnel : où livrer les événements
      "signingSecretEnv": "APP_SIGNING_SECRET" // requis avec deliveryUrl ; secret HMAC partagé (32+ car.)
    }
  },
  "alerts": { "bot": "ops", "chatId": 111, "threadId": 7 }, // optionnel : où le hub signale ses pannes
  "options": {                              // tout est optionnel ; valeurs par défaut :
    "maxDeliveryAttempts": 10,              // tentatives avant dead letter
    "retryBaseMs": 2000,                    // premier délai de retry, doublé à chaque essai (±20 %)
    "retryMaxMs": 900000,                   // plafond du délai (15 min)
    "deliveryTimeoutMs": 10000,             // délai max d'une livraison à une app
    "promptTtlSeconds": 86400,              // durée de vie par défaut d'un prompt
    "maxPromptTtlSeconds": 604800,          // plafond (7 jours)
    "maxDownloadBytes": 20971520,           // 20 Mo, la limite de getFile
    "retentionDays": 7,                     // historique conservé (dédoublonnage, jobs terminés, réponses)
    "extraMethods": ["sendPoll"],           // méthodes Bot API supplémentaires permises aux apps
    "rateLimits": { "perChatPerSecond": 1, "perGroupPerMinute": 20, "globalPerSecond": 30, "maxWaitMs": 10000 }
  }
}
```

Une configuration complète (plusieurs apps par bot, plusieurs bots par app, une app
send-only) : [`examples/hub.config.example.json`](../examples/hub.config.example.json).

## Routes

Une route associe des **clés de correspondance** à une ou plusieurs apps. Toutes les clés
présentes doivent correspondre (ET logique). Une route sans clé attrape tout.

| clé | correspond à |
|---|---|
| `command` | une commande (`/status`, `/status@monbot`), nom ou liste de noms, en minuscules |
| `description` | pas une clé : publie la commande dans le menu du bot (`setMyCommands`) |
| `startPayload` | un deep link `/start <payload>` dont le payload commence par cette valeur |
| `callbackPrefix` | un clic dont `callback_data` vaut `<préfixe>` ou commence par `<préfixe>:` |
| `chat` | un id de chat ou une liste |
| `thread` | un sujet de forum (`message_thread_id`) ou une liste |
| `update` | un type d'update : `message`, `edited_message`, `callback_query`, `my_chat_member`, `chat_member` |
| `access` | pas une clé : condition d'accès (`chats`, `users`, `roles`) de la route |
| `app` | l'app destinataire, ou une liste d'apps (chacune reçoit l'événement) |

### Ordre de priorité

Pour chaque update, la première règle qui s'applique gagne :

1. **`access` du bot** : un chat ou un utilisateur hors liste est ignoré (journalisé en debug).
2. **Prompts du hub** : un clic sur un bouton de prompt (`callback_data` en `h:…`) ou une
   réponse à un prompt texte ouvert va à l'app qui a créé le prompt.
3. **Réponse à un message d'app** : un message (hors commande) qui répond à un message envoyé
   par une app via le hub revient à cette app (`replyToMessageId` dans l'événement), tant que
   l'envoi a moins de `retentionDays` jours.
4. **Routes**, dans l'ordre du fichier. Si la première route qui correspond a un `access` que
   l'update ne satisfait pas, l'update est ignoré : il ne « tombe » pas sur la route suivante.
5. Rien ne correspond : ignoré (journalisé en debug). Un clic ignoré reçoit quand même un
   `answerCallbackQuery`, sinon le bouton reste en chargement côté utilisateur.

Placez donc les routes spécifiques avant les routes générales, et la route attrape-tout
(`{ "app": "…" }`) en dernier.

### Contrôle d'accès

- `access.chats` limite le chat ; `access.users` et `access.roles` limitent l'utilisateur
  (être dans l'une **ou** l'autre liste suffit). Si les deux sont présents, les deux conditions
  s'appliquent.
- Le même `access` de bot limite les **envois** : une app ne peut écrire qu'aux chats listés
  (et aux conversations privées des utilisateurs listés).
- Les boutons de prompt peuvent exiger un rôle (`role` sur l'option ou sur le prompt) : utile
  pour réserver une action facturable à un administrateur.

### `callback_data` des apps

Une app qui envoie ses propres boutons doit préfixer `callback_data` par un `callbackPrefix`
routé vers elle (`"rv:approve:42"`) ; le hub refuse les autres (400) et les données de plus de
64 octets (limite de Telegram). Le préfixe `h` est réservé aux prompts du hub.

## Variables d'environnement

| variable | rôle |
|---|---|
| `HUB_CONFIG` | chemin du fichier de config (défaut `hub.config.json`) |
| `HUB_CONFIG_JSON` | configuration complète en ligne (prioritaire sur `HUB_CONFIG`) |
| `HUB_DB_PATH` | fichier SQLite (défaut `data/hub.sqlite`) |
| `HUB_PORT` / `PORT` | port HTTP (défaut 8080 ; `PORT` est celui qu'injecte Railway) |
| `HUB_HOST` | interface d'écoute (défaut `0.0.0.0`) |
| `HUB_LOG_LEVEL` | `debug`, `info` (défaut), `warn`, `error` |
| `HUB_TRANSPORT` | force `polling` ou `webhook` pour tous les bots (pratique en local) |
| `HUB_ADMIN_KEY` | clé de l'API d'admin, 32+ caractères ; sans elle, `/admin` est désactivé |
| `HUB_WEBHOOK_SECRET` | secret maître (32+ car.) dont dérive le `secret_token` de chaque bot ; requis en mode webhook |
| `HUB_TELEGRAM_API_URL` | URL de la Bot API (défaut `https://api.telegram.org`), pour un serveur Bot API local |
| *`tokenEnv`* | un token par bot |
| *`signingSecretEnv`* | un secret de signature par app qui reçoit des événements |
| *`keyEnv`* | la clé d'une app, si elle n'est pas donnée par `keySha256` |

Node 24 lit un fichier `.env` sans dépendance : `node --env-file=.env packages/gateway/dist/main.js`.
