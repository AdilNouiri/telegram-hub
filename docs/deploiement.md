# Déploiement

Le hub est **un** process Node.js 24 avec **un** fichier SQLite. Il lui faut :

- une URL publique **HTTPS** pour les webhooks, sur un port accepté par Telegram : 443, 80, 88
  ou 8443, en TLS 1.2 ou plus (https://core.telegram.org/bots/webhooks). En pratique, un reverse
  proxy (Caddy, Traefik, la plateforme) termine le TLS sur 443 et transmet au hub sur 8080 ;
- un disque persistant pour `HUB_DB_PATH` ;
- les variables d'environnement listées dans [configuration.md](configuration.md#variables-denvironnement).

Sans URL publique (poste de dev, machine derrière un NAT), le hub fonctionne en long polling :
ne pas mettre `publicUrl`, ou forcer `HUB_TRANSPORT=polling`.

Le hub appelle `setWebhook` (avec `secret_token` et `allowed_updates`) et `setMyCommands` à
chaque démarrage : changer d'URL, de secret ou de commandes ne demande qu'un redémarrage.

## Préparer les secrets

```bash
npm run tg-hub -- new-secret            # HUB_ADMIN_KEY
npm run tg-hub -- new-secret            # HUB_WEBHOOK_SECRET
npm run tg-hub -- new-secret            # un secret de signature par app qui reçoit des événements
npm run tg-hub -- new-key               # une clé par app : la clé va à l'app, le keySha256 dans la config
npm run tg-hub -- check-config hub.config.json
```

(`npm run tg-hub -- <commande>` depuis le dépôt après `npm run build` ; équivalent :
`node packages/cli/dist/main.js <commande>`. Dans la suite, `tg-hub <commande>` désigne
l'une de ces deux formes.)

## VPS (par exemple Hetzner) avec Docker

```bash
docker build -t telegram-hub .
docker volume create telegram-hub-data
docker run -d --name telegram-hub --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v telegram-hub-data:/data \
  -v /etc/telegram-hub/hub.config.json:/config/hub.config.json:ro \
  --env-file /etc/telegram-hub/hub.env \
  telegram-hub
```

`/etc/telegram-hub/hub.env` (droits `600`) contient les tokens et secrets. L'image (environ
1 Mo au-dessus de `node:24-slim`) tourne en utilisateur `node`, écrit dans `/data` et expose
un `HEALTHCHECK` sur `/healthz`.

Reverse proxy Caddy (certificat Let's Encrypt automatique), `/etc/caddy/Caddyfile` :

```
hub.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

`publicUrl` vaut alors `https://hub.example.com`. N'exposez pas le port 8080 directement.

## VPS sans Docker : systemd

Utile quand un bot tourne déjà en service systemd sur la même machine.

```bash
sudo useradd --system --home /opt/telegram-hub --shell /usr/sbin/nologin telegram-hub
sudo git clone <ce dépôt> /opt/telegram-hub
cd /opt/telegram-hub && sudo npm ci && sudo npm run build && sudo npm prune --omit=dev
sudo install -d -m 750 -o root -g telegram-hub /etc/telegram-hub
# /etc/telegram-hub/hub.config.json et /etc/telegram-hub/hub.env (mode 640, groupe telegram-hub)
```

`/etc/systemd/system/telegram-hub.service` :

```ini
[Unit]
Description=Telegram Hub gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=telegram-hub
Group=telegram-hub
WorkingDirectory=/opt/telegram-hub
EnvironmentFile=/etc/telegram-hub/hub.env
Environment=HUB_CONFIG=/etc/telegram-hub/hub.config.json
Environment=HUB_DB_PATH=/var/lib/telegram-hub/hub.sqlite
Environment=HUB_HOST=127.0.0.1
Environment=HUB_PORT=8080
StateDirectory=telegram-hub
ExecStart=/usr/bin/node /opt/telegram-hub/packages/gateway/dist/main.js
Restart=always
RestartSec=2
TimeoutStopSec=20
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now telegram-hub
journalctl -u telegram-hub -f        # logs JSON
```

Le hub s'arrête proprement sur `SIGTERM` (fin des livraisons en cours, fermeture de la base).
Adaptez le chemin de `node` (`command -v node`).

## Railway

Références : https://docs.railway.com/volumes et https://docs.railway.com/reference/volumes.

1. Créer un service depuis ce dépôt ; Railway construit le `Dockerfile` trouvé à la racine
   (https://docs.railway.com/builds/dockerfiles).
2. **Attacher un volume** monté sur `/data` (le volume est monté au démarrage du conteneur,
   pas pendant le build). Garder `HUB_DB_PATH=/data/hub.sqlite` (déjà le défaut de l'image).
3. L'image tourne en utilisateur non root ; Railway indique que ces images ont des problèmes de
   droits sur un volume et propose `RAILWAY_RUN_UID=0` : ajouter cette variable.
4. Variables : la configuration entière dans `HUB_CONFIG_JSON` (elle ne contient pas de secret),
   les tokens, `HUB_ADMIN_KEY`, `HUB_WEBHOOK_SECRET`, les secrets de signature. Railway injecte
   `PORT`, que le hub utilise si `HUB_PORT` est absent.
5. Générer un domaine public et le mettre dans `publicUrl`.

Contraintes Railway à connaître : **pas de réplicas avec un volume** (cohérent avec le choix
d'une seule instance) et **un court arrêt à chaque redéploiement** d'un service avec volume.
Pendant cette coupure, Telegram garde les updates et les renvoie ; rien n'est perdu. Taille
des volumes selon l'offre (0,5 Go en essai, 5 Go Hobby, 50 Go Pro) : le hub n'en utilise que
quelques Mo, l'historique étant purgé après `retentionDays`.

Les apps sur Railway parlent au hub par son domaine public (ou le réseau privé Railway si le
hub est dans le même projet) ; elles peuvent avoir autant de réplicas que nécessaire.

## Sauvegarde

L'état utile est dans le fichier SQLite (mode WAL). Copie cohérente à chaud :

```bash
sqlite3 /var/lib/telegram-hub/hub.sqlite ".backup '/var/backups/telegram-hub.sqlite'"
```

Sur Railway, utiliser les sauvegardes de volume. Perdre la base n'est pas grave : on perd les
dead letters, les prompts ouverts et l'historique de dédoublonnage, pas la configuration.

## Rotations

### Token d'un bot (fuite ou départ d'une personne)

1. Dans @BotFather : `/revoke`, choisir le bot ; l'ancien token cesse de fonctionner
   immédiatement.
2. Mettre le nouveau token dans la variable `tokenEnv` du bot (et nulle part ailleurs : aucune
   app ne le connaît).
3. Redémarrer le hub : il ré-enregistre le webhook avec le nouveau token. Vérifier avec
   `tg-hub bots`. Les updates arrivés entre-temps restent chez Telegram.

### Secret de webhook

Changer `HUB_WEBHOOK_SECRET` puis redémarrer : le hub rappelle `setWebhook` avec les nouveaux
secrets dérivés. Les rares updates envoyés avec l'ancien secret pendant le redémarrage sont
refusés (401) puis renvoyés par Telegram avec le nouveau.

### Clé d'une app (sans coupure)

1. `tg-hub new-key` ; ajouter le nouveau hash à côté de l'ancien :
   `"keySha256": ["<ancien>", "<nouveau>"]`, redémarrer le hub.
2. Déployer l'app avec la nouvelle clé.
3. Retirer l'ancien hash, redémarrer le hub.

En cas de fuite, sauter l'étape 1 : remplacer directement le hash, l'ancienne clé est refusée
dès le redémarrage.

### Secret de signature d'une app (sans coupure)

1. Déployer l'app avec `signingSecret: [nouveau, ancien]` (le SDK accepte une liste).
2. Mettre le nouveau secret dans la variable `signingSecretEnv` du hub, redémarrer le hub.
3. Retirer l'ancien secret de l'app.

### Clé d'admin

Changer `HUB_ADMIN_KEY` et redémarrer.

## Mémoire et empreinte

Chiffres mesurés : voir le [README](../README.md#limites). Aucune dépendance d'exécution n'est
installée en production : le `node_modules` de l'image ne contient que les liens vers les
paquets du dépôt. Sur une petite machine, `NODE_OPTIONS=--max-old-space-size=64` borne le tas
JavaScript (un essai de 3 minutes au repos avec 16 Mo s'est déroulé sans erreur).
