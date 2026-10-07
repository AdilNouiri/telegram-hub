# Migrer un bot existant

Principe commun : **le token part dans le hub** et ne reste nulle part ailleurs ; le code
Telegram de l'app (bibliothèque de bot, boucle de polling, route de webhook) est remplacé par
le SDK ; l'app reçoit des événements signés au lieu d'updates bruts.

Étapes communes :

1. Déclarer le bot dans la config du hub (`tokenEnv`), avec `access.chats` = la liste blanche
   que l'app appliquait elle-même.
2. Déclarer l'app : `tg-hub new-key`, `keySha256`, `bots`, et si elle reçoit quelque chose,
   `deliveryUrl` + `signingSecretEnv`.
3. Démarrer le hub : il prend le contrôle du bot (`setWebhook` ou `deleteWebhook` + polling).
   **Arrêter l'ancien consommateur avant** (ou en même temps), sinon les deux se disputent les
   updates : `409 Conflict` côté polling, ou webhook remplacé.
4. Retirer le token de l'environnement de l'app, puis le révoquer/remplacer dans @BotFather
   s'il a circulé (voir [rotations](deploiement.md#rotations)).

## 1. Notifieur en envoi seul

Situation typique : un composant envoie des notifications avec le token d'un autre bot, copié
dans sa propre configuration.

Config du hub :

```json
"apps": { "notifier": { "keySha256": "<hash>", "bots": ["ops"] } }
```

Code (avant : `fetch("https://api.telegram.org/bot" + TOKEN + "/sendMessage", …)` ou une
bibliothèque de bot) :

```ts
const hub = createTelegramHub({ url: process.env.HUB_URL!, appKey: process.env.HUB_APP_KEY!, bot: "ops" });
await hub.send({ chatId: Number(process.env.OPS_CHAT_ID), text: "Import terminé : 1 204 lignes", silent: true });
```

Gains : le token n'est plus copié, les limites de débit sont partagées correctement entre tous
les émetteurs du bot, un texte vide est refusé (400) au lieu de partir. Pour une liste de
destinataires, `hub.broadcast` passe par la file avec un résultat par chat.

## 2. Bot de commandes en long polling (réplicas en conflit)

Situation typique : un service web lance sa propre boucle `getUpdates` au démarrage
(`onModuleInit` ou équivalent) et répond à une dizaine de commandes (`/status`, `/stats`,
`/revenue`…). Dès que le service passe à deux réplicas, les deux boucles se marchent dessus
(`409 Conflict: terminated by other getUpdates request`) et les commandes se perdent.

Config du hub : une route par commande, avec description pour le menu du bot :

```json
"routes": [
  { "command": "status", "description": "État des services", "app": "ops-api" },
  { "command": "stats", "description": "Statistiques du jour", "app": "ops-api" },
  { "command": "revenue", "description": "Chiffre d'affaires", "app": "ops-api", "access": { "roles": ["admin"] } }
]
```

Dans l'app : supprimer la boucle de polling et la bibliothèque de bot ; exposer une route
`POST /telegram/events` (voir l'exemple NestJS dans [api.md](api.md#nestjs-sans-dépendance-nest-dans-le-sdk)) :

```ts
const handlers: Record<string, (event: CommandEvent) => Promise<string>> = {
  status: async () => renderStatus(),
  stats: async () => renderStats(),
  revenue: async (event) => renderRevenue(event.args),
};

async function onEvent(event: HubEvent) {
  if (event.type !== "command") return;
  const handler = handlers[event.command];
  if (handler) await hub.send({ chatId: event.chat!.id, text: await handler(event), threadId: event.threadId });
}
```

Le service peut alors avoir N réplicas : le hub est le seul consommateur de `getUpdates` (ou
du webhook) et livre chaque commande à **une** requête HTTP, que l'équilibreur de charge envoie
à n'importe quel réplica. `setMyCommands` est fait par le hub à partir des `description`.

## 3. Bot human-in-the-loop par webhook, avec boutons

Situation typique : un service expose une route de webhook publique protégée seulement par une
liste blanche de `chat_id`, utilise le long polling en développement, et demande des
validations par boutons inline (approuver / refuser une action d'un agent).

Ce qui change :

- la route de webhook publique disparaît de l'app : seul le hub reçoit les webhooks, avec
  vérification du `secret_token` ; la liste blanche devient `access.chats` du bot ;
- le développement local n'a plus de mode particulier : le hub local tourne en polling
  (`HUB_TRANSPORT=polling`) et livre à l'app locale (`deliveryUrl: http://localhost:3000/…`) ;
- les boutons deviennent un **prompt** : plus de `callback_data` à encoder ni de
  `answerCallbackQuery` à appeler.

```ts
// avant : sendMessage avec inline_keyboard [{ text: "Approuver", callback_data: "approve:" + runId }], puis
// un gestionnaire callback_query qui parse callback_data, vérifie le chat, répond au clic, édite le message
const { promptId } = await hub.ask({
  chatId: OPERATOR_CHAT_ID,
  text: `L'agent veut exécuter : ${escapeHtml(action.summary)}`,
  parseMode: "HTML",
  options: [{ label: "Approuver", value: "approve" }, { label: "Refuser", value: "reject" }],
  metadata: { runId },
  ttlSeconds: 3600,
});

// réception
if (event.type === "answer") {
  const { runId } = event.metadata as { runId: string };
  await approvals.resolve(runId, event.option!.value, event.from!.id); // idempotent sur event.id
}
```

Le hub répond au clic, ajoute le choix au message, retire les boutons, refuse un second clic
et un clic après expiration. Si l'app préfère garder ses propres boutons, déclarer un
`callbackPrefix` (`"agent"`) et envoyer `callback_data: "agent:approve:<runId>"` : les clics
arrivent en événements `callback`, à acquitter avec `hub.answer(...)`.

## 4. Bot de revue avec boutons en plusieurs étapes et validation facturable

Situation : un bot de revue pour la chaîne de scraping d'un client tourne en service systemd
(`Restart=always`) sur un VPS, en long polling. Un worker écrit une notification en base puis
demande au bot de l'envoyer : un message riche (quantités, taux d'indisponibilité, deux liens
de téléchargement) avec des boutons :

- **Publier** : publie le message dans un canal externe et passe le job à `approved`. **Ce
  clic déclenche la facturation du client.**
- **Choisir un contact** : ajoute une mention « CC : @quelqu'un » avant publication.
- **Retirer le CC** : enlève la mention.
- **Rejeter** : job `rejected`, rien n'est envoyé au client.

Bug déjà rencontré : un script de livraison a notifié le bot sans avoir écrit le message en
base ; « Choisir un contact » a relu un champ vide et produit des messages réduits à « CC : @ ».

### Avec le hub

Un **prompt persistant**, dont l'app garde l'état métier :

```ts
async function publishForReview(job: Job) {
  const text = renderReview(job);           // quantités, taux, liens
  if (!text.trim()) throw new Error(`job ${job.id}: nothing to review`); // le hub refuserait aussi (400)
  const prompt = await hub.prompt({
    chatId: REVIEW_CHAT_ID,
    text,
    parseMode: "HTML",
    mode: "persistent",
    ttlSeconds: 7 * 24 * 3600,
    metadata: { jobId: job.id },
    options: reviewButtons(job),
  });
  await db.jobs.update(job.id, { promptId: prompt.promptId });
}

function reviewButtons(job: Job) {
  return [
    [{ label: "Choisir un contact", value: "pick" }, ...(job.cc ? [{ label: "Retirer le CC", value: "reset" }] : [])],
    [{ label: "Publier", value: "post", terminal: true, role: "admin" }, { label: "Rejeter", value: "reject", terminal: true }],
    [{ label: "Export CSV", url: job.csvUrl }, { label: "Export JSON", url: job.jsonUrl }],
  ];
}

async function onEvent(event: HubEvent) {
  if (event.type !== "answer") return;
  const { jobId } = event.metadata as { jobId: string };
  const job = await db.jobs.get(jobId);                  // l'état vient de la base, jamais du message
  if (event.kind === "text") {
    // réponse à « Contact à mettre en copie ? »
    const cc = event.text?.trim() ?? "";
    if (!/^@\w{3,}$/.test(cc)) {
      await hub.send({ chatId: event.chat!.id, text: "Contact invalide, rien n'a été changé." });
      return;
    }
    await db.jobs.update(jobId, { cc });
    await hub.updatePrompt(job.promptId, { text: renderReview({ ...job, cc }), options: reviewButtons({ ...job, cc }) });
    return;
  }
  switch (event.option?.value) {
    case "pick": {
      // choix du contact : un second prompt (liste de contacts) ou un askText
      await hub.askText({ chatId: event.chat!.id, text: "Contact à mettre en copie ?", placeholder: "@nom", metadata: { jobId, step: "cc" } });
      break;
    }
    case "reset":
      await db.jobs.update(jobId, { cc: null });
      await hub.updatePrompt(job.promptId, { text: renderReview({ ...job, cc: null }), options: reviewButtons({ ...job, cc: null }) });
      break;
    case "post":
      // facturation : une seule fois, même si l'événement est livré deux fois
      await db.transaction(async (tx) => {
        await tx.processedEvents.insert({ id: event.id });  // clé unique : un doublon échoue ici
        await tx.jobs.update(jobId, { status: "approved" });
        await tx.billing.record(jobId);
      });
      await publishExternally(job);
      break;
    case "reject":
      await db.jobs.update(jobId, { status: "rejected" });
      break;
  }
}
```

Ce que le hub garantit pour ce cas :

- **Publier/Rejeter sont terminaux** : le premier clic ferme le prompt dans la même
  transaction que la mise en file de l'événement. Un double clic, deux opérateurs simultanés ou
  un update renvoyé par Telegram ne produisent **qu'un** événement `answer`.
- **`event.id` est stable** : si la livraison est répétée (réponse HTTP perdue), l'app
  reconnaît le doublon par sa contrainte d'unicité ; la facturation ne passe qu'une fois.
- **Boutons à jour** : après `updatePrompt`, un clic sur l'ancien clavier est refusé, l'app
  ne reçoit pas une action qui ne correspond plus au message affiché.
- **Rôle** : seul un `admin` du bot peut publier.
- **Messages vides refusés** : le hub répond 400 à un texte vide ou composé d'espaces. Il ne
  peut pas, en revanche, deviner qu'un texte comme « CC : @ » est incomplet : la correction de
  fond reste dans l'app (relire l'état depuis la base, valider avant d'envoyer, refuser une
  notification dont le message n'a pas été écrit).

Le worker n'a plus besoin de « demander au bot » : il appelle directement `publishForReview`
(ou le hub par HTTP) une fois la notification écrite en base, dans cet ordre.

### Faire tourner le hub sur le même VPS

Le hub remplace le service du bot. Deux options, décrites dans [deploiement.md](deploiement.md) :

- **systemd** (comme aujourd'hui) : unité `telegram-hub.service` avec `Restart=always`,
  écoute sur `127.0.0.1:8080`, et l'app de revue livrée sur `http://127.0.0.1:<port>/events` ;
  sans domaine public, garder le long polling (pas de `publicUrl`) ;
- **Docker** : même configuration, volume pour `/data`.

Ordre de bascule : arrêter l'ancien service du bot, démarrer le hub (il supprime un éventuel
webhook et prend le polling), démarrer l'app de revue avec la clé d'app, vérifier avec
`tg-hub metrics` puis `tg-hub queue`.

## Vérifications après migration

- `tg-hub bots` : le webhook pointe vers le hub (`url`), pas d'erreur récente
  (`lastErrorMessage`), `pendingUpdateCount` proche de 0.
- `tg-hub metrics` : `updatesReceived` augmente, `updatesUnrouted` reste à 0 (sinon une route
  manque), pas de dead letters.
- `grep` du token dans le dépôt et l'environnement de l'app : plus aucune occurrence.
