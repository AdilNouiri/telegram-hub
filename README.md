# Telegram Hub

Une passerelle unique entre Telegram et tes projets. Le hub possède les bots (tokens,
webhooks, polling), reçoit tous les updates, les route vers la bonne application et
envoie les messages pour le compte des applications. Chaque projet s'intègre en quelques
lignes avec le SDK TypeScript, sans réécrire la gestion de bot à chaque fois.

```
 Telegram ──webhook / long polling──▶  Telegram Hub  ──événements signés (HMAC)──▶  app A, app B…
          ◀──── Bot API (token) ─────  (un process, ◀──── API /v1 (clé d'app) ─────  (SDK)
                                         SQLite)
```

Ce que le hub règle :

- **un seul consommateur par bot** : un webhook (ou une boucle de polling) par bot, tenu par
  le hub. Les applications peuvent tourner sur plusieurs réplicas sans `409 Conflict` ;
- **les tokens restent dans le hub** : une application n'a qu'une clé d'app, révocable,
  limitée aux bots qu'on lui attribue ;
- **routage** : commandes, préfixes de `callback_data`, deep links `/start <payload>`,
  réponses à un message envoyé par une app, chats et sujets de forum, ajouts/retraits du bot ;
- **livraison fiable** : file persistante, signature HMAC, retries avec backoff exponentiel,
  dead letters consultables et rejouables ;
- **messages d'action** (human-in-the-loop) : boutons dont chaque clic revient à l'app qui a
  posé la question, éditables en plusieurs étapes, verrouillés après une action terminale
  (un double clic ne déclenche pas deux fois une action facturable) ;
- **limites Telegram respectées** côté hub (1 msg/s par chat, 20/min par groupe, ~30/s par bot)
  avec gestion des `429 retry_after`.

Zéro dépendance d'exécution en dehors de Node.js : `node:http`, `node:sqlite`, `node:crypto`,
`fetch`. Configuration en JSON (pas de dépendance YAML).

## Démarrage en 5 minutes (local, long polling)

Prérequis : Node.js 24 ou plus, un bot créé avec [@BotFather](https://t.me/BotFather).

```bash
git clone <ce dépôt> telegram-hub && cd telegram-hub
npm ci && npm run build

# 1. une clé pour ton app : garde la clé pour l'app, mets le hash dans la config
node packages/cli/dist/main.js new-key
```

Crée `hub.config.json` (le cas le plus simple : une app qui ne fait qu'envoyer) :

```json
{
  "bots": { "notify": { "tokenEnv": "NOTIFY_BOT_TOKEN" } },
  "apps": { "billing": { "keySha256": "<keySha256 affiché par new-key>", "bots": ["notify"] } }
}
```

Lance le hub (sans `publicUrl`, il utilise le long polling) :

```bash
NOTIFY_BOT_TOKEN='123456789:<token BotFather>' npm start
```

Depuis n'importe quel projet :

```ts
import { createTelegramHub } from "@telegram-hub/sdk";

const hub = createTelegramHub({ url: "http://localhost:8080", appKey: process.env.HUB_APP_KEY!, bot: "notify" });
await hub.send({ chatId: 123456789, text: "Facture 42 payée" });
```

Pour trouver ton `chatId` : envoie un message au bot, puis lis `chat.id` dans les logs de debug
du hub (`HUB_LOG_LEVEL=debug`) ou dans l'événement reçu par une app.

## Recevoir des commandes et des clics

Ajoute une adresse de livraison et un secret de signature à l'app, et des routes au bot :

```json
{
  "bots": {
    "ops": {
      "tokenEnv": "OPS_BOT_TOKEN",
      "access": { "chats": [123456789] },
      "routes": [
        { "command": "status", "description": "État des services", "app": "ops-api" },
        { "app": "ops-api" }
      ]
    }
  },
  "apps": {
    "ops-api": {
      "keySha256": "<hash>",
      "bots": ["ops"],
      "deliveryUrl": "http://localhost:3000/telegram/events",
      "signingSecretEnv": "OPS_API_SIGNING_SECRET"
    }
  }
}
```

```ts
import { createServer } from "node:http";
import { createTelegramHub, nodeHandler } from "@telegram-hub/sdk";

const hub = createTelegramHub({ url: process.env.HUB_URL!, appKey: process.env.HUB_APP_KEY!, bot: "ops" });

createServer(nodeHandler({ signingSecret: process.env.HUB_SIGNING_SECRET! }, async (event) => {
  if (event.type === "command" && event.command === "status") {
    await hub.send({ chatId: event.chat!.id, text: "Tout va bien" });
  }
  if (event.type === "command" && event.command === "deploy") {
    await hub.ask({ chatId: event.chat!.id, text: "Déployer ?", options: ["Oui", "Non"] });
  }
  if (event.type === "answer" && event.option?.label === "Oui") {
    // event.id est stable : clé d'idempotence (la livraison est « au moins une fois »)
  }
})).listen(3000);
```

Exemple complet : [`examples/basic-app/app.ts`](examples/basic-app/app.ts) (commandes, `ask`,
message d'action persistant). Adaptateurs Express et `fetch` (`Request` → `Response`), exemple
NestJS : [docs/api.md](docs/api.md).

## Documentation

| Document | Contenu |
|---|---|
| [docs/configuration.md](docs/configuration.md) | fichier de config, routes et ordre de priorité, contrôle d'accès, variables d'environnement |
| [docs/api.md](docs/api.md) | SDK, API HTTP `/v1`, événements, prompts, broadcast, fichiers, admin, NestJS |
| [docs/architecture.md](docs/architecture.md) | choix de conception et faits Telegram vérifiés (avec sources) |
| [docs/deploiement.md](docs/deploiement.md) | VPS (Docker ou systemd), Railway, rotation des tokens et des clés |
| [docs/migration.md](docs/migration.md) | migrer un bot existant (notifieur, bot de commandes en polling, bot HITL, bot de revue) |

## Modèle de sécurité

- **Tokens de bot** : uniquement dans l'environnement du hub (`tokenEnv`), jamais dans le
  fichier de config ni chez les apps. Le hub ne les écrit jamais dans les logs (masquage
  systématique, y compris de tout ce qui ressemble à un token).
- **Webhook entrant** : Telegram envoie `X-Telegram-Bot-Api-Secret-Token` ; le hub compare en
  temps constant avec un secret dérivé par bot de `HUB_WEBHOOK_SECRET`. Sans le bon secret : 401.
- **Clés d'app** : le hub ne stocke que leur SHA-256 (`keySha256`) ; comparaison en temps
  constant. Chaque app n'utilise que les bots listés dans sa config, et ne peut appeler que les
  méthodes Bot API autorisées (jamais `setWebhook`, `getUpdates`, `getFile`, `logOut`…).
- **Événements sortants** : signés HMAC-SHA256 sur `timestamp.corps` ; le SDK refuse une
  signature fausse ou un horodatage hors fenêtre (5 minutes par défaut, contre le rejeu).
- **Contrôle d'accès** : listes de chats et d'utilisateurs par bot et par route, rôles
  (ex. seul un `admin` peut appuyer sur « Publier »). Ce qui est refusé est ignoré et journalisé
  en debug. La liste de chats d'un bot limite aussi les destinataires des envois.
- **Boutons** : une app ne peut mettre dans `callback_data` que les préfixes routés vers elle ;
  le préfixe `h` est réservé aux prompts du hub. Textes vides refusés (400).
- **Admin** : `/admin/*` exige `HUB_ADMIN_KEY` (désactivé si la variable est absente).
- **Logs** : JSON structuré ; ni token, ni clé, ni texte de message au niveau info.

## Limites

- **Une seule instance** par fichier SQLite (choix assumé, voir
  [architecture](docs/architecture.md#une-seule-instance)). Les apps, elles, se répliquent librement.
- Livraison **au moins une fois** et ordre garanti **par app et par chat** seulement.
- Envoi de fichiers **par URL ou `file_id`** (pas d'upload multipart via le hub pour l'instant) ;
  téléchargement limité à 20 Mo (limite de `getFile`).
- Le découpage automatique des longs messages ne s'applique qu'au texte brut (sans
  `parse_mode` ni `entities`).
- Empreinte mesurée (Node 24.21, Linux x86-64, un bot en long polling contre un faux serveur
  Bot API local, 5 appels `getUpdates` par seconde) : RSS d'environ 72 Mo au démarrage, palier
  vers 100 Mo après quelques minutes, tas JavaScript stable entre 10 et 12 Mo. Aucune
  dépendance d'exécution tierce (`node_modules` de production : 28 Ko de liens), image Docker
  = `node:24-slim` + environ 1 Mo.
- Hors périmètre : paiements, mode inline, Mini Apps, comptes business, et Claude Code Channels
  (qui demande son propre bot, distinct du hub).

## Feuille de route

1. **Premier client** : le module Telegram de Claude HQ, pour les notifications multi-comptes
   (un bot partagé, une app par compte ou un `chat`/`thread` par compte).
2. Upload de fichiers (multipart) par l'API `/v1`.
3. Migration des bots existants (voir [docs/migration.md](docs/migration.md)).

## Développement

```bash
npm ci
npm run check   # typecheck + build + tests (node:test) : la seule porte, échoue au moindre problème
npm run dev     # lance le hub depuis les sources (HUB_CONFIG, tokens… dans l'environnement)
```

Le même `npm run check` tourne sur GitHub Actions à chaque push sur `main` et sur chaque pull
request : `.github/workflows/ci.yml` appelle le workflow partagé `node-check.yml` du dépôt
`AdilNouiri/.github`.

Structure :

```
packages/sdk       client + récepteur pour les apps (aucune dépendance)
packages/gateway   le service HTTP (webhook, polling, routage, file, prompts, admin)
packages/cli       tg-hub : clés, vérification de config, commandes d'admin
examples/          app minimale et configuration complète commentée dans docs/configuration.md
docs/              documentation (français)
```
