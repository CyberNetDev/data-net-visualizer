# Déploiement Docker — Data Net Visualizer

L'image contient tout ce qu'il faut (Node 24 + ECharts + Leaflet, base SQLite intégrée) : l'application fonctionne **sans accès Internet** côté navigateur (seuls les fonds de carte OpenStreetMap ont besoin d'Internet).

## 1. Lancer

```bash
docker compose up -d --build
docker compose ps            # doit afficher "healthy"
docker compose logs -f       # journaux
```

Ouvrir `http://IP-DU-SERVEUR:3000`.

**Premier démarrage : créer l'administrateur.** Lisez le code d'installation dans les journaux, puis cliquez sur « Créer le compte administrateur » :

```bash
docker compose logs data-net-visualizer | grep "Code d'installation"
```

Le code change à chaque démarrage et ne sert plus dès qu'un administrateur existe. Ensuite, dans **Administration** : ajoutez une source de données, créez les comptes, partagez un tableau de bord.

On peut aussi se connecter directement avec un compte de plateforme. L'écran demande alors la **plateforme** (ODK Central, IASO, CommCare, DHIS2 ou mSupply), l'**adresse du serveur**, l'**identifiant** et le **mot de passe** (ou la clé API pour CommCare, le jeton d'accès personnel pour DHIS2). Aucun identifiant n'est à mettre dans un fichier.

Le conteneur doit pouvoir joindre les serveurs choisis par les utilisateurs en HTTPS sortant (par ex. `iaso.bluesquare.org`, `www.commcarehq.org`, votre DHIS2 ou votre serveur mSupply, avec son port).

## 2. Réglages facultatifs

Le fichier `.env` n'est pas obligatoire. Pour l'utiliser : `cp .env.example .env`, puis éditez-le.

| Variable | Rôle |
|---|---|
| `PLATFORMS` | Plateformes proposées : `odk,iaso,commcare,dhis2,msupply` (défaut), ou une partie seulement |
| `ODK_DEFAULT_URL` / `IASO_…` / `COMMCARE_…` / `DHIS2_…` / `MSUPPLY_DEFAULT_URL` | Serveur pré-rempli pour chaque plateforme |
| `ODK_LOCK_URL=true` (idem `IASO_`, `COMMCARE_`, `DHIS2_`, `MSUPPLY_LOCK_URL`) | Impose ce serveur : l'utilisateur saisit seulement identifiant et mot de passe |
| `ALLOWED_SERVERS` | Liste blanche de serveurs autorisés, toutes plateformes (séparés par des virgules) |
| `APP_SECRET` | Clé de chiffrement des identifiants des sources (`openssl rand -hex 32`). À choisir **avant** d'ajouter des sources. Vide : clé créée dans le volume (`secret.key`) |
| `ALLOW_PLATFORM_LOGIN=false` | Seuls les comptes Data Net peuvent se connecter |
| `EVENTS_RETENTION_DAYS` | Conservation du journal d'événements (365 jours) |
| `LOG_FORMAT=json` | Journaux du conteneur en JSON (Loki, ELK…) |
| `BACKUP_KEEP` | Sauvegardes quotidiennes gardées (7) |
| `SCHEDULER=false` | Suspend toutes les actualisations planifiées |
| `ALLOW_DEMO=false` | Masque le bouton « données de démonstration » |
| `HOST_PORT` | Port publié sur le serveur (défaut 3000) |
| `CACHE_MINUTES` | Fraîcheur du cache (défaut 5 min) ; au-delà, mise à jour en arrière-plan |
| `CACHE_PERSIST=false` | Cache en mémoire seulement (rien sur le disque) |
| `CACHE_MEMORY_MB` / `CACHE_DISK_MB` | Taille max. du cache (256 / 2 048 Mo compressés) |

Après modification : `docker compose up -d`.

## 3. Sur le même serveur qu'ODK Central (recommandé)

L'application peut joindre Central par le réseau Docker interne, sans passer par Internet :

```bash
docker network ls | grep central          # en général "central_default"
docker compose -f docker-compose.yml -f docker-compose.central.yml up -d --build
```

Sur l'écran de connexion, utilisez alors l'adresse `http://service:8383`. Vous pouvez aussi la fixer pour tous les utilisateurs dans `.env` :

```
ODK_DEFAULT_URL=http://service:8383
ODK_LOCK_URL=true
```

Si le réseau Docker porte un autre nom : `CENTRAL_NETWORK=nom_du_reseau docker compose -f docker-compose.yml -f docker-compose.central.yml up -d`.

## 4. HTTPS (indispensable en production)

Les mots de passe transitent du navigateur vers l'application : placez-la derrière un reverse proxy HTTPS. Le cookie de session passe automatiquement en mode `Secure`. Exemple Caddy (certificat automatique) :

```
viz.monorg.org {
    reverse_proxy 127.0.0.1:3000
}
```

Exemple nginx :

```nginx
server {
    server_name viz.monorg.org;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 300s;   # gros formulaires
    }
}
```

L'adresse IP inscrite au journal est lue dans `X-Forwarded-For` quand la requête vient d'une adresse privée (reverse proxy, réseau Docker).

Dans ce cas, publiez le port uniquement en local : `HOST_PORT=127.0.0.1:3000` dans `.env`.

## 5. Opérations courantes

| Action | Commande |
|---|---|
| Mettre à jour après modification du code | `docker compose up -d --build` |
| Redémarrer | `docker compose restart` |
| Arrêter | `docker compose down` (la base est conservée ; **ne pas ajouter `-v`**, qui efface le volume) |
| Vider le cache des données | menu utilisateur → « Cache des données » → « Vider », ou `docker exec data-net-visualizer sh -c 'rm -f /app/data/cache/*'` puis `docker compose restart` |
| Vérifier la santé | `curl http://localhost:3000/api/health` |

## 6. Sauvegarder et restaurer

L'application copie sa base chaque jour dans le volume (`/app/data/backups/datanet-AAAA-MM-JJ.db.gz`, 7 copies gardées). Ces copies sont sur le même disque : gardez-en aussi une ailleurs, avec la clé de chiffrement.

```bash
docker cp data-net-visualizer:/app/data/backups ./sauvegardes-datanet
docker cp data-net-visualizer:/app/data/secret.key ./secret.key     # inutile si APP_SECRET est défini
```

Un administrateur peut aussi télécharger une copie depuis **Administration → Système**.

Restaurer (l'ancienne base est mise de côté, pas supprimée) :

```bash
docker compose stop
docker compose run --rm --no-deps data-net-visualizer sh -c '
  cd /app/data && mkdir avant-restauration && mv datanet.db* avant-restauration/ &&
  gunzip -c backups/datanet-2026-12-23.db.gz > datanet.db'
docker compose up -d
```

Sur un nouveau serveur, copiez aussi `secret.key` dans le volume (ou remettez le même `APP_SECRET`). Sans elle, tout fonctionne sauf les sources, dont les identifiants sont à ressaisir.

## 7. Serveur sans Internet

Construisez l'image sur une machine connectée, puis transférez-la :

```bash
docker save data-net-visualizer:latest | gzip > data-net-visualizer.tar.gz
# sur le serveur :
gunzip -c data-net-visualizer.tar.gz | docker load
docker compose up -d --no-build
```

## Détails de l'image

- Build en 2 étapes ; l'image finale n'a aucune dépendance npm.
- Tourne avec l'utilisateur non-root `node`.
- `HEALTHCHECK` intégré sur `/api/health`.
- Les sessions des comptes Data Net survivent à un redémarrage ; celles des comptes de plateforme sont en mémoire, ces utilisateurs se reconnectent.
- Un seul conteneur à la fois sur le volume : la base SQLite et les planifications ne sont pas prévues pour plusieurs instances.
- Volume `odkvis-data` monté sur `/app/data` : base (`datanet.db`), sauvegardes (`backups/`), clé de chiffrement (`secret.key`) et cache des données (`cache/`).
- Arrêt propre sur `SIGTERM`, rotation des journaux (3 × 10 Mo).

## Mise à niveau depuis la version 2.x

```bash
docker cp data-net-visualizer:/app/data ./data-avant-v3     # copie de sécurité
docker compose up -d --build
docker compose logs data-net-visualizer | grep "Code d'installation"
```

- Les visualisations et champs transformés sont repris automatiquement dans la base. Les anciens fichiers sont gardés sous le nom `*.json.importe`.
- Les utilisateurs continuent de se connecter avec leur compte de plateforme et retrouvent leurs visualisations.
- Créez l'administrateur sans tarder : tant qu'il n'existe pas, il n'y a ni comptes ni tableaux de bord.
- La configuration nginx ne change pas.
- Retour à la 2.x : remettez l'ancien code et renommez `visualizations.json.importe` et `transforms.json.importe` en `visualizations.json` et `transforms.json`. Ce qui a été créé en 3.0 n'y sera pas.

## Mise à jour depuis ODK Visualizer

L'application s'appelle désormais **Data Net Visualizer** : l'image est `data-net-visualizer:latest`, le service et le conteneur `data-net-visualizer`. Le volume `odkvis-data` garde son nom : vos visualisations enregistrées et vos champs transformés sont conservés. Après `docker compose up -d --build`, pensez à :

- supprimer l'ancien conteneur s'il tourne encore : `docker rm -f odk-visualizer` ;
- remplacer `odk-visualizer:3000` par `data-net-visualizer:3000` dans la configuration nginx du reverse proxy (`proxy_pass`), puis recharger nginx ;
- les utilisateurs devront se reconnecter (nouveau nom de cookie).
