# Reprise de Gaia SCADA

Lire ENCYCLOPEDIE.md dans ce dossier pour le périmètre cible. Le dépôt public est Adel-11/gaia-scada, branche main. Application Coolify Gaia SCADA dans Gaia Refinery / production sur raspberrypi-gaia. Domaine public scada.gaiarefinery.ca, ingress Cloudflare du tunnel raspberrypi-gaia vers le proxy Coolify, et volume persistant monté dans /data. Préserver les autres routes du tunnel lors d'un changement.

## État du code

- Rust sert le client statique, l'état des points simulés, les commandes, les acquittements et la configuration versionnée.
- web/app.js contient le poste opérateur, web/editor.js l'édition vectorielle et la liaison par nom de point. Consulter les réponses de /api/state et la validation dans src/main.rs en cas d'évolution de schéma.
- Les contrôles de version du simulateur se vérifient avec deux clients. La recette de déploiement vérifie ensuite /healthz, /api/state, les fichiers statiques et les interactions principales.
- Priorités après le prototype : gérer les comptes et les droits côté serveur, enrichir les objets et les vues, valider les imports/exports Excel et CSV, ajouter le MCP authentifié, tester le stockage et les transitions de version, ajouter les pilotes et le diagnostic. Voir la recette et les règles de mise en service dans l'encyclopédie.

## Périmètre livré et suite

La démonstration fournit deux pompes simulées, la vue d'exploitation, la table d'instances avec liaisons par nom, un éditeur SVG de primitives, un import SVG à géométries simples, des échanges JSON/CSV, des acquittements, des versions à chaud, une activation au redémarrage, la suppression contrôlée des versions inactives et un pont MCP stdio. Les droits internes, l'import/export Excel natif, les pilotes PLC et les bibliothèques et popups paramétrables restent à implémenter. Prioriser les pilotes et les droits avec une cible de test isolée. Le simulateur seul est exposé au domaine public.

Pour reprendre après le pilote, vérifier le statut du déploiement dans Coolify et l’URL /healthz, puis ouvrir une fiche pompe, changer une consigne depuis deux sessions, essayer un défaut simulé, acquitter et republier après restauration. Le pont MCP se lance avec les instructions du README.
Stockage JSON mono-instance. Une exploitation privée doit avoir un seul serveur d'écriture par volume, et tester les bascules hors procédé.
