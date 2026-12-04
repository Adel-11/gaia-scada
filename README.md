# Gaia SCADA

SCADA web open source pour la supervision de procédés. Cette version propose un poste d'exploitation et un éditeur vectoriel reliés à un simulateur de deux pompes. Le serveur Rust conserve les données dans un volume durable. Le dépôt est sous licence MIT.

- [Encyclopédie du projet](docs/ENCYCLOPEDIE.md)
- [État et consignes de reprise](docs/REPRISE.md)
- [Références visuelles](docs/REFERENCES-VISUELLES.md)

## Démarrer

```sh
docker build -t gaia-scada .
docker volume create gaia-scada-data
docker run --rm -p 127.0.0.1:8080:8080 -v gaia-scada-data:/data gaia-scada
```

Ouvrir http://127.0.0.1:8080. Pour un environnement privé, définir SCADA_PASSWORD afin que les mutations exigent l'authentification HTTP Basic. SCADA_USERNAME vaut admin par défaut. Servir l'application derrière HTTPS pour les accès distants. L'instance publique utilise exclusivement des points et commandes simulés.

## Repères techniques

`GET /healthz` vérifie le service. `GET /api/state` expose l'état opérateur et le projet. Le fichier SCADA_DATA_FILE doit être placé sur un volume durable. La remise en service d'un vrai automate, les comptes internes et le cycle de mise en service OT font partie des travaux de l'encyclopédie.

## Pont MCP local

Le pont stdio expose le brouillon, l'aperçu de l'import, l'import validé et la publication à chaud. Installer ses dépendances dans un environnement Python avec `python -m pip install -r tools/requirements.txt`. Configurer le client MCP avec la commande `python` et le chemin absolu de `tools/mcp_server.py`. Les variables d'environnement du processus sont SCADA_URL, SCADA_USERNAME et SCADA_PASSWORD, et SCADA_MCP_WRITE=1 active l'import et la publication. Le pont ne transmet les requêtes qu'à l'instance configurée.

[Documentation du protocole MCP](https://modelcontextprotocol.io/specification/2025-11-25)

## Démonstration publiée

L’éditeur prend en charge le JSON ainsi que les tables CSV de variables et de liaisons. Les profils de démonstration changent les actions proposées à l’écran. Le contrôle serveur disponible pour cette version est HTTP Basic lorsqu’un secret est configuré. Le mode public sert un simulateur partagé. Les versions à chaud s’appuient sur un brouillon et un instantané actif. Charger une version au brouillon, puis publier ce brouillon pour effectuer un retour.

Une définition de variable publiée telle que `{"name":"P101.Consigne","persist":false}` réinitialise la consigne simulée lors du redémarrage. Cette option peut aussi être importée dans la définition JSON de la table CSV des variables. Par défaut les consignes sont conservées et les ordres de marche sont effacés au démarrage. Les politiques PLC applicables à un équipement physique relèvent de la mise en service à venir.
